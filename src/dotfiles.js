// Portable, secret-safe agent dotfiles linking, export/import, and Windows/WSL parity (Issue #290).
// Zero runtime dependencies (Node.js >= 20 built-ins only); all subprocess calls use `shell: false`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolveAuthoritativeWindowsSystemRoot } from './platform.js';
import { captureSubprocessSync } from './subprocess.js';
import {
  writeFileAtomic,
  readFileHash,
  isPathInsideDir,
  lstatSafe,
  realpathSafe,
  isPidAlive,
  readRegularFileNoFollowSafe,
  parseLockOwner,
  acquireFileLock,
  isMissingPathError,
  rethrowUnlessMissing,
} from './fs-safe.js';
import {
  redactPemBlocks,
  redactJsonSecretValues,
  redactYamlSecretBlocks,
  redactUrlMatch,
  redactStandaloneJwts,
  redactSensitiveOutput,
  redactCliArgCredentials,
} from './redaction.js';
import {
  isProtectedAuthFile,
  isRemoteOrWslUncPath,
  parseJsoncSafe,
} from './ecosystem/shared.js';
import { computeLineDiff, renderUnifiedDiff } from './diff.js';

// `src/backup.js` and `src/scanner.js` are outside `jsconfig.typecheck.json` (they pull in
// `src/net.js`, `src/registry.js` and `src/versions.js`). Load them through URLs so `tsc` does not follow them, as `src/doctor-fixers.js` does.
const BACKUP_MOD_URL = new URL('./backup.js', import.meta.url);
const BACKUP_CREATED_MOD_URL = new URL('./backup-created-file.js', import.meta.url);
const SCANNER_MOD_URL = new URL('./scanner.js', import.meta.url);
/** @type {Record<string, any>} */
const {
  isProtectedBackupAuthPath,
  isBinaryBuffer,
  createPreMutationBackup,
  publishDotfilesCreations,
  resolveBackupConfigDir,
  getBackupStoreDir,
} = await import(BACKUP_MOD_URL.href);
/** @type {Record<string, any>} */
const {
  createVerifiedSymlinkExclusive,
  partitionSafeDotfilesTargets,
  collectDotfilesLinkBackupMeta,
  recordDotfilesCreationOutcome,
  finalizeDotfilesLinkReceipts,
} = await import(BACKUP_CREATED_MOD_URL.href);
/** @type {Record<string, any>} */
const { execCapture } = await import(SCANNER_MOD_URL.href);

const DOTFILES_STATE_VERSION = 1;
const DOTFILES_MANIFEST_VERSION = 1;
const MAX_DOTFILE_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_DIR_DEPTH = 8;
const MAX_DIR_ENTRIES = 2000;
// `redactSensitiveOutput` drops the head of inputs over 256 KiB; larger configs are redacted in line-aligned chunks below that bound.
const REDACT_CHUNK_CHARS = 128 * 1024;
const WSL_PROBE_TOTAL_BYTES = 8 * 1024 * 1024;
const WSL_HOST_TOTAL_BYTES = WSL_PROBE_TOTAL_BYTES; // aggregate redacted host bytes retained for the WSL comparison
const WSL_PROBE_STDOUT_BYTES = Math.ceil((WSL_PROBE_TOTAL_BYTES * 4) / 3) + 1024 * 1024;
const WSL_PROBE_STATUSES = new Set(['missing', 'ok', 'oversized', 'binary', 'unreadable', 'symlink']);
const DOTFILES_LOCK_TIMEOUT_MS = 5000;
const DOTFILES_LOCK_STALE_MS = 10 * 60 * 1000;
const DOTFILES_RECLAIM_GUARD_STALE_MS = 30 * 1000;
const MAX_EXPORT_DIR_BYTES = 32 * 1024 * 1024; // aggregate redacted bytes buffered per exported directory
const MAX_BACKUP_COVERAGE_ENTRIES = 5000;

const EXCLUDED_DIR_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.ssh',
  '.gnupg',
  'sessions',
  'session',
  'history',
  'transcripts',
  'cache',
  'caches',
  'logs',
  'backups',
  'registry-cache',
  'telemetry',
  'blobs',
  'snapshots',
]);

const STATE_OR_HISTORY_DIR_SEGMENTS = new Set([
  'sessions',
  'session',
  'history',
  'transcripts',
  'telemetry',
]);

const AUTH_DIR_SEGMENTS = new Set(['.ssh', '.gnupg']);

const SQLITE_OR_HISTORY_EXT_RE =
  /\.(?:sqlite|sqlite3|sqlite-wal|sqlite-shm|db|db-wal|db-shm|ldb|vscdb|log|jsonl)$/i;

const SQLITE_OR_HISTORY_BASENAMES = new Set([
  'history.jsonl',
  'history.json',
  'sessions.json',
  'state.json',
  'state.vscdb',
  'state.vscdb.backup',
  'dotfiles-state.json',
  'hm-dotfiles.json',
]);

const EPHEMERAL_CACHE_BASENAMES = new Set([
  'version-cache.json',
  'wsl-cache.json',
  'self-update-cache.json',
  'registry-cache.json',
]);

const BINARY_EXT_RE =
  /\.(?:exe|dll|so|dylib|bin|node|wasm|o|obj|a|lib|zip|tar|gz|bz2|xz|7z|png|jpe?g|gif|webp|ico|pdf|mp3|mp4|wav|mov|avi|pyc|pyo|class|jar)$/i;

const SECRET_JSON_KEY_RE =
  /^(?!has[_-]?auth$)[A-Za-z0-9_.-]{0,48}(?:api[_-]?keys?|access[_-]?tokens?|refresh[_-]?tokens?|auth[_-]?tokens?|id[_-]?tokens?|session[_-]?tokens?|security[_-]?tokens?|secret[_-]?access[_-]?keys?|access[_-]?keys?(?:[_-]?id)?|secret[_-]?keys?|client[_-]?secrets?|private[_-]?keys?|signing[_-]?keys?|signing[_-]?secrets?|webhook[_-]?secrets?|subscription[_-]?keys?|passwords?|passwd|pwd|tokens?|secrets?|credentials?|authorization|_?auth|set[_-]?cookie|cookies?)$/i;

// Inside `env`/`headers` containers any `*-Key` name is a credential (`Ocp-Apim-Subscription-Key`, `X-Functions-Key`).
const SECRET_ENV_VAR_NAME_RE =
  /(?:(?:^|[_-])KEY|API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|ID[_-]?TOKEN|SESSION[_-]?TOKEN|SECURITY[_-]?TOKEN|SECRET|PASSWORD|PASSWD|PWD|TOKEN|CREDENTIAL|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|COOKIE|AUTHORIZATION|AUTH)$/i;

// Containers whose child names are credential names (`env`, `environment`, `headers`, `http_headers`,
// `httpHeaders`, `requestHeaders`, `defaultHeaders`, `envVars`, ...). One list for JSON, TOML and YAML.
const ENV_OR_HEADER_CONTAINER_RE =
  /^(?:env|envs|environment|env[_-]?vars?|environment[_-]?variables|(?:(?:http|request|default|extra|custom|additional|auth)[_-]?)?headers)$/i;
const SAFE_PLACEHOLDER_VALUE_RE =
  /^(?:\[REDACTED(?: PRIVATE KEY)?\]|\[REDACTED_URL\]|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|<[A-Z0-9_.-]{2,48}>|YOUR_[A-Z0-9_]+|CHANGE_ME|REPLACE_ME|TODO|example|none|null|false|true)?$/;

const URL_CANDIDATE_RE = /[a-z][a-z0-9+.-]{1,23}:\/\/[^\s"<>]+/gi;
const SECRET_TOKEN_RE =
  /\b(?:sk-(?:ant-|proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9_-]{12,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/g;
const AUTH_BEARER_RE = /(\bBearer[ \t]+)[A-Za-z0-9._~+/=-]{8,}/gi;
const AUTH_BASIC_RE = /(\bBasic[ \t]+)[A-Za-z0-9+/=]{8,}/gi;
const AUTH_HEADER_RE =
  /(\b(?:Proxy-)?Authorization[ \t]*:[ \t]*)(?![ \t]*(?:Bearer|Basic)[ \t]+\[REDACTED\])[^\r\n]{4,}/gi;
const COOKIE_HEADER_RE = /(\b(?:Set-)?Cookie[ \t]*:[ \t]*)[^\r\n]+/gi;
const ENV_LINE_SECRET_ASSIGN_RE =
  /^([ \t]*(?:export[ \t]+|set[ \t]+)?[A-Za-z0-9_.-]{0,48}(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|_?AUTH|ID[_-]?TOKEN|SESSION[_-]?TOKEN|SECURITY[_-]?TOKEN|SECRET[_-]?ACCESS[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|SECRET[_-]?KEY|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|SIGNING[_-]?SECRET|WEBHOOK[_-]?SECRET|PASSWORD|PASSWD|PWD|TOKEN|SECRET|CREDENTIAL)[ \t]*=[ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]+)/gim;
const INLINE_SECRET_ASSIGN_RE =
  /((?:^|[\s,;({[:'"])[A-Za-z0-9_.-]{0,48}(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|_?AUTH|ID[_-]?TOKEN|SESSION[_-]?TOKEN|SECURITY[_-]?TOKEN|SECRET[_-]?ACCESS[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|SECRET[_-]?KEY|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|SIGNING[_-]?SECRET|WEBHOOK[_-]?SECRET|PASSWORD|PASSWD|PWD|TOKEN|SECRET|CREDENTIAL)[ \t]*[=:][ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;}{)\]]+)/gi;
const QUERY_SECRET_ASSIGN_RE =
  /([?&][A-Za-z0-9_.-]{0,48}(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|_?AUTH|ID[_-]?TOKEN|SESSION[_-]?TOKEN|SECURITY[_-]?TOKEN|SECRET[_-]?ACCESS[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|SECRET[_-]?KEY|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|SIGNING[_-]?SECRET|WEBHOOK[_-]?SECRET|PASSWORD|PASSWD|PWD|TOKEN|SECRET|CREDENTIAL)[ \t]*=[ \t]*)(?:[^\s"',;}{)\]#&]+)/gi;

const SECRET_CLI_FLAG_ARG_RE =
  /^--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|security[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|proxy-user|cookie|user|u|U|b)$/i;
const HEADER_FLAG_ARG_RE = /^(?:-H|--header|--proxy-header)$/;
// `-H "X-Functions-Key: value"` / `--header=X-Api-Key:value` in command text (hooks, command strings).
const HEADER_ARG_QUOTED_RE =
  /((?<![A-Za-z0-9-])(?:-H|--header|--proxy-header)(?:[ \t]+|=)(["'])([A-Za-z0-9_.-]+)[ \t]*:[ \t]*)((?:(?!\2)[^\r\n\\]|\\.)*)/g;
const HEADER_ARG_BARE_RE = /((?<![A-Za-z0-9-])(?:-H|--header|--proxy-header)(?:[ \t]+|=)([A-Za-z0-9_.-]+):)([^\s"';|&)]+)/g;
// PowerShell credential assignments: `$token = "..."`, `$env:API_KEY = '...'`, `Set-Item Env:API_KEY ...`,
// `[Environment]::SetEnvironmentVariable("API_KEY", "...")`.
const PS_SECRET_NAME_SRC =
  '(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|ID[_-]?TOKEN|SESSION[_-]?TOKEN|SECURITY[_-]?TOKEN|SECRET[_-]?ACCESS[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|SECRET[_-]?KEY|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|SIGNING[_-]?SECRET|WEBHOOK[_-]?SECRET|PASSWORD|PASSWD|TOKEN|SECRET|CREDENTIAL|_?AUTH)';
const PS_VALUE_SRC = '(?:"(?:`.|[^"`\\r\\n])*"|\'(?:\'\'|[^\'\\r\\n])*\'|[^\\s;|#)]+)';
const PS_VAR_ASSIGN_RE = new RegExp(
  `(\\$(?:[A-Za-z]+:)?[A-Za-z0-9_]{0,48}${PS_SECRET_NAME_SRC}[ \\t]*=[ \\t]*)(?![=$(@[{])${PS_VALUE_SRC}`,
  'gi'
);
const PS_ENV_ITEM_RE = new RegExp(
  `(\\b(?:Set-Item|New-Item|Set-Content|Add-Content)\\b[^\\r\\n;|]*?\\bEnv:\\\\?([A-Za-z0-9_]+)["']?(?:[ \\t]+-(?!Value\\b)[A-Za-z]+)*[ \\t]+(?:-Value[ \\t]+)?)(?![-$(@])(${PS_VALUE_SRC})`,
  'gi'
);
const PS_ENV_ITEM_VALUE_FIRST_RE = new RegExp(
  `(\\b(?:Set-Item|New-Item|Set-Content|Add-Content)\\b[^\\r\\n;|]*?-Value[ \\t]+)(?![$(@])(${PS_VALUE_SRC})(?=[^\\r\\n;|]*\\bEnv:\\\\?([A-Za-z0-9_]+))`,
  'gi'
);
const PS_SET_ENV_CALL_RE = /(SetEnvironmentVariable\(\s*["']([A-Za-z0-9_]+)["']\s*,\s*)("(?:`.|[^"`\r\n])*"|'(?:''|[^'\r\n])*')/gi;
const PS_VARIABLE_REFERENCE_RE = /^\$(?:\{[^}\r\n]+\}|\([^\r\n]*\)|[A-Za-z_][A-Za-z0-9_:.]*)$/;
const ALREADY_REDACTED_VALUE_RE = /^\[REDACTED[^\]]*\]?$/;
const REDACTION_MARKER_RE = /\[REDACTED[^\]\n]*\]/;

const SOURCE_CHANGED_ERROR = 'Refused managed copy: the source changed after it was inspected; run the command again.';
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const SYMLINK_FALLBACK_CODES = new Set(['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS', 'EINVAL', 'UNKNOWN']);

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
 * @property {string} platform
 * @property {boolean} isWin
 * @property {typeof fs} fsOps
 */

/**
 * @typedef {Object} PortableFileSpec
 * @property {string} repoRel
 * @property {string | null} mirrorRel
 * @property {DotfileCategory} category
 * @property {boolean} redactTemplate
 * @property {(env: DotfileEnv) => string} resolveHostPath
 * @property {string | null} wslRel
 */

/**
 * @typedef {Object} PortableDirSpec
 * @property {string} repoRel
 * @property {string | null} mirrorRel
 * @property {DotfileCategory} category
 * @property {DotfileEntryKind} entryKind
 * @property {boolean} redactTemplate
 * @property {(env: DotfileEnv) => string} resolveHostDir
 * @property {string | null} wslRel
 */

/** @type {readonly PortableFileSpec[]} */
const PORTABLE_FILE_SPECS = Object.freeze([
  // Rules / Instructions
  {
    repoRel: 'rules/claude/CLAUDE.md',
    mirrorRel: '.claude/CLAUDE.md',
    category: 'rules',
    redactTemplate: false,
    resolveHostPath: (env) => path.join(env.homeDir, '.claude', 'CLAUDE.md'),
    wslRel: '.claude/CLAUDE.md',
  },
  {
    repoRel: 'rules/codex/AGENTS.md',
    mirrorRel: '.codex/AGENTS.md',
    category: 'rules',
    redactTemplate: false,
    resolveHostPath: (env) => path.join(env.homeDir, '.codex', 'AGENTS.md'),
    wslRel: '.codex/AGENTS.md',
  },
  {
    repoRel: 'rules/agents/AGENTS.md',
    mirrorRel: '.agents/AGENTS.md',
    category: 'rules',
    redactTemplate: false,
    resolveHostPath: (env) => path.join(env.homeDir, '.agents', 'AGENTS.md'),
    wslRel: '.agents/AGENTS.md',
  },
  {
    repoRel: 'rules/gemini/GEMINI.md',
    mirrorRel: '.gemini/GEMINI.md',
    category: 'rules',
    redactTemplate: false,
    resolveHostPath: (env) => path.join(env.homeDir, '.gemini', 'GEMINI.md'),
    wslRel: '.gemini/GEMINI.md',
  },
  {
    repoRel: 'rules/opencode/AGENTS.md',
    mirrorRel: '.config/opencode/AGENTS.md',
    category: 'rules',
    redactTemplate: false,
    resolveHostPath: (env) => path.join(env.xdgConfigHome, 'opencode', 'AGENTS.md'),
    wslRel: '.config/opencode/AGENTS.md',
  },
  {
    repoRel: 'rules/hermes/SOUL.md',
    mirrorRel: '.hermes/SOUL.md',
    category: 'rules',
    redactTemplate: false,
    resolveHostPath: (env) => path.join(env.homeDir, '.hermes', 'SOUL.md'),
    wslRel: '.hermes/SOUL.md',
  },
  {
    repoRel: 'rules/hermes/USER.md',
    mirrorRel: '.hermes/USER.md',
    category: 'rules',
    redactTemplate: false,
    resolveHostPath: (env) => path.join(env.homeDir, '.hermes', 'USER.md'),
    wslRel: '.hermes/USER.md',
  },
  {
    repoRel: 'rules/hermes/MEMORY.md',
    mirrorRel: '.hermes/MEMORY.md',
    category: 'rules',
    redactTemplate: false,
    resolveHostPath: (env) => path.join(env.homeDir, '.hermes', 'MEMORY.md'),
    wslRel: '.hermes/MEMORY.md',
  },

  // Non-secret Configs & Redacted MCP Templates
  {
    repoRel: 'configs/hm/config.json',
    mirrorRel: null,
    category: 'configs',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.configDir, 'config.json'),
    wslRel: '.config/harness-mgr/config.json',
  },
  {
    repoRel: 'configs/claude/settings.json',
    mirrorRel: '.claude/settings.json',
    category: 'configs',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.homeDir, '.claude', 'settings.json'),
    wslRel: '.claude/settings.json',
  },
  {
    repoRel: 'configs/claude/keybindings.json',
    mirrorRel: '.claude/keybindings.json',
    category: 'configs',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.homeDir, '.claude', 'keybindings.json'),
    wslRel: '.claude/keybindings.json',
  },
  {
    repoRel: 'configs/codex/config.toml',
    mirrorRel: '.codex/config.toml',
    category: 'configs',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.homeDir, '.codex', 'config.toml'),
    wslRel: '.codex/config.toml',
  },
  {
    repoRel: 'configs/opencode/opencode.json',
    mirrorRel: '.config/opencode/opencode.json',
    category: 'configs',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.xdgConfigHome, 'opencode', 'opencode.json'),
    wslRel: '.config/opencode/opencode.json',
  },
  {
    repoRel: 'configs/opencode/opencode.jsonc',
    mirrorRel: '.config/opencode/opencode.jsonc',
    category: 'configs',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.xdgConfigHome, 'opencode', 'opencode.jsonc'),
    wslRel: '.config/opencode/opencode.jsonc',
  },
  {
    repoRel: 'configs/opencode/tui.json',
    mirrorRel: '.config/opencode/tui.json',
    category: 'configs',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.xdgConfigHome, 'opencode', 'tui.json'),
    wslRel: '.config/opencode/tui.json',
  },
  {
    repoRel: 'configs/gemini/settings.json',
    mirrorRel: '.gemini/settings.json',
    category: 'configs',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.homeDir, '.gemini', 'settings.json'),
    wslRel: '.gemini/settings.json',
  },
  {
    repoRel: 'configs/gemini/antigravity/mcp_config.json',
    mirrorRel: '.gemini/antigravity/mcp_config.json',
    category: 'configs',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.homeDir, '.gemini', 'antigravity', 'mcp_config.json'),
    wslRel: '.gemini/antigravity/mcp_config.json',
  },
  {
    repoRel: 'configs/gemini/antigravity-cli/settings.json',
    mirrorRel: '.gemini/antigravity-cli/settings.json',
    category: 'configs',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.homeDir, '.gemini', 'antigravity-cli', 'settings.json'),
    wslRel: '.gemini/antigravity-cli/settings.json',
  },
  {
    repoRel: 'configs/gemini/antigravity-cli/config.json',
    mirrorRel: '.gemini/antigravity-cli/config.json',
    category: 'configs',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.homeDir, '.gemini', 'antigravity-cli', 'config.json'),
    wslRel: '.gemini/antigravity-cli/config.json',
  },
  {
    repoRel: 'configs/hermes/config.yaml',
    mirrorRel: '.hermes/config.yaml',
    category: 'configs',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.homeDir, '.hermes', 'config.yaml'),
    wslRel: '.hermes/config.yaml',
  },
  {
    repoRel: 'configs/pi/settings.json',
    mirrorRel: '.pi/agent/settings.json',
    category: 'configs',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.homeDir, '.pi', 'agent', 'settings.json'),
    wslRel: '.pi/agent/settings.json',
  },
  {
    repoRel: 'configs/cursor/mcp.json',
    mirrorRel: '.cursor/mcp.json',
    category: 'configs',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.homeDir, '.cursor', 'mcp.json'),
    wslRel: '.cursor/mcp.json',
  },
  {
    repoRel: 'configs/cursor/cli-config.json',
    mirrorRel: '.cursor/cli-config.json',
    category: 'configs',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.homeDir, '.cursor', 'cli-config.json'),
    wslRel: '.cursor/cli-config.json',
  },
  {
    repoRel: 'configs/grok/config.json',
    mirrorRel: '.grok/config.json',
    category: 'configs',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.homeDir, '.grok', 'config.json'),
    wslRel: '.grok/config.json',
  },

  // Hooks single-file configs
  {
    repoRel: 'hooks/cursor/hooks.json',
    mirrorRel: '.cursor/hooks.json',
    category: 'hooks',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.homeDir, '.cursor', 'hooks.json'),
    wslRel: '.cursor/hooks.json',
  },
  {
    repoRel: 'hooks/antigravity-cli/hooks.json',
    mirrorRel: '.gemini/antigravity-cli/hooks.json',
    category: 'hooks',
    redactTemplate: true,
    resolveHostPath: (env) => path.join(env.homeDir, '.gemini', 'antigravity-cli', 'hooks.json'),
    wslRel: '.gemini/antigravity-cli/hooks.json',
  },
]);

/** @type {readonly PortableDirSpec[]} */
const PORTABLE_DIR_SPECS = Object.freeze([
  // Skills (each immediate subdirectory is linked as a dir unit -> supports NTFS junctions on Windows)
  {
    repoRel: 'skills/agents',
    mirrorRel: '.agents/skills',
    category: 'skills',
    entryKind: 'dir',
    redactTemplate: false,
    resolveHostDir: (env) => path.join(env.homeDir, '.agents', 'skills'),
    wslRel: '.agents/skills',
  },
  {
    repoRel: 'skills/claude',
    mirrorRel: '.claude/skills',
    category: 'skills',
    entryKind: 'dir',
    redactTemplate: false,
    resolveHostDir: (env) => path.join(env.homeDir, '.claude', 'skills'),
    wslRel: '.claude/skills',
  },
  {
    repoRel: 'skills/codex',
    mirrorRel: '.codex/skills',
    category: 'skills',
    entryKind: 'dir',
    redactTemplate: false,
    resolveHostDir: (env) => path.join(env.homeDir, '.codex', 'skills'),
    wslRel: '.codex/skills',
  },
  {
    repoRel: 'skills/gemini',
    mirrorRel: '.gemini/antigravity/skills',
    category: 'skills',
    entryKind: 'dir',
    redactTemplate: false,
    resolveHostDir: (env) => path.join(env.homeDir, '.gemini', 'antigravity', 'skills'),
    wslRel: '.gemini/antigravity/skills',
  },
  {
    repoRel: 'skills/opencode',
    mirrorRel: '.config/opencode/skills',
    category: 'skills',
    entryKind: 'dir',
    redactTemplate: false,
    resolveHostDir: (env) => path.join(env.xdgConfigHome, 'opencode', 'skills'),
    wslRel: '.config/opencode/skills',
  },
  {
    repoRel: 'skills/hermes',
    mirrorRel: '.hermes/skills',
    category: 'skills',
    entryKind: 'dir',
    redactTemplate: false,
    resolveHostDir: (env) => path.join(env.homeDir, '.hermes', 'skills'),
    wslRel: '.hermes/skills',
  },
  {
    repoRel: 'skills/cursor',
    mirrorRel: '.cursor/skills',
    category: 'skills',
    entryKind: 'dir',
    redactTemplate: false,
    resolveHostDir: (env) => path.join(env.homeDir, '.cursor', 'skills'),
    wslRel: '.cursor/skills',
  },

  // Custom themes (JSON files inside <configDir>/themes)
  {
    repoRel: 'themes',
    mirrorRel: null,
    category: 'themes',
    entryKind: 'file',
    redactTemplate: true,
    resolveHostDir: (env) => path.join(env.configDir, 'themes'),
    wslRel: '.config/harness-mgr/themes',
  },

  // Hooks, commands, agents, plugins, rules directories
  {
    repoRel: 'hooks/claude/hooks',
    mirrorRel: '.claude/hooks',
    category: 'hooks',
    entryKind: 'file',
    redactTemplate: true,
    resolveHostDir: (env) => path.join(env.homeDir, '.claude', 'hooks'),
    wslRel: '.claude/hooks',
  },
  {
    repoRel: 'hooks/claude/commands',
    mirrorRel: '.claude/commands',
    category: 'hooks',
    entryKind: 'file',
    redactTemplate: true,
    resolveHostDir: (env) => path.join(env.homeDir, '.claude', 'commands'),
    wslRel: '.claude/commands',
  },
  {
    repoRel: 'hooks/claude/agents',
    mirrorRel: '.claude/agents',
    category: 'hooks',
    entryKind: 'file',
    redactTemplate: true,
    resolveHostDir: (env) => path.join(env.homeDir, '.claude', 'agents'),
    wslRel: '.claude/agents',
  },
  {
    repoRel: 'hooks/opencode/commands',
    mirrorRel: '.config/opencode/commands',
    category: 'hooks',
    entryKind: 'file',
    redactTemplate: true,
    resolveHostDir: (env) => path.join(env.xdgConfigHome, 'opencode', 'commands'),
    wslRel: '.config/opencode/commands',
  },
  {
    repoRel: 'hooks/opencode/agents',
    mirrorRel: '.config/opencode/agents',
    category: 'hooks',
    entryKind: 'file',
    redactTemplate: true,
    resolveHostDir: (env) => path.join(env.xdgConfigHome, 'opencode', 'agents'),
    wslRel: '.config/opencode/agents',
  },
  {
    repoRel: 'hooks/opencode/plugins',
    mirrorRel: '.config/opencode/plugins',
    category: 'hooks',
    entryKind: 'file',
    redactTemplate: true,
    resolveHostDir: (env) => path.join(env.xdgConfigHome, 'opencode', 'plugins'),
    wslRel: '.config/opencode/plugins',
  },
  {
    repoRel: 'hooks/gemini/commands',
    mirrorRel: '.gemini/commands',
    category: 'hooks',
    entryKind: 'file',
    redactTemplate: true,
    resolveHostDir: (env) => path.join(env.homeDir, '.gemini', 'commands'),
    wslRel: '.gemini/commands',
  },
  {
    repoRel: 'hooks/antigravity-cli/hooks',
    mirrorRel: '.gemini/antigravity-cli/hooks',
    category: 'hooks',
    entryKind: 'file',
    redactTemplate: true,
    resolveHostDir: (env) => path.join(env.homeDir, '.gemini', 'antigravity-cli', 'hooks'),
    wslRel: '.gemini/antigravity-cli/hooks',
  },
  {
    repoRel: 'hooks/antigravity-cli/rules',
    mirrorRel: '.gemini/antigravity-cli/rules',
    category: 'hooks',
    entryKind: 'file',
    redactTemplate: true,
    resolveHostDir: (env) => path.join(env.homeDir, '.gemini', 'antigravity-cli', 'rules'),
    wslRel: '.gemini/antigravity-cli/rules',
  },
]);

const SKILL_NAMESPACE_NAMES = new Set(['agents', 'claude', 'codex', 'gemini', 'opencode', 'hermes', 'cursor']);

/**
 * Convert a relative path to normalized POSIX forward-slash form.
 *
 * @param {string} p
 * @returns {string}
 */
function toPosixRel(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

/**
 * Validate a relative path contains no traversal segments, drive prefixes, or NUL bytes.
 *
 * @param {string} rel
 * @returns {boolean}
 */
function isSafeRelativePath(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) return false;
  if (/^[A-Za-z]:/.test(rel) || rel.startsWith('/') || rel.startsWith('\\')) return false;
  const parts = rel.split(/[\\/]+/);
  return parts.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

/**
 * Whether a single directory-entry name is portable: no separators (a literal `\\` is a legal
 * filename character on POSIX and must never be reinterpreted as a separator), no `.`/`..`, no NUL.
 *
 * @param {string} name
 * @returns {boolean}
 */
function isPortablePathComponent(name) {
  return typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' && !/[\\/\0]/.test(name);
}

/**
 * Resolve the physical location of `p`: the realpath of its nearest existing ancestor joined with
 * the not-yet-existing remainder. Returns `null` when an existing component cannot be resolved
 * (for example a dangling symlink), so callers fail closed.
 *
 * @param {string} p
 * @param {typeof fs} [fsOps]
 * @returns {string | null}
 */
function resolvePhysicalPath(p, fsOps = fs) {
  let cur = path.resolve(p);
  const tail = [];
  for (;;) {
    const real = realpathSafe(cur, fsOps);
    if (real) return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    if (lstatSafe(cur, fsOps)) return null;
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(p);
    tail.push(path.basename(cur));
    cur = parent;
  }
}

/**
 * Physical location of a path whose leaf is created, replaced or removed (the leaf itself is never followed).
 *
 * @param {string} targetPath
 * @param {typeof fs} [fsOps]
 * @returns {string | null}
 */
function resolvePhysicalLeafPath(targetPath, fsOps = fs) {
  const abs = path.resolve(targetPath);
  const physParent = resolvePhysicalPath(path.dirname(abs), fsOps);
  return physParent ? path.join(physParent, path.basename(abs)) : null;
}

/**
 * Whether `candidate` stays inside `rootDir` both lexically and physically (parent symlinks resolved).
 *
 * @param {string} candidate
 * @param {string} rootDir
 * @param {DotfileEnv} env
 * @returns {boolean}
 */
function isPhysicallyInsideDir(candidate, rootDir, env) {
  if (!isPathInsideDir(candidate, rootDir, env.platform)) return false;
  const physRoot = resolvePhysicalPath(rootDir, env.fsOps);
  const physLeaf = resolvePhysicalLeafPath(candidate, env.fsOps);
  return Boolean(physRoot && physLeaf && isPathInsideDir(physLeaf, physRoot, env.platform));
}

/**
 * Whether the physical source and physical target are the same path or one contains the other.
 * Unresolvable paths count as overlapping so callers fail closed.
 *
 * @param {string} sourcePath
 * @param {string} targetPath
 * @param {DotfileEnv} env
 * @returns {boolean}
 */
function physicalPathsOverlap(sourcePath, targetPath, env) {
  const physSource = resolvePhysicalPath(sourcePath, env.fsOps);
  const physTarget = resolvePhysicalLeafPath(targetPath, env.fsOps);
  if (!physSource || !physTarget) return true;
  return (
    isPathInsideDir(physSource, physTarget, env.platform) || isPathInsideDir(physTarget, physSource, env.platform)
  );
}

/**
 * Whether two existing paths are the same physical file (same realpath, or same device and inode).
 *
 * @param {string} a
 * @param {string} b
 * @param {DotfileEnv} env
 * @returns {boolean}
 */
function isSamePhysicalFile(a, b, env) {
  const realA = realpathSafe(a, env.fsOps);
  const realB = realpathSafe(b, env.fsOps);
  if (!realA || !realB) return false;
  if (exactPathKey(realA, env) === exactPathKey(realB, env)) return true;
  try {
    const stA = env.fsOps.statSync(realA);
    const stB = env.fsOps.statSync(realB);
    return Number(stA.ino) !== 0 && stA.ino === stB.ino && stA.dev === stB.dev;
  } catch {
    return false;
  }
}

export function runWithDotfilesLock(opts, fn) {
  return withDotfilesLock(resolveDotfilesEnv(opts), opts || {}, fn);
}

/**
 * Hold `<configDir>/dotfiles.lock` (exclusive create) across a whole read -> plan -> mutate -> save
 * lifecycle. A lock whose owner pid is dead is reclaimed; a lock without a readable owner record is
 * reclaimed once it is older than the stale bound. A live owner's lock is never reclaimed by age.
 *
 * @template T
 * @param {DotfileEnv} env
 * @param {Record<string, any>} opts
 * @param {() => T} fn
 * @returns {T | { lockError: string }}
 * @feature config-writes
 * @boundary Creates and removes the exclusive <configDir>/dotfiles.lock file that serializes dotfiles mutations.
 */
function withDotfilesLock(env, opts, fn) {
  const lockPath = path.join(env.configDir, 'dotfiles.lock');
  const timeoutMs =
    Number.isFinite(Number(opts.lockTimeoutMs)) && Number(opts.lockTimeoutMs) >= 0
      ? Number(opts.lockTimeoutMs)
      : DOTFILES_LOCK_TIMEOUT_MS;
  try {
    fs.mkdirSync(env.configDir, { recursive: true });
  } catch (err) {
    // `recursive` already accepts an existing directory, so every error here is real (#557).
    return { lockError: `Failed to create the dotfiles config directory (${env.configDir}): ${err?.code || err?.message || String(err)}` };
  }

  /** @returns {{ raw: string, ino: number, stale: boolean } | null} */
  const readLock = () => {
    try {
      // The record is opened once and its type, inode and bytes all come from that descriptor.
      const read = readRegularFileNoFollowSafe(lockPath, { maxBytes: 1024 * 1024 });
      // A record too large to read in full may name a live owner, so it is never reclaimed.
      if (read.status === 'missing' || (read.status === 'ok' && read.truncated)) return null;
      let st = read.st;
      if (!st) {
        // A symlink or directory record has no readable owner and is recovered by age; an unreadable file is not.
        st = fs.lstatSync(lockPath);
        if (st.isFile()) return null;
      }
      const raw = read.raw ?? '';
      // An identified owner keeps its lock for as long as its process lives, whatever the lock's age.
      // Age-based recovery is reserved for incomplete or unreadable lock records.
      const owner = parseLockOwner(raw);
      const stale = owner ? !isPidAlive(owner.pid) : Date.now() - st.mtimeMs > DOTFILES_LOCK_STALE_MS;
      return { raw, ino: Number(st.ino), stale };
    } catch {
      return null;
    }
  };

  const guardPath = `${lockPath}.reclaim`;
  /**
   * Remove a stale lock while holding an exclusive reclaim guard, re-checking that it is still the
   * same stale record, so two contenders never unlink each other's fresh lock. Returns `false` on
   * any failure; the caller then checks its deadline, so a failed recovery never spins.
   *
   * @param {{ raw: string, ino: number }} seen
   * @returns {boolean}
   */
  const reclaimStaleLock = (seen) => {
    let guardFd = null;
    try {
      guardFd = fs.openSync(guardPath, 'wx', 0o600);
    } catch {
      // A guard left by a crashed reclaimer is dropped once it is old; the caller retries until its deadline.
      try {
        if (Date.now() - fs.lstatSync(guardPath).mtimeMs > DOTFILES_RECLAIM_GUARD_STALE_MS) fs.unlinkSync(guardPath);
      } catch {
        // Contention, not a fault: the guard vanished (ENOENT) or another reclaimer holds it open
        // (EPERM/EBUSY on Windows). The caller retries and reports a timeout at its deadline.
      }
      return false;
    }
    try {
      const again = readLock();
      if (!again || !again.stale || again.raw !== seen.raw || again.ino !== seen.ino) return false;
      fs.unlinkSync(lockPath);
      return true;
    } catch {
      return false;
    } finally {
      try {
        fs.closeSync(guardFd);
      } catch {
        // best-effort close; the reclaim outcome is already decided
      }
      try {
        fs.unlinkSync(guardPath);
      } catch {
        // A guard left behind is aged out by the stale-guard check above; it never blocks for good.
      }
    }
  };

  const lock = acquireFileLock(lockPath, {
    timeoutMs,
    retryMs: 40,
    reclaim: () => {
      const seen = readLock();
      return Boolean(seen?.stale) && reclaimStaleLock(seen);
    },
  });
  if (lock.ok !== true) {
    return {
      lockError:
        lock.reason === 'timeout'
          ? `Another hm dotfiles link/unlink is in progress (${lockPath}); try again shortly.`
          : `Failed to acquire dotfiles lock (${lockPath}): ${lock.error?.message || String(lock.error)}`,
    };
  }

  try {
    return fn();
  } finally {
    lock.release();
  }
}

/**
 * Resolve normalized environment directories and injectable filesystem/platform adapters.
 *
 * @param {Record<string, any>} [opts]
 * @returns {DotfileEnv}
 */
export function resolveDotfilesEnv(opts = {}) {
  const platform = typeof opts.platform === 'string' && opts.platform ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const fsOps = opts.fsOps || fs;

  const hasExplicitHome = typeof opts.homeDir === 'string' && opts.homeDir.trim().length > 0;
  const homeDir = hasExplicitHome ? path.resolve(opts.homeDir.trim()) : path.resolve(os.homedir());

  const hasExplicitConfigDir = typeof opts.configDir === 'string' && opts.configDir.trim().length > 0;
  const configDir = hasExplicitConfigDir
    ? path.resolve(opts.configDir.trim())
    : hasExplicitHome && !(process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim())
      ? path.join(homeDir, '.config', 'harness-mgr')
      : resolveBackupConfigDir(opts);

  // `getBackupStoreDir` ignores `HM_BACKUP_DIR` when it receives a `configDir`, so only forward
  // one the caller chose (directly or through an explicit home), never the computed default.
  const backupDir =
    typeof opts.backupDir === 'string' && opts.backupDir.trim()
      ? path.resolve(opts.backupDir.trim())
      : getBackupStoreDir(hasExplicitConfigDir || hasExplicitHome ? { ...opts, configDir } : opts);

  const xdgConfigHome =
    typeof opts.xdgConfigHome === 'string' && opts.xdgConfigHome.trim()
      ? path.resolve(opts.xdgConfigHome.trim())
      : !hasExplicitHome && !isWin && process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim()
        ? path.resolve(process.env.XDG_CONFIG_HOME.trim())
        : path.join(homeDir, '.config');

  const appData =
    typeof opts.appData === 'string' && opts.appData.trim()
      ? path.resolve(opts.appData.trim())
      : hasExplicitHome
        ? path.join(homeDir, 'AppData', 'Roaming')
        : process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');

  const localAppData =
    typeof opts.localAppData === 'string' && opts.localAppData.trim()
      ? path.resolve(opts.localAppData.trim())
      : hasExplicitHome
        ? path.join(homeDir, 'AppData', 'Local')
        : process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');

  return {
    homeDir,
    configDir,
    backupDir,
    xdgConfigHome,
    appData,
    localAppData,
    platform,
    isWin,
    fsOps,
  };
}

/**
 * Load managed dotfiles tracking state. Only a missing file (`ENOENT`) is an empty state: an
 * existing state file that cannot be read, is not a regular file, is not a JSON object, has an
 * unsupported `schemaVersion`, or has an `entries` value that is not an object of objects returns
 * the empty state WITH `error` set; `status`, `link` and `unlink` report `ESTATE` until it is fixed.
 *
 * @param {Record<string, any>} [opts]
 * @returns {{ schemaVersion: number, sourceDir: string | null, updatedAt: string | null, entries: Record<string, any>, error: string | null }}
 */
export function loadDotfilesState(opts = {}) {
  return readDotfilesState(opts).state;
}

export function readDotfilesState(opts = {}) {
  const env = resolveDotfilesEnv(opts);
  const statePath = path.join(env.configDir, 'dotfiles-state.json');
  const empty = {
    schemaVersion: DOTFILES_STATE_VERSION,
    sourceDir: null,
    updatedAt: null,
    entries: {},
    /** @type {string | null} */
    error: null,
  };
  /** @param {string} detail */
  const fail = (detail) => ({
    state: { ...empty, error: `Dotfiles state file is unusable (${statePath}): ${detail}. Repair or remove it, then retry.` },
    expectedHash: null,
  });
  let parsed;
  let expectedHash;
  let fd = null;
  try {
    // Opened once without following a symlink; the type check and the bytes come from that descriptor.
    const consts = env.fsOps.constants || fs.constants;
    const noFollow = consts.O_NOFOLLOW || 0;
    fd = env.fsOps.openSync(statePath, consts.O_RDONLY | noFollow | (consts.O_NONBLOCK || 0));
    const opened = env.fsOps.fstatSync(fd);
    if (!opened.isFile()) return fail('not a regular file');
    // Without `O_NOFOLLOW` (Windows) the open follows a symlink, so the leaf is checked after it.
    if (noFollow === 0) {
      const leaf = env.fsOps.lstatSync(statePath);
      if (!leaf.isFile() || leaf.dev !== opened.dev || leaf.ino !== opened.ino) return fail('not a regular file');
    }
    const bytes = env.fsOps.readFileSync(fd);
    parsed = JSON.parse(bytes.toString('utf8'));
    expectedHash = sha256Hex(bytes);
  } catch (err) {
    const code = err?.code || '';
    if (code === 'ELOOP' || code === 'EMLINK' || code === 'EISDIR') return fail('not a regular file');
    if (code === 'ENOENT') {
      return lstatSafe(statePath, env.fsOps)?.isSymbolicLink() ? fail('not a regular file') : { state: empty, expectedHash: null };
    }
    return fail(err instanceof SyntaxError ? 'invalid JSON' : code || err?.message || 'read error');
  } finally {
    if (fd !== null) {
      try {
        env.fsOps.closeSync(fd);
      } catch {
        // best-effort close; the state read result is already decided
      }
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('not a JSON object');
  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== DOTFILES_STATE_VERSION) {
    return fail(`unsupported schemaVersion ${JSON.stringify(parsed.schemaVersion)}`);
  }
  const isPlainObject = (/** @type {unknown} */ v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  if (parsed.entries !== undefined && !isPlainObject(parsed.entries)) return fail('`entries` is not an object');
  const entries = parsed.entries || {};
  if (Object.values(entries).some((rec) => !isPlainObject(rec))) return fail('`entries` holds a non-object record');
  return {
    expectedHash,
    state: {
      schemaVersion: DOTFILES_STATE_VERSION,
      sourceDir: typeof parsed.sourceDir === 'string' && parsed.sourceDir.trim() ? parsed.sourceDir : null,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      entries,
      error: null,
    },
  };
}

/**
 * Atomically persist dotfiles tracking state to `<configDir>/dotfiles-state.json` (mode `0600`).
 *
 * @param {{ schemaVersion?: number, sourceDir?: string | null, updatedAt?: string | null, entries: Record<string, any> }} state
 * @param {string | null} expectedHash
 * @param {Record<string, any>} [opts]
 * @feature config-writes
 * @boundary Atomically writes <configDir>/dotfiles-state.json with mode 0600.
 */
export function saveDotfilesState(state, expectedHash, opts = {}) {
  const env = resolveDotfilesEnv(opts);
  const statePath = path.join(env.configDir, 'dotfiles-state.json');
  const payload = {
    schemaVersion: DOTFILES_STATE_VERSION,
    sourceDir: state.sourceDir || null,
    updatedAt: new Date().toISOString(),
    entries: state.entries || {},
  };
  try {
    writeFileAtomic(statePath, JSON.stringify(payload, null, 2) + '\n', {
      mode: 0o600,
      tmpPrefix: '.dotfiles-state',
      expectedHash,
      fsOps: env.fsOps,
      platform: env.platform,
    });
    return null;
  } catch (err) {
    if (err?.code !== 'ECONFLICT') throw err;
    return err.message;
  }
}

/**
 * Strictly classify whether a path is excluded from dotfiles export/linking.
 * Returns a non-null exclusion reason string if excluded, or `null` if path-level checks pass.
 *
 * @param {string} filePath
 * @returns {string | null}
 */
export function classifyDotfilePathExclusion(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
    return 'invalid-path';
  }
  if (isRemoteOrWslUncPath(filePath)) {
    return 'remote-unc';
  }
  const normalized = filePath.replace(/\\/g, '/');
  const segments = normalized
    .split('/')
    .filter(Boolean)
    .map((s) => s.toLowerCase());

  const base = path.basename(filePath).toLowerCase().trim();
  if (!base) return 'invalid-path';

  if (isProtectedBackupAuthPath(filePath) || isProtectedAuthFile(filePath)) {
    return 'protected-auth';
  }
  if (base === '.env' || base.startsWith('.env.') || /\.(?:key|pem|p12|pfx|jks|keystore|kdbx|gpg|asc|pgp|ppk)$/i.test(base)) {
    return 'protected-auth';
  }

  for (const seg of segments) {
    if (AUTH_DIR_SEGMENTS.has(seg)) return 'protected-auth';
    if (STATE_OR_HISTORY_DIR_SEGMENTS.has(seg)) return 'sqlite-or-history';
    if (EXCLUDED_DIR_SEGMENTS.has(seg)) return 'excluded-dir';
  }

  if (SQLITE_OR_HISTORY_BASENAMES.has(base) || SQLITE_OR_HISTORY_EXT_RE.test(base)) {
    return 'sqlite-or-history';
  }
  if (EPHEMERAL_CACHE_BASENAMES.has(base)) {
    return 'ephemeral-cache';
  }
  if (BINARY_EXT_RE.test(base)) {
    return 'binary';
  }
  return null;
}

/**
 * Convenience boolean wrapper around `classifyDotfilePathExclusion`.
 *
 * @param {string} filePath
 * @returns {boolean}
 */
export function isExcludedDotfilePath(filePath) {
  return classifyDotfilePathExclusion(filePath) !== null;
}

/**
 * Compute SHA-256 hex digest of a Buffer or UTF-8 string.
 *
 * @param {Buffer | string} content
 * @returns {string}
 */
function sha256Hex(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * Replace safe template placeholders (`${ENV_VAR}`, `$ENV_VAR`, `<PLACEHOLDER>`, `YOUR_...`)
 * with `[REDACTED]` so secret detection ignores clean templates while catching real plaintext secrets.
 *
 * @param {string} text
 * @returns {string}
 */
function normalizeSafePlaceholdersForScan(text) {
  return String(text || '')
    .replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, '[REDACTED]')
    .replace(/\$[A-Z][A-Z0-9_]{2,}/g, '[REDACTED]')
    .replace(/<[A-Z][A-Z0-9_.-]{1,48}>/g, '[REDACTED]')
    .replace(/\bYOUR_[A-Z0-9_]{2,48}\b/g, '[REDACTED]');
}

const URL_CAPABILITY_OR_CRED_HOST_RE =
  /(?:^|\.)(?:hooks\.slack\.com|discord(?:app)?\.com|webhook\.office\.com|logic\.azure\.com|api\.telegram\.org)$/i;
const URL_LIST_DELIM_RE = /([,;|]+)(?=[a-z][a-z0-9+.-]{1,23}:\/\/)/i;
// Query parameters that make a URL a bearer capability (AWS SigV4, GCS signed URLs, Azure SAS, generic HMAC).
const SIGNED_URL_PARAM_RE =
  /^(?:sig|signature|hmac|x-amz-signature|x-amz-security-token|x-amz-credential|x-goog-signature|x-goog-credential|sas[_-]?token|shared[_-]?access[_-]?signature)$/i;

/**
 * Redact a URL only when it carries credentials, webhook capability paths, or secret query tokens,
 * preserving ordinary documentation links (e.g. `https://example.com/docs#section`).
 *
 * @param {string} rawMatch
 * @returns {string}
 */
function redactSecretUrlOnly(rawMatch) {
  // A delimiter-separated URL list (`https://a.test/docs,https://user:pw@b.test`) is one regex
  // match; check every URL on its own so a clean first URL never shields a credentialed later one.
  const parts = rawMatch.split(URL_LIST_DELIM_RE);
  if (parts.length > 1) {
    return parts.map((part, i) => (i % 2 === 0 ? redactSecretUrlOnly(part) : part)).join('');
  }
  // Two URLs glued together without a delimiter cannot be split safely: use the fail-closed shared redactor.
  if (/:\/\/[\s\S]*[a-z][a-z0-9+.-]{1,23}:\/\//i.test(rawMatch)) return redactUrlMatch(rawMatch);
  try {
    const parsed = new URL(rawMatch.replace(/[.,;:!?)\]}'"]+$/, ''));
    const hasUserinfo = Boolean(parsed.username || parsed.password);
    const isCapabilityHost = URL_CAPABILITY_OR_CRED_HOST_RE.test(parsed.hostname);
    const isWebhookPath = /\/(?:webhooks?|incoming-webhooks?)\/[^/\s]{8,}/i.test(parsed.pathname);
    let hasSecretQuery = false;
    for (const [k, v] of parsed.searchParams.entries()) {
      if (SIGNED_URL_PARAM_RE.test(k) || SECRET_ENV_VAR_NAME_RE.test(k) || SECRET_TOKEN_RE.test(v)) {
        SECRET_TOKEN_RE.lastIndex = 0;
        hasSecretQuery = true;
        break;
      }
      SECRET_TOKEN_RE.lastIndex = 0;
    }
    if (!hasUserinfo && !isCapabilityHost && !isWebhookPath && !hasSecretQuery) {
      return rawMatch;
    }
    return redactUrlMatch(rawMatch);
  } catch {
    // Unparseable: keep plain text, but never keep something that may carry `user:pass@`.
    return rawMatch.includes('@') ? redactUrlMatch(rawMatch) : rawMatch;
  }
}

/**
 * Apply YAML secret-block redaction (multi-line `password: |` values and their indented
 * continuation lines) inside Markdown YAML front matter and fenced code blocks. Prose outside them
 * is untouched; an unterminated front matter block or fence runs to the end of the text, so its
 * content is still redacted.
 *
 * @param {string} text
 * @returns {string}
 */
function redactMarkdownFencedSecretBlocks(text) {
  const lines = text.split('\n');
  const out = [];
  let startAt = 0;
  // YAML front matter (`---` on the first line up to the next `---`/`...` line, as in `SKILL.md`).
  // An unterminated block runs to the end of the text, so its content is still redacted.
  if (/^﻿?---[ \t]*$/.test(lines[0])) {
    let close = lines.length;
    for (let i = 1; i < lines.length; i += 1) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) {
        close = i;
        break;
      }
    }
    out.push(lines[0]);
    if (close > 1) out.push(redactYamlSecretBlocks(redactYamlContainerSecrets(lines.slice(1, close).join('\n'))));
    startAt = close;
  }
  /** @type {string[]} */
  let body = [];
  /** @type {string[]} */
  let prose = [];
  /** @type {{ ch: string, len: number } | null} */
  let fence = null;
  const flushProse = () => {
    if (prose.length > 0) out.push(...redactMarkdownProseSecretBlocks(prose));
    prose = [];
  };
  for (const line of lines.slice(startAt)) {
    // A fence may be indented by any amount and sit inside list items or block quotes.
    const m = MD_FENCE_RE.exec(line);
    if (!fence) {
      if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
        flushProse();
        out.push(line);
        fence = { ch: m[1][0], len: m[1].length };
      } else {
        prose.push(line);
      }
    } else if (m && m[1][0] === fence.ch && m[1].length >= fence.len && !m[2].trim()) {
      if (body.length > 0) out.push(redactYamlSecretBlocks(redactYamlContainerSecrets(body.join('\n'))));
      out.push(line);
      body = [];
      fence = null;
    } else {
      body.push(line);
    }
  }
  flushProse();
  if (fence && body.length > 0) out.push(redactYamlSecretBlocks(redactYamlContainerSecrets(body.join('\n'))));
  return out.join('\n');
}

const MD_CONTAINER_PREFIX_SRC = '[ \\t]*(?:(?:[-*+]|\\d{1,9}[.)])[ \\t]+|>[ \\t]?)*';
const MD_FENCE_RE = new RegExp(`^${MD_CONTAINER_PREFIX_SRC}(\`{3,}|~{3,})(.*)$`);
const MD_SECRET_KEY_LINE_RE = new RegExp(`^(${MD_CONTAINER_PREFIX_SRC})(["']?)([A-Za-z0-9_.-]+)\\2[ \\t]*:[ \\t]*(.*)$`);
const YAML_BLOCK_SCALAR_INDICATOR_RE = /^[|>][+-]?[0-9]?[+-]?[ \t]*(?:#.*)?$/;

/** Width of the leading whitespace and block-quote markers of a Markdown line. @param {string} line */
function markdownIndentWidth(line) {
  return /^[ \t]*(?:>[ \t]?)*[ \t]*/.exec(line)[0].length;
}

/**
 * Redact multi-line secret values in Markdown outside fenced blocks: indented code blocks, list
 * items and block quotes. A secret key with a block scalar marker (`password: |`) is redacted
 * together with its more-indented body lines; inside an indented code block (four spaces or a
 * tab) the same holds for a secret key whose value starts on the following, more-indented lines.
 *
 * @param {string[]} lines
 * @returns {string[]}
 */
function redactMarkdownProseSecretBlocks(lines) {
  const out = [];
  let dropWidth = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (dropWidth !== -1) {
      if (!line.trim() || markdownIndentWidth(line) > dropWidth) continue;
      dropWidth = -1;
    }
    const m = MD_SECRET_KEY_LINE_RE.exec(line);
    if (m && SECRET_JSON_KEY_RE.test(m[3])) {
      const value = m[4].trim();
      let multiline = YAML_BLOCK_SCALAR_INDICATOR_RE.test(value);
      if (!multiline && !value && /^(?: {4}|\t| {1,3}\t)/.test(line)) {
        let j = i + 1;
        while (j < lines.length && !lines[j].trim()) j += 1;
        multiline = j < lines.length && markdownIndentWidth(lines[j]) > m[1].length;
      }
      if (multiline) {
        out.push(`${m[1]}${m[2]}${m[3]}${m[2]}: [REDACTED]`);
        dropWidth = m[1].length;
        continue;
      }
    }
    out.push(line);
  }
  return out;
}

const YAML_MAPPING_LINE_RE =
  /^(([ \t]*(?:-[ \t]+)*)(?:"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)'|([^\s:#'"[{][^:\n]*?))[ \t]*:)(?:[ \t]+(.*))?[ \t]*$/;
const YAML_FLOW_PAIR_RE =
  /([{,][ \t]*)(?:"([^"\n]*)"|'([^'\n]*)'|([^\s,:{}"']+))([ \t]*:[ \t]*)("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,{}]*?)(?=[ \t]*[,}])/g;

// A block mapping line whose value is only a number, bare or quoted (`max_tokens: 1024`, `MAX_THINKING_TOKENS: "8000"`).
const YAML_TOKEN_COUNT_LINE_RE =
  /^([ \t]*)(?:-[ \t]+)*["']?([A-Za-z0-9_.-]+)["']?[ \t]*:[ \t]+(?:"[ \t]*-?\d+(?:\.\d+)?[ \t]*"|'[ \t]*-?\d+(?:\.\d+)?[ \t]*'|-?\d+(?:\.\d+)?)[ \t]*(?:#.*)?$/;

const YAML_FLOW_ENV_ITEM_RE = /([[,][ \t]*["']?)([A-Za-z_][A-Za-z0-9_.-]*)=([^,\]"'\n]*)/g;
const YAML_FLOW_CONTAINER_KEY_RE = new RegExp(`(?:^|[{,\\s])["']?${ENV_OR_HEADER_CONTAINER_RE.source.slice(1, -1)}["']?[ \\t]*:`, 'i');

/** @param {string} raw @returns {boolean} */
function isSafeOrRedactedScalar(raw) {
  const bare = raw.trim().replace(/^(["'])([\s\S]*)\1$/, '$2').trim();
  return SAFE_PLACEHOLDER_VALUE_RE.test(bare) || ALREADY_REDACTED_VALUE_RE.test(bare);
}

/**
 * Apply the credential-name rules of `env`/`headers` containers (`ENV_OR_HEADER_CONTAINER_RE`) to
 * YAML mappings: under such a key every `*-Key`/`*_TOKEN`/... name is a credential, including
 * names the generic key patterns do not know (`X-Functions-Key`). Handles block mappings, block
 * and multi-line values (redacted with their body lines), one-line flow mappings and
 * `- NAME=value` list entries. Line-based (zero dependencies); values become a bare `[REDACTED]`.
 *
 * @param {string} text
 * @returns {string}
 */
function redactYamlContainerSecrets(text) {
  const lines = String(text).split('\n');
  const out = [];
  /** @type {number[]} */
  const containers = [];
  // Anchors that a container key or a merge key refers to (`headers: *common`, `<<: *common`): the
  // mapping under `common: &common` is then a header/env mapping wherever its anchor is defined.
  /** @type {Set<string>} */
  const containerAnchors = new Set();
  for (const line of lines) {
    const am = /^[ \t]*(?:-[ \t]+)*["']?([^\s:#'"]+)["']?[ \t]*:[ \t]*(\*[^\n]*|\[[^\n]*\*[^\n]*)$/.exec(line);
    if (am && (am[1] === '<<' || ENV_OR_HEADER_CONTAINER_RE.test(am[1]))) {
      for (const ref of am[2].matchAll(/\*([^\s,\]}]+)/g)) containerAnchors.add(ref[1]);
    }
  }
  /** @param {string} flow */
  const redactFlowPairs = (flow) =>
    flow
      .replace(YAML_FLOW_PAIR_RE, (pair, lead, dq, sq, plain, sep, raw) =>
        SECRET_ENV_VAR_NAME_RE.test(String(dq ?? sq ?? plain ?? '').trim()) && raw.trim() && !isSafeOrRedactedScalar(raw)
          ? `${pair.slice(0, pair.length - raw.length)}"[REDACTED]"`
          : pair
      )
      .replace(YAML_FLOW_ENV_ITEM_RE, (item, lead, name, raw) =>
        SECRET_ENV_VAR_NAME_RE.test(name) && raw.trim() && !isSafeOrRedactedScalar(raw) ? `${lead}${name}=[REDACTED]` : item
      );
  let dropCol = -1;
  let scalarCol = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) {
      if (dropCol === -1) out.push(line);
      continue;
    }
    const indent = /^[ \t]*/.exec(line)[0].length;
    if (dropCol !== -1) {
      if (indent > dropCol) continue;
      dropCol = -1;
    }
    if (scalarCol !== -1) {
      if (indent > scalarCol) {
        out.push(line);
        continue;
      }
      scalarCol = -1;
    }
    const trimmed = line.trimStart();
    if (trimmed.startsWith('#')) {
      out.push(line);
      continue;
    }
    const isListItem = /^-(?:[ \t]|$)/.test(trimmed);
    // A sequence may sit at the column of its parent key (`headers:` / `- X-Api-Key: ...`).
    while (containers.length > 0) {
      const top = containers[containers.length - 1];
      if (indent > top || (indent === top && isListItem)) break;
      containers.pop();
    }
    const inContainer = containers.length > 0;
    const m = YAML_MAPPING_LINE_RE.exec(line);
    if (!m) {
      const em = inContainer ? /^([ \t]*-[ \t]+)(["']?)([A-Za-z_][A-Za-z0-9_.-]*)=(.*)$/.exec(line) : null;
      if (em && SECRET_ENV_VAR_NAME_RE.test(em[3])) {
        const rawValue = em[2] && em[4].trimEnd().endsWith(em[2]) ? em[4].trimEnd().slice(0, -1) : em[4];
        if (!isSafeOrRedactedScalar(rawValue)) {
          out.push(`${em[1]}${em[2]}${em[3]}=[REDACTED]${em[2]}`);
          continue;
        }
      }
      // A flow collection without a block key (`- { headers: { X-Api-Key: ... } }`).
      out.push(/[{[]/.test(line) && (inContainer || YAML_FLOW_CONTAINER_KEY_RE.test(line)) ? redactFlowPairs(line) : line);
      continue;
    }
    const key = (m[3] ?? m[4] ?? m[5] ?? '').trim();
    const keyCol = m[2].length;
    // Node properties (`&anchor`, `!!tag`) come before the value and do not change what it is.
    const rawValue = (m[6] || '').trim();
    const props = /^(?:[&!][^\s]*[ \t]*)+/.exec(rawValue)?.[0] || '';
    const anchor = /&([^\s]+)/.exec(props)?.[1] || '';
    const value = rawValue.slice(props.length);
    const valueIsComment = value.startsWith('#');
    const isBlockScalar = YAML_BLOCK_SCALAR_INDICATOR_RE.test(value);
    if (inContainer && SECRET_ENV_VAR_NAME_RE.test(key)) {
      let redact = true;
      if (!value || valueIsComment) {
        // No inline value: a credential only when a nested value follows on deeper lines.
        let j = i + 1;
        while (j < lines.length && !lines[j].trim()) j += 1;
        redact = j < lines.length && /^[ \t]*/.exec(lines[j])[0].length > keyCol;
      } else if (!isBlockScalar) {
        redact = !isSafeOrRedactedScalar(value.replace(/[ \t]+#.*$/, ''));
      }
      if (redact) {
        out.push(`${m[1]} [REDACTED]`);
        dropCol = keyCol;
        continue;
      }
      out.push(line);
      continue;
    }
    const isContainerKey = ENV_OR_HEADER_CONTAINER_RE.test(key) || (anchor !== '' && containerAnchors.has(anchor));
    const opensBlock = !value || valueIsComment || /^\{[ \t]*(?:#.*)?$/.test(value);
    if (isContainerKey && opensBlock) {
      containers.push(keyCol);
    } else if (/[{[]/.test(value) && (inContainer || isContainerKey || YAML_FLOW_CONTAINER_KEY_RE.test(value))) {
      // Flow collections, also nested ones (`mcp: { headers: { X-Api-Key: ... } }`).
      const flow = redactFlowPairs(value);
      out.push(flow === value ? line : `${m[1]} ${props}${flow}`);
      continue;
    } else if (isBlockScalar) {
      scalarCol = indent;
    }
    out.push(line);
  }
  return out.join('\n');
}

/**
 * Keep an assignment whose value is already redacted or a safe template placeholder; redact every other value.
 *
 * @param {string} m
 * @param {string} prefix
 * @returns {string}
 */
function redactAssignUnlessSafe(m, prefix) {
  const value = m.slice(prefix.length);
  const bare = value.replace(/^(["'])([\s\S]*)\1$/, '$2').trim();
  if (SAFE_PLACEHOLDER_VALUE_RE.test(bare) || ALREADY_REDACTED_VALUE_RE.test(bare)) return m;
  return `${prefix}[REDACTED]`;
}

/**
 * Run content-level secret redaction WITHOUT replacing home directory paths,
 * used to detect whether text contains any live plaintext secret.
 *
 * @param {string} text
 * @param {string} [relPath]
 * @returns {string}
 */
function scrubSecretsOnly(text, relPath = '') {
  let out = String(text ?? '').replace(/\r\n?/g, '\n');
  const trimmed = out.trim();
  const isJsonLike = /\.jsonc?$/i.test(relPath) || (trimmed.startsWith('{') && trimmed.endsWith('}'));
  const isToml = /\.toml$/i.test(relPath);
  const isYamlLike = /\.ya?ml$/i.test(relPath);
  const isMarkdown = /\.md$/i.test(relPath);
  // YAML token counts (`MAX_THINKING_TOKENS: "8000"`) are set aside as comment lines for the scan.
  /** @type {Map<string, string>} */
  const yamlCountLines = new Map();
  if (isYamlLike) {
    const nonce = crypto.randomBytes(6).toString('hex');
    out = out
      .split('\n')
      .map((line) => {
        const cm = YAML_TOKEN_COUNT_LINE_RE.exec(line);
        if (!cm || !TOKEN_COUNT_KEY_RE.test(cm[2])) return line;
        const marker = `${cm[1]}# hm-count-line-${nonce}-${yamlCountLines.size}`;
        yamlCountLines.set(marker, line);
        return marker;
      })
      .join('\n');
  }
  out = redactPemBlocks(out);
  out = redactJsonSecretValues(out);
  if (isYamlLike) out = redactYamlContainerSecrets(out);
  if (!isJsonLike && !isToml && (isYamlLike || !isMarkdown)) {
    out = redactYamlSecretBlocks(out);
  } else if (isMarkdown) {
    out = redactMarkdownFencedSecretBlocks(out);
  }
  out = out.replace(URL_CANDIDATE_RE, redactSecretUrlOnly);
  out = out
    .replace(SECRET_TOKEN_RE, '[REDACTED]')
    .replace(AUTH_BEARER_RE, '$1[REDACTED]')
    .replace(AUTH_BASIC_RE, '$1[REDACTED]')
    .replace(AUTH_HEADER_RE, '$1[REDACTED]')
    .replace(COOKIE_HEADER_RE, '$1[REDACTED]');
  // Header arguments (`curl -H "X-Functions-Key: ..."`): the `headers` credential-name rules.
  // `Authorization` and cookies have their own scheme-aware matchers above.
  /** @param {string} m @param {string} prefix @param {string} name @param {string} value */
  const redactHeaderArg = (m, prefix, name, value) =>
    /^(?:proxy-)?authorization$|cookie$/i.test(name) || !SECRET_ENV_VAR_NAME_RE.test(name) || isSafeOrRedactedScalar(value)
      ? m
      : `${prefix}[REDACTED]`;
  out = out
    .replace(HEADER_ARG_QUOTED_RE, (m, prefix, _q, name, value) => redactHeaderArg(m, prefix, name, value))
    .replace(HEADER_ARG_BARE_RE, redactHeaderArg);
  // PowerShell assignments. A value that is only a variable reference (`"$env:GITHUB_TOKEN"`) stays.
  /** @param {string} m @param {string} prefix @param {string} value @param {string | null} name */
  const redactPsValue = (m, prefix, value, name) => {
    const bare = value.replace(/^(["'])([\s\S]*)\1$/, '$2').trim();
    if (name !== null && !SECRET_ENV_VAR_NAME_RE.test(name) && !SECRET_JSON_KEY_RE.test(name)) return m;
    if (PS_VARIABLE_REFERENCE_RE.test(bare) || isSafeOrRedactedScalar(value)) return m;
    return `${prefix}[REDACTED]`;
  };
  out = out
    .replace(PS_VAR_ASSIGN_RE, (m, prefix) => redactPsValue(m, prefix, m.slice(prefix.length), null))
    .replace(PS_ENV_ITEM_RE, (m, prefix, name, value) => redactPsValue(m, prefix, value, name))
    .replace(PS_ENV_ITEM_VALUE_FIRST_RE, (m, prefix, value, name) => redactPsValue(m, prefix, value, name))
    .replace(PS_SET_ENV_CALL_RE, (m, prefix, name, value) => redactPsValue(m, prefix, value, name));
  // Shared CLI-argument credential redaction (`--token x`, `--user a:b`, `"--password", "x"`).
  out = redactCliArgCredentials(out, { strictShortFlags: true });
  out = out
    .replace(ENV_LINE_SECRET_ASSIGN_RE, redactAssignUnlessSafe)
    .replace(INLINE_SECRET_ASSIGN_RE, redactAssignUnlessSafe)
    .replace(QUERY_SECRET_ASSIGN_RE, redactAssignUnlessSafe);
  out = redactStandaloneJwts(out);
  if (yamlCountLines.size > 0) {
    out = out
      .split('\n')
      .map((line) => yamlCountLines.get(line) ?? line)
      .join('\n');
  }
  return out;
}

/**
 * Detect whether a text payload contains unredacted plaintext secrets (API tokens, PEM keys,
 * JWTs, auth headers, URL credentials, CLI credential arguments, JSON/YAML/env secret fields
 * with non-placeholder values). A `.toml` file the structured walker cannot parse counts as
 * containing secrets, so `link` refuses it.
 *
 * @param {string} text
 * @param {string} [relPath]
 * @returns {boolean}
 */
export function detectPlaintextSecrets(text, relPath = '') {
  if (typeof text !== 'string' || !text) return false;
  const normalized = normalizeSafePlaceholdersForScan(text.replace(/\r\n?/g, '\n'));
  // Allow explicitly empty JSON secret fields (e.g. `"apiKey": ""` or `"token": null`)
  const withoutEmptyJsonScalars = normalized.replace(
    /(["'][A-Za-z0-9_.-]{0,48}(?:api[_-]?keys?|access[_-]?tokens?|refresh[_-]?tokens?|auth[_-]?tokens?|id[_-]?tokens?|session[_-]?tokens?|security[_-]?tokens?|secret[_-]?access[_-]?keys?|access[_-]?keys?(?:[_-]?id)?|secret[_-]?keys?|client[_-]?secrets?|private[_-]?keys?|signing[_-]?keys?|signing[_-]?secrets?|webhook[_-]?secrets?|passwords?|passwd|pwd|tokens?|secrets?|credentials?|authorization|_?auth|set[_-]?cookie|cookies?)["']\s*:\s*)(?:""|''|null|false|true)/gi,
    '$1"[REDACTED]"'
  );
  if (/\.jsonc?$/i.test(relPath)) {
    // The structured walker sees credential keys the raw-text patterns miss (`headers` entries such
    // as `Ocp-Apim-Subscription-Key`) and keeps numeric token counts (`"max_tokens": 1024`).
    const parsed = parseJsoncSafe(withoutEmptyJsonScalars);
    // Fail closed: JSON/JSONC the parser rejects (a truncated MCP config) is never cleared by the
    // generic text scan, which cannot see `headers`/`env` credential names.
    if (parsed === null || typeof parsed !== 'object') return text.trim() !== '';
    if (redactJsonValueRecursive(parsed, {}).redacted) return true;
    const withoutCounts = withoutEmptyJsonScalars.replace(JSON_TOKEN_COUNT_RE, '$1"[REDACTED]"');
    return scrubSecretsOnly(withoutCounts, relPath) !== withoutCounts;
  }
  if (/\.ya?ml$/i.test(relPath)) {
    // Fail closed on YAML the line check rejects, as for TOML and JSON.
    if (!yamlLinesLookValid(normalized)) return true;
    // `api_key: "[REDACTED]"` (the quoted marker export writes) is the same safe value as the bare
    // marker: compare both sides without the quotes so a quoting change is not a credential.
    const unquoted = withoutEmptyJsonScalars.replace(YAML_QUOTED_REDACTED_RE, '$1$3');
    return scrubSecretsOnly(unquoted, relPath).replace(YAML_QUOTED_REDACTED_RE, '$1$3') !== unquoted;
  }
  if (/\.toml$/i.test(relPath)) {
    // Raw-text patterns miss quoted keys (`"X-Api-Key" = "..."`) and `http_headers`/`env` tables;
    // the structured walker sees them. Bare numbers stay (`model_max_output_tokens = 4096`).
    // Fail closed: TOML the walker cannot parse is never cleared by the generic text scan.
    const structured = redactTomlStructured(withoutEmptyJsonScalars, { keepBareScalars: true });
    if (structured === null || structured !== withoutEmptyJsonScalars) return true;
  }
  const scrubbed = scrubSecretsOnly(withoutEmptyJsonScalars, relPath);
  return scrubbed !== withoutEmptyJsonScalars;
}

// `"max_tokens": 1024`: a numeric token count in JSON text, masked before the raw-text secret scan.
const JSON_TOKEN_COUNT_RE =
  /("(?:[A-Za-z0-9_.-]*(?:max|min|num|total|input|output|context|completion|prompt|thinking|reasoning|budget|limit|count)[A-Za-z0-9_-]*tokens?)"\s*:\s*)(?:-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|"\s*-?[0-9]+(?:\.[0-9]+)?\s*")(?=\s*[,}\]\r\n]|\s*$)/gi;

/** Thrown inside redaction helpers when content cannot be redacted without losing data. */
class RedactionRefusedError extends Error {
  /** @param {string} reason */
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Losslessly redact text of any size up to the dotfile cap. `redactSensitiveOutput` discards the
 * head of inputs over 256 KiB, so larger text is split at top-level line starts (never inside an
 * indented block, so multi-line YAML/JSON secret values stay in one chunk) and redacted per chunk.
 * Throws `RedactionRefusedError` when no safe split exists.
 *
 * @param {string} text
 * @param {string | undefined} homeDir
 * @returns {string}
 */
function redactTextLossless(text, homeDir) {
  const norm = String(text ?? '').replace(/\r\n?/g, '\n');
  if (norm.length <= REDACT_CHUNK_CHARS) return redactSensitiveOutput(norm, { homeDir });
  if (norm.length > MAX_DOTFILE_BYTES) throw new RedactionRefusedError('exceeds-size-cap');
  const pre = redactPemBlocks(norm);
  const parts = [];
  let start = 0;
  while (start < pre.length) {
    if (pre.length - start <= REDACT_CHUNK_CHARS) {
      parts.push(pre.slice(start));
      break;
    }
    let cut = -1;
    let idx = pre.lastIndexOf('\n', start + REDACT_CHUNK_CHARS - 1);
    while (idx > start) {
      const next = pre[idx + 1];
      if (next !== undefined && !/[\s\]})]/.test(next)) {
        cut = idx + 1;
        break;
      }
      idx = pre.lastIndexOf('\n', idx - 1);
    }
    if (cut === -1) throw new RedactionRefusedError('exceeds-safe-redaction-bounds');
    parts.push(pre.slice(start, cut));
    start = cut;
  }
  return parts.map((part) => redactSensitiveOutput(part, { homeDir })).join('');
}

/**
 * Recursively redact secret keys, sensitive env vars, headers, tokens, CLI flag/value pairs and
 * home paths in a parsed JSON value while keeping the output valid JSON.
 *
 * @param {any} value
 * @param {{ homeDir?: string, inEnvOrHeaders?: boolean }} opts
 * @returns {{ value: any, redacted: boolean }}
 */
/**
 * Whether the argument after a secret-bearing flag is a credential. The short flags `-u`/`-U`/`-b`
 * also have harmless meanings (`git push -u origin`), so their value counts only when it has the
 * credential shape (`user:pass`, `name=value`); the same rule the text scanner uses.
 *
 * @param {string} flag
 * @param {string} value
 * @returns {boolean}
 */
function isCredentialFlagValue(flag, value) {
  if (HEADER_FLAG_ARG_RE.test(flag)) return false;
  const short = /^-([uUb])$/.exec(flag);
  if (!short) return true;
  return short[1] === 'b' ? value.includes('=') : value.includes(':');
}

/**
 * Replacement for the argument that follows a secret-bearing or header flag in an argument array,
 * or `null` when it stays. After `-H`/`--header` the argument is `Name: value`: the value is
 * redacted when the name is a credential name by the `headers` container rules (`X-Functions-Key`).
 *
 * @param {string} flag
 * @param {string} value
 * @returns {string | null}
 */
function redactFlagValue(flag, value) {
  if (HEADER_FLAG_ARG_RE.test(flag)) {
    const hm = /^([ \t]*([A-Za-z0-9_.-]+)[ \t]*:[ \t]*)([\s\S]+)$/.exec(value);
    if (!hm || !SECRET_ENV_VAR_NAME_RE.test(hm[2]) || isSafeOrRedactedScalar(hm[3])) return null;
    return `${hm[1]}[REDACTED]`;
  }
  return isCredentialFlagValue(flag, value) ? '[REDACTED]' : null;
}

/** @param {string} arg @returns {boolean} */
function isValueTakingSecretFlag(arg) {
  return SECRET_CLI_FLAG_ARG_RE.test(arg) || HEADER_FLAG_ARG_RE.test(arg);
}

function redactJsonValueRecursive(value, opts) {
  const { homeDir, inEnvOrHeaders = false } = opts;
  if (typeof value === 'string') {
    if (SAFE_PLACEHOLDER_VALUE_RE.test(value.trim())) {
      return { value, redacted: false };
    }
    // Secret-only scrub: `redactTextLossless` strips every URL query, which breaks non-secret
    // settings such as `https://mcp.example.com/sse?transport=sse`.
    const scrubbed = scrubSecretsOnly(replaceHomePrefix(value, homeDir));
    return { value: scrubbed, redacted: scrubbed !== value };
  }
  if (Array.isArray(value)) {
    let anyRedacted = false;
    let previousIsSecretFlag = '';
    const out = value.map((item) => {
      // `["--token", "secret"]`: the element after a secret-bearing flag is its value; redact the pair as a unit.
      if (previousIsSecretFlag && (typeof item === 'string' || typeof item === 'number')) {
        const flag = previousIsSecretFlag;
        previousIsSecretFlag = '';
        const text = String(item).trim();
        if (SAFE_PLACEHOLDER_VALUE_RE.test(text) || ALREADY_REDACTED_VALUE_RE.test(text)) return item;
        const replacement = redactFlagValue(flag, text);
        if (replacement !== null) {
          anyRedacted = true;
          return replacement;
        }
      }
      previousIsSecretFlag = typeof item === 'string' && isValueTakingSecretFlag(item.trim()) ? item.trim() : '';
      const res = redactJsonValueRecursive(item, { homeDir, inEnvOrHeaders: false });
      if (res.redacted) anyRedacted = true;
      return res.value;
    });
    return { value: out, redacted: anyRedacted };
  }
  if (value && typeof value === 'object') {
    let anyRedacted = false;
    /** @type {Record<string, any>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const childIsEnvOrHeaders = ENV_OR_HEADER_CONTAINER_RE.test(k);
      const isSecretKey =
        SECRET_JSON_KEY_RE.test(k) ||
        (inEnvOrHeaders && SECRET_ENV_VAR_NAME_RE.test(k));

      const isTokenCount =
        (typeof v === 'number' || (typeof v === 'string' && NUMERIC_STRING_RE.test(v))) && TOKEN_COUNT_KEY_RE.test(k);
      if (isTokenCount) {
        out[k] = v;
        continue;
      }
      if (isSecretKey && !isTokenCount && v !== null && v !== undefined && typeof v !== 'boolean') {
        if (typeof v === 'string' && SAFE_PLACEHOLDER_VALUE_RE.test(v.trim())) {
          out[k] = v;
        } else {
          out[k] = '[REDACTED]';
          anyRedacted = true;
        }
        continue;
      }

      const childRes = redactJsonValueRecursive(v, { homeDir, inEnvOrHeaders: childIsEnvOrHeaders });
      if (childRes.redacted) anyRedacted = true;
      out[k] = childRes.value;
    }
    return { value: out, redacted: anyRedacted };
  }
  return { value, redacted: false };
}

/**
 * Replace home-directory prefixes with `~` (plain, forward-slash, backslash and TOML/JSON-escaped variants).
 *
 * @param {string} text
 * @param {string | undefined} homeDir
 * @param {string} [homeToken] replacement for the home directory (`~`; `$HOME` in shell hooks, where a quoted `~` does not expand).
 * @returns {string}
 */
function replaceHomePrefix(text, homeDir, homeToken = '~') {
  let out = text;
  if (typeof homeDir === 'string' && homeDir.trim().length > 1) {
    const cleanHome = homeDir.trim().replace(/[\\/]+$/, '');
    const back = cleanHome.replace(/\//g, '\\');
    const variants = [...new Set([cleanHome, cleanHome.replace(/\\/g, '/'), back, back.replace(/\\/g, '\\\\')])]
      .filter((h) => h.length > 1)
      .sort((a, b) => b.length - a.length);
    for (const h of variants) {
      const escaped = h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(escaped + '(?=[\\\\/\\s"\'`)|,;:]|$)', 'g'), () => homeToken);
    }
  }
  return out;
}

const TOML_KEY_SEG_SRC = `(?:"(?:[^"\\\\\\n]|\\\\.)*"|'[^'\\n]*'|[A-Za-z0-9_-]+)`;
const TOML_KEY_PATH_RE = new RegExp(`${TOML_KEY_SEG_SRC}(?:[ \\t]*\\.[ \\t]*${TOML_KEY_SEG_SRC})*`, 'y');
const TOML_KEY_SEG_RE = new RegExp(TOML_KEY_SEG_SRC, 'g');
const TOML_KEY_PATH_SRC = `${TOML_KEY_SEG_SRC}(?:[ \\t]*\\.[ \\t]*${TOML_KEY_SEG_SRC})*`;
// A header is `[key.path]` or `[[key.path]]`; quoted segments may contain `]` (`[projects."a]b"]`).
const TOML_HEADER_RE = new RegExp(
  `\\[\\[[ \\t]*(${TOML_KEY_PATH_SRC})[ \\t]*\\]\\]|\\[[ \\t]*(${TOML_KEY_PATH_SRC})[ \\t]*\\]`,
  'y'
);
const TOML_BARE_VALUE_RE = /[A-Za-z0-9_+\-.:]+(?: [0-9][0-9:.+\-Z]*)?/y;
const TOML_BARE_VALID_RE =
  /^(?:true|false|[+-]?(?:inf|nan)|[+-]?[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?|0x[0-9A-Fa-f_]+|0o[0-7_]+|0b[01_]+|\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;
// Keys that hold a token COUNT (`model_max_output_tokens = 4096`), not a credential.
const TOKEN_COUNT_KEY_RE =
  /(?:max|min|num|total|input|output|context|completion|prompt|thinking|reasoning|budget|limit|count)[A-Za-z0-9_-]*tokens?$/i;
// A count written as a string (`"MAX_THINKING_TOKENS": "8000"` in an `env` table).
const NUMERIC_STRING_RE = /^\s*-?\d+(\.\d+)?\s*$/;
const TOML_BARE_NUMBER_RE = /^[+-]?(?:[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?|0x[0-9A-Fa-f_]+|0o[0-7_]+|0b[01_]+)$/;
const TOML_ENV_CONTAINER_RE = ENV_OR_HEADER_CONTAINER_RE;

/** @param {string} rawKeyPath @returns {string[]} */
function tomlKeySegments(rawKeyPath) {
  return (rawKeyPath.match(TOML_KEY_SEG_RE) || []).map((seg) =>
    seg.length >= 2 && (seg[0] === '"' || seg[0] === "'") ? seg.slice(1, -1) : seg
  );
}

/**
 * Structure-preserving TOML redactor/validator. Walks the document (tables, dotted keys, basic,
 * literal and multi-line strings, arrays, inline tables, comments) and re-emits it with secret
 * values replaced by the quoted TOML string `"[REDACTED]"`, so the output stays valid TOML.
 * Returns `null` when the input is not TOML this walker accepts; running it over its own output
 * is the post-redaction validity check.
 *
 * @param {string} text
 * @param {{ homeDir?: string, keepBareScalars?: boolean }} [opts] `keepBareScalars` leaves unquoted
 *   dates/times under secret-looking keys untouched (secret detection, not export). Numbers under a
 *   credential key are redacted in both modes; token counts stay.
 * @returns {string | null}
 */
function redactTomlStructured(text, opts = {}) {
  const src = String(text ?? '').replace(/\r\n?/g, '\n');
  const len = src.length;
  /** @type {string[]} */
  const out = [];
  let pos = 0;
  let failed = false;

  /** @param {string} inner */
  const scrubInner = (inner) => {
    let v = replaceHomePrefix(inner, opts.homeDir);
    v = redactPemBlocks(v);
    v = v.replace(URL_CANDIDATE_RE, redactSecretUrlOnly);
    v = v
      .replace(SECRET_TOKEN_RE, '[REDACTED]')
      .replace(AUTH_BEARER_RE, '$1[REDACTED]')
      .replace(AUTH_BASIC_RE, '$1[REDACTED]')
      .replace(AUTH_HEADER_RE, '$1[REDACTED]')
      .replace(COOKIE_HEADER_RE, '$1[REDACTED]');
    v = redactCliArgCredentials(v, { strictShortFlags: true });
    v = v.replace(INLINE_SECRET_ASSIGN_RE, redactAssignUnlessSafe).replace(QUERY_SECRET_ASSIGN_RE, redactAssignUnlessSafe);
    return redactStandaloneJwts(v);
  };

  /** Copy spaces/tabs (and newlines + comments when `multiline`) to the output. @param {boolean} multiline */
  const skipTrivia = (multiline) => {
    for (;;) {
      const ch = src[pos];
      if (ch === ' ' || ch === '\t' || (multiline && ch === '\n')) {
        out.push(ch);
        pos += 1;
      } else if (ch === '#') {
        let end = src.indexOf('\n', pos);
        if (end === -1) end = len;
        out.push('#' + scrubSecretsOnly(replaceHomePrefix(src.slice(pos + 1, end), opts.homeDir), 'comment.md'));
        pos = end;
        if (!multiline) return;
      } else {
        return;
      }
    }
  };

  /** @returns {{ raw: string, open: string, inner: string } | null} */
  const readString = () => {
    const q = src[pos];
    const triple = src.startsWith(q.repeat(3), pos);
    const open = triple ? q.repeat(3) : q;
    let j = pos + open.length;
    for (;;) {
      if (j >= len) return null;
      const ch = src[j];
      if (!triple && ch === '\n') return null;
      if (q === '"' && ch === '\\') {
        j += 2;
        continue;
      }
      if (src.startsWith(open, j)) {
        let end = j + open.length;
        // Up to two extra quotes may directly precede a multi-line closing delimiter.
        if (triple) {
          let extra = 0;
          while (extra < 2 && src[end] === q) {
            end += 1;
            extra += 1;
          }
        }
        const raw = src.slice(pos, end);
        pos = end;
        return { raw, open, inner: raw.slice(open.length, raw.length - open.length) };
      }
      j += 1;
    }
  };

  /**
   * Parse one value at `pos`; emit it (redacted when `secret`) and report the plain text of a string value.
   *
   * @param {{ secret: boolean, inEnv: boolean, countKey?: boolean, flag?: string }} ctx `countKey`: the key names a
   *   token count, so a bare number under it is kept. `flag`: the preceding array element, a secret-bearing CLI flag.
   * @param {number} depth
   * @returns {{ ok: boolean, stringText: string | null }}
   */
  const readValue = (ctx, depth) => {
    if (depth > 64 || pos >= len) return { ok: false, stringText: null };
    const ch = src[pos];
    if (ch === '"' || ch === "'") {
      const str = readString();
      if (!str) return { ok: false, stringText: null };
      const flagRepl = ctx.flag ? redactFlagValue(ctx.flag, str.inner.trim()) : null;
      if (!ctx.secret && flagRepl !== null && flagRepl !== '[REDACTED]') {
        // `["-H", "X-Functions-Key: value"]`: keep the header name, redact its value.
        out.push(`"${flagRepl.replace(/[\\"]/g, '\\$&')}"`);
        return { ok: true, stringText: str.inner };
      }
      if (ctx.countKey && NUMERIC_STRING_RE.test(str.inner)) {
        // `MAX_THINKING_TOKENS = "8000"`: a token count written as a string stays.
        out.push(str.raw);
      } else if (ctx.secret || flagRepl !== null) {
        const bare = str.inner.trim();
        out.push(SAFE_PLACEHOLDER_VALUE_RE.test(bare) || ALREADY_REDACTED_VALUE_RE.test(bare) ? str.raw : '"[REDACTED]"');
      } else {
        out.push(str.open + scrubInner(str.inner) + str.open);
      }
      return { ok: true, stringText: str.inner };
    }
    if (ch === '[' || ch === '{') {
      const mark = out.length;
      const isArray = ch === '[';
      out.push(ch);
      pos += 1;
      let nextIsFlagValue = '';
      let first = true;
      for (;;) {
        skipTrivia(true);
        if (pos >= len) return { ok: false, stringText: null };
        if (src[pos] === (isArray ? ']' : '}')) {
          out.push(src[pos]);
          pos += 1;
          break;
        }
        if (!first) {
          if (src[pos] !== ',') return { ok: false, stringText: null };
          out.push(',');
          pos += 1;
          skipTrivia(true);
          if (src[pos] === (isArray ? ']' : '}')) {
            out.push(src[pos]);
            pos += 1;
            break;
          }
        }
        first = false;
        /** @type {{ secret: boolean, inEnv: boolean, countKey?: boolean, flag?: string }} */
        let childCtx = { secret: false, inEnv: false };
        if (isArray) {
          childCtx = { secret: false, inEnv: false, flag: nextIsFlagValue };
        } else {
          TOML_KEY_PATH_RE.lastIndex = pos;
          const km = TOML_KEY_PATH_RE.exec(src);
          if (!km) return { ok: false, stringText: null };
          out.push(replaceHomePrefix(km[0], opts.homeDir));
          pos += km[0].length;
          skipTrivia(false);
          if (src[pos] !== '=') return { ok: false, stringText: null };
          out.push('=');
          pos += 1;
          skipTrivia(false);
          const segs = tomlKeySegments(km[0]);
          const last = segs[segs.length - 1] || '';
          const envHere = ctx.inEnv || segs.slice(0, -1).some((seg) => TOML_ENV_CONTAINER_RE.test(seg));
          childCtx = {
            secret: segs.some((seg) => SECRET_JSON_KEY_RE.test(seg)) || (envHere && SECRET_ENV_VAR_NAME_RE.test(last)),
            inEnv: TOML_ENV_CONTAINER_RE.test(last),
            countKey: !ctx.secret && TOKEN_COUNT_KEY_RE.test(last),
          };
        }
        const child = readValue(childCtx, depth + 1);
        if (!child.ok) return { ok: false, stringText: null };
        nextIsFlagValue =
          isArray && !childCtx.flag && child.stringText !== null && isValueTakingSecretFlag(child.stringText.trim())
            ? child.stringText.trim()
            : '';
      }
      if (ctx.secret) {
        out.length = mark;
        out.push('"[REDACTED]"');
      }
      return { ok: true, stringText: null };
    }
    TOML_BARE_VALUE_RE.lastIndex = pos;
    const bm = TOML_BARE_VALUE_RE.exec(src);
    if (!bm || !TOML_BARE_VALID_RE.test(bm[0])) return { ok: false, stringText: null };
    pos += bm[0].length;
    // A number under a credential key is a credential (`"X-Functions-Key" = 12345`); only token
    // counts, booleans and (for detection, `keepBareScalars`) dates/times stay.
    const isNumber = TOML_BARE_NUMBER_RE.test(bm[0]);
    const secretHere = ctx.secret || Boolean(ctx.flag && isNumber && isCredentialFlagValue(ctx.flag, bm[0]));
    const keepBare =
      !secretHere ||
      bm[0] === 'true' ||
      bm[0] === 'false' ||
      (ctx.countKey && isNumber) ||
      (Boolean(opts.keepBareScalars) && !isNumber);
    out.push(keepBare ? bm[0] : '"[REDACTED]"');
    return { ok: true, stringText: null };
  };

  let sectionSecret = false;
  let sectionEnv = false;
  while (pos < len && !failed) {
    skipTrivia(true);
    if (pos >= len) break;
    if (src[pos] === '[') {
      TOML_HEADER_RE.lastIndex = pos;
      const hm = TOML_HEADER_RE.exec(src);
      if (!hm) {
        failed = true;
        break;
      }
      const segs = tomlKeySegments(hm[1] ?? hm[2]);
      sectionSecret = segs.some((seg) => SECRET_JSON_KEY_RE.test(seg));
      sectionEnv = segs.some((seg) => TOML_ENV_CONTAINER_RE.test(seg));
      // Quoted table segments carry machine-local paths too (`[projects."/Users/me/repo"]`).
      out.push(replaceHomePrefix(hm[0], opts.homeDir));
      pos += hm[0].length;
    } else {
      TOML_KEY_PATH_RE.lastIndex = pos;
      const km = TOML_KEY_PATH_RE.exec(src);
      if (!km) {
        failed = true;
        break;
      }
      out.push(replaceHomePrefix(km[0], opts.homeDir));
      pos += km[0].length;
      skipTrivia(false);
      if (src[pos] !== '=') {
        failed = true;
        break;
      }
      out.push('=');
      pos += 1;
      skipTrivia(false);
      const segs = tomlKeySegments(km[0]);
      const last = segs[segs.length - 1] || '';
      const envHere = sectionEnv || segs.slice(0, -1).some((seg) => TOML_ENV_CONTAINER_RE.test(seg));
      const res = readValue(
        {
          secret:
            sectionSecret ||
            segs.some((seg) => SECRET_JSON_KEY_RE.test(seg)) ||
            (envHere && SECRET_ENV_VAR_NAME_RE.test(last)),
          inEnv: TOML_ENV_CONTAINER_RE.test(last),
          countKey: !sectionSecret && TOKEN_COUNT_KEY_RE.test(last),
        },
        0
      );
      if (!res.ok) {
        failed = true;
        break;
      }
    }
    skipTrivia(false);
    if (pos < len && src[pos] !== '\n') failed = true;
  }
  return failed ? null : out.join('');
}

const SCRIPT_LIKE_EXT_RE = /\.(?:sh|bash|zsh|fish|ksh|ps1|psm1|cmd|bat|py|rb|pl|js|mjs|cjs|ts)$/i;
const YAML_BARE_REDACTED_RE = /((?::|-)[ \t]+)(\[REDACTED[^\]\n"']*\])/g;
const YAML_QUOTED_REDACTED_RE = /((?::|-)[ \t]+)(["'])(\[REDACTED[^\]\n"']*\])\2/g;

/**
 * Line-level YAML syntax check (zero-dependency, not a parser): every quoted scalar closes on its
 * line and every flow collection that opens a value is balanced, with only a comment after it.
 * Block scalar bodies are skipped. `redactDotfileContent` refuses a redaction that turns a
 * document passing this check into one failing it.
 *
 * @param {string} text
 * @returns {boolean}
 */
function yamlLinesLookValid(text) {
  let blockIndent = -1;
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    const indent = /^[ \t]*/.exec(line)[0].length;
    if (blockIndent !== -1) {
      if (indent > blockIndent) continue;
      blockIndent = -1;
    }
    if (line.trimStart().startsWith('#')) continue;
    const m = /^[ \t]*(?:-[ \t]+)*(?:(?:"[^"\n]*"|'[^'\n]*'|[^\s:#'"[{][^:#\n]*?)[ \t]*:(?:[ \t]+|$))?(.*)$/.exec(line);
    const value = m ? m[1] : line.trim();
    if (/^[|>][+-]?[0-9]?[+-]?[ \t]*(?:#.*)?$/.test(value)) {
      blockIndent = indent;
      continue;
    }
    let rest = null;
    if (value[0] === '"' || value[0] === "'") {
      const qm = (value[0] === '"' ? /^"(?:[^"\\]|\\.)*"/ : /^'(?:[^']|'')*'/).exec(value);
      if (!qm) return false;
      rest = value.slice(qm[0].length);
    } else if (value[0] === '[' || value[0] === '{') {
      let depth = 0;
      let quote = '';
      let i = 0;
      for (; i < value.length; i += 1) {
        const ch = value[i];
        if (quote) {
          if (quote === '"' && ch === '\\') i += 1;
          else if (ch === quote) quote = '';
        } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '[' || ch === '{') depth += 1;
        else if ((ch === ']' || ch === '}') && --depth === 0) break;
      }
      if (depth !== 0 || quote) return false;
      rest = value.slice(i + 1);
    }
    if (rest !== null && !/^[ \t]*(?:#.*)?$/.test(rest)) return false;
  }
  return true;
}

/**
 * Redact secrets and machine-specific home paths from dotfile text content for portable export.
 * Preserves valid JSON for `.json`/`.jsonc` files, valid TOML for `.toml` files and line-valid
 * YAML for `.yaml`/`.yml` files, and never truncates:
 * content that cannot be redacted losslessly and validly is reported through `refused` (with empty
 * `content`) so callers skip the file without writing it.
 *
 * @param {string} rawText
 * @param {string} relPath
 * @param {{ homeDir?: string }} [opts]
 * @returns {{ content: string, redacted: boolean, refused: string | null }}
 */
export function redactDotfileContent(rawText, relPath = '', opts = {}) {
  const text = String(rawText ?? '');
  const homeDir = opts.homeDir || os.homedir();
  const normalized = text.replace(/\r\n?/g, '\n');

  try {
    // `.jsonc` (commented OpenCode config) takes the structured path too: comments are dropped, the result is valid JSON.
    if (/\.jsonc?$/i.test(relPath)) {
      const parsed = parseJsoncSafe(text);
      if (parsed !== null && typeof parsed === 'object') {
        const res = redactJsonValueRecursive(parsed, { homeDir });
        const formatted = JSON.stringify(res.value, null, 2) + '\n';
        // Defense-in-depth: verify no residual plaintext secret survived JSON serialization
        if (detectPlaintextSecrets(formatted, relPath)) {
          const rescrubbed = redactTextLossless(formatted, homeDir);
          if (parseJsoncSafe(rescrubbed) === null) {
            return { content: '', redacted: true, refused: 'redaction-invalid-json' };
          }
          return { content: rescrubbed, redacted: true, refused: null };
        }
        return { content: formatted, redacted: res.redacted, refused: null };
      }
      // Not JSON/JSONC this parser accepts: fail closed. A text scan cannot see `headers`/`env`
      // credential names (`X-Functions-Key`), so it must never clear an unparseable file.
      if (!normalized.trim()) return { content: normalized, redacted: false, refused: null };
      return { content: '', redacted: true, refused: 'redaction-invalid-json' };
    }

    if (/\.ya?ml$/i.test(relPath)) {
      // Fail closed: YAML the line check rejects cannot be scanned key by key.
      if (!yamlLinesLookValid(normalized)) {
        return { content: '', redacted: true, refused: 'redaction-invalid-yaml' };
      }
      // Quote bare `[REDACTED]` placeholders so a redacted scalar stays a scalar (not a flow sequence).
      const scrubbed = scrubSecretsOnly(replaceHomePrefix(normalized, homeDir), relPath).replace(
        YAML_BARE_REDACTED_RE,
        '$1"$2"'
      );
      if (scrubbed !== normalized && !yamlLinesLookValid(scrubbed)) {
        return { content: '', redacted: true, refused: 'redaction-invalid-yaml' };
      }
      return { content: scrubbed, redacted: scrubbed !== normalized, refused: null };
    }

    if (/\.toml$/i.test(relPath)) {
      const structured = redactTomlStructured(normalized, { homeDir });
      if (structured !== null) {
        // Validate the redacted document is still TOML before it can be written.
        if (redactTomlStructured(structured, { homeDir }) === null) {
          return { content: '', redacted: true, refused: 'redaction-invalid-toml' };
        }
        return { content: structured, redacted: structured !== normalized, refused: null };
      }
      // Not TOML this walker accepts: fail closed. A generic text scan cannot see quoted keys or
      // `env`/`http_headers` tables, so it must never clear an unparseable file.
      return { content: '', redacted: true, refused: 'redaction-invalid-toml' };
    }

    if (/\.md$/i.test(relPath)) {
      // Preserve benign Markdown documentation links while strictly redacting home paths and all secrets
      const scrubbed = scrubSecretsOnly(replaceHomePrefix(normalized, homeDir), relPath);
      return { content: scrubbed, redacted: scrubbed !== normalized, refused: null };
    }

    if (SCRIPT_LIKE_EXT_RE.test(relPath) || normalized.startsWith('#!')) {
      // Hooks and other executable text: credential-aware short flags, so `git push -u origin main` stays runnable.
      // A shell does not expand `~` inside quotes (`"~/bin/helper"`), so shell and PowerShell hooks
      // get `$HOME`, which both expand in double quotes and unquoted; batch files get `%USERPROFILE%`.
      const firstLine = normalized.slice(0, normalized.indexOf('\n') === -1 ? 200 : normalized.indexOf('\n'));
      const homeToken =
        /\.(?:sh|bash|zsh|fish|ksh|ps1|psm1)$/i.test(relPath) || /^#!.*\b(?:sh|bash|zsh|ksh|fish|dash|pwsh)\b/.test(firstLine)
          ? '$HOME'
          : /\.(?:cmd|bat)$/i.test(relPath)
            ? '%USERPROFILE%'
            : '~';
      const scrubbed = scrubSecretsOnly(replaceHomePrefix(normalized, homeDir, homeToken), relPath);
      return { content: scrubbed, redacted: scrubbed !== normalized, refused: null };
    }

    const scrubbed = redactTextLossless(normalized, homeDir);
    return { content: scrubbed, redacted: scrubbed !== normalized, refused: null };
  } catch (err) {
    if (err instanceof RedactionRefusedError) {
      return { content: '', redacted: true, refused: err.reason };
    }
    throw err;
  }
}

/**
 * Read a single local regular file safely (bounded size, non-binary, non-symlink optional).
 *
 * @param {string} filePath
 * @param {{ fsOps?: typeof fs, allowSymlink?: boolean, maxBytes?: number }} [opts]
 * @returns {{ ok: true, buffer: Buffer, text: string, sha256: string, sizeBytes: number, mode: number } | { ok: false, reason: string }}
 */
function readSafeTextFile(filePath, opts = {}) {
  const fsOps = opts.fsOps || fs;
  const maxBytes = opts.maxBytes || MAX_DOTFILE_BYTES;
  const allowSymlink = Boolean(opts.allowSymlink);
  const consts = fsOps.constants || fs.constants;
  const noFollow = !allowSymlink && typeof consts.O_NOFOLLOW === 'number' ? consts.O_NOFOLLOW : 0;
  const nonBlock = typeof consts.O_NONBLOCK === 'number' ? consts.O_NONBLOCK : 0;

  // Without `O_NOFOLLOW` (Windows) the leaf is checked with `lstat` and the opened descriptor must
  // be that same file (device and inode), so a leaf swapped in between is refused.
  let preLstat = null;
  if (!allowSymlink && noFollow === 0) {
    try {
      preLstat = fsOps.lstatSync(filePath);
    } catch (err) {
      return { ok: false, reason: err?.code === 'ENOENT' ? 'not-found' : 'read-error' };
    }
    if (preLstat.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  }

  let fd;
  try {
    fd = fsOps.openSync(filePath, consts.O_RDONLY | noFollow | nonBlock);
  } catch (err) {
    const code = err?.code || '';
    if (!allowSymlink && (code === 'ELOOP' || code === 'EMLINK')) return { ok: false, reason: 'symlink' };
    if (code === 'ENOENT') {
      return { ok: false, reason: allowSymlink && lstatSafe(filePath, fsOps)?.isSymbolicLink() ? 'broken-symlink' : 'not-found' };
    }
    return { ok: false, reason: 'read-error' };
  }
  try {
    // Type, size and bytes all come from this one descriptor: the file that is checked is the file that is read.
    const st = fsOps.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (preLstat && !(preLstat.isFile() && st.dev === preLstat.dev && st.ino === preLstat.ino)) {
      return { ok: false, reason: 'symlink' };
    }
    if (st.size > maxBytes) return { ok: false, reason: 'exceeds-size-cap' };
    // At most the cap plus one byte is read, so a file that grows after `fstat` is refused, not buffered.
    const buf = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(Number(st.size), 0)) + 1);
    let total = 0;
    while (total < buf.length) {
      const n = fsOps.readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > maxBytes) return { ok: false, reason: 'exceeds-size-cap' };
    if (total > st.size) return { ok: false, reason: 'read-error' };
    const data = Buffer.from(buf.subarray(0, total));
    if (isBinaryBuffer(data)) return { ok: false, reason: 'binary' };
    // Strict UTF-8: a lossy decode (Windows-1252, UTF-16) would silently change the file that is written.
    try {
      STRICT_UTF8_DECODER.decode(data);
    } catch {
      return { ok: false, reason: 'unsupported-encoding' };
    }
    return {
      ok: true,
      buffer: data,
      text: data.toString('utf8'),
      sha256: sha256Hex(data),
      sizeBytes: data.length,
      mode: Number(st.mode) || 0,
    };
  } catch {
    return { ok: false, reason: 'read-error' };
  } finally {
    try {
      fsOps.closeSync(fd);
    } catch {
      // best-effort close; the read result is already decided
    }
  }
}

/**
 * File mode for an exported or managed copy: keep the owner execute bit of POSIX hooks/scripts
 * (`0o700`), otherwise owner read/write only (`0o600`). Group/other bits are never carried over.
 *
 * @param {number} sourceMode
 * @param {DotfileEnv} env
 * @returns {number}
 */
function portableCopyMode(sourceMode, env) {
  return !env.isWin && (Number(sourceMode) & 0o100) !== 0 ? 0o700 : 0o600;
}

/**
 * Walk a directory tree bounded by depth and entry count, returning sorted files and excluded entries.
 * Refuses symlink escapes outside `rootDir`.
 *
 * @param {string} rootDir
 * @param {{ fsOps?: typeof fs, platform?: string, allowInternalSymlinks?: boolean }} [opts]
 * @returns {{ files: Array<{ absPath: string, relPath: string }>, excluded: Array<{ path: string, reason: string }> }}
 */
function walkSafeDirectory(rootDir, opts = {}) {
  const fsOps = opts.fsOps || fs;
  const platform = opts.platform || process.platform;
  const files = [];
  const excluded = [];
  const absRoot = path.resolve(rootDir);
  const realRoot = realpathSafe(absRoot, fsOps) || absRoot;

  /** @type {Array<{ dir: string, depth: number, rel: string }>} */
  const stack = [{ dir: absRoot, depth: 0, rel: '' }];
  let visited = 0;

  while (stack.length > 0) {
    const { dir, depth, rel: dirRel } = stack.pop();
    if (depth > MAX_DIR_DEPTH) {
      excluded.push({ path: dir, reason: 'max-depth' });
      continue;
    }

    let names;
    try {
      names = fsOps.readdirSync(dir);
    } catch {
      excluded.push({ path: dir, reason: 'read-error' });
      continue;
    }

    names.sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      if (visited >= MAX_DIR_ENTRIES) {
        excluded.push({ path: path.join(dir, name), reason: 'walk-limit' });
        break;
      }
      visited += 1;

      const full = path.join(dir, name);
      // Validate the raw component BEFORE building the POSIX relative path: a literal `\` in a POSIX
      // filename must never be reinterpreted as a separator, and the assembled path must stay contained.
      if (!isPortablePathComponent(name) || !isPathInsideDir(full, absRoot, platform)) {
        excluded.push({ path: full, reason: 'nonportable-path' });
        continue;
      }
      const rel = dirRel ? `${dirRel}/${name}` : name;
      const lower = name.toLowerCase();

      if (AUTH_DIR_SEGMENTS.has(lower)) {
        excluded.push({ path: full, reason: 'protected-auth' });
        continue;
      }
      if (STATE_OR_HISTORY_DIR_SEGMENTS.has(lower)) {
        excluded.push({ path: full, reason: 'sqlite-or-history' });
        continue;
      }
      if (EXCLUDED_DIR_SEGMENTS.has(lower)) {
        excluded.push({ path: full, reason: 'excluded-dir' });
        continue;
      }

      const lst = lstatSafe(full, fsOps);
      if (!lst) {
        excluded.push({ path: full, reason: 'read-error' });
        continue;
      }

      if (lst.isSymbolicLink()) {
        const realChild = realpathSafe(full, fsOps);
        if (!realChild || !isPathInsideDir(realChild, realRoot, platform)) {
          excluded.push({ path: full, reason: 'symlink-escape' });
          continue;
        }
        if (!opts.allowInternalSymlinks) {
          excluded.push({ path: full, reason: 'symlink' });
          continue;
        }
      }

      if (lst.isDirectory()) {
        if (depth < MAX_DIR_DEPTH) {
          stack.push({ dir: full, depth: depth + 1, rel });
        } else {
          excluded.push({ path: full, reason: 'max-depth' });
        }
      } else if (lst.isFile()) {
        // Classify the path below the walked root: a root under `~/backups/...` or `~/logs/...`
        // must not exclude every file by the name of an ancestor directory.
        const pathExcl = classifyDotfilePathExclusion('/' + rel);
        if (pathExcl) {
          excluded.push({ path: full, reason: pathExcl });
          continue;
        }
        files.push({ absPath: full, relPath: rel });
      } else {
        excluded.push({ path: full, reason: 'not-regular-file' });
      }
    }
  }

  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { files, excluded };
}

/**
 * Compute a deterministic SHA-256 hash over all text files inside a directory tree,
 * while simultaneously verifying no excluded/binary/secret files are present.
 *
 * With `requireComplete`, ANY entry the walk could not inventory (skipped/excluded directory such
 * as an unexpected `.git`, read error, depth or entry limit, symlink, special file) fails the
 * inspection, so a tree is only linked, copied or declared unchanged when every entry was seen.
 *
 * @param {string} dirPath
 * @param {{ fsOps?: typeof fs, platform?: string, checkSecrets?: boolean, requireComplete?: boolean }} [opts]
 * @returns {{ ok: true, sha256: string, fileCount: number, files: Array<{ absPath: string, relPath: string, sha256: string }> } | { ok: false, reason: string, offendingPath?: string }}
 */
export function inspectAndHashDirectory(dirPath, opts = {}) {
  const fsOps = opts.fsOps || fs;
  const checkSecrets = opts.checkSecrets !== false;
  const walked = walkSafeDirectory(dirPath, opts);

  for (const ex of walked.excluded) {
    if (
      ex.reason === 'protected-auth' ||
      ex.reason === 'sqlite-or-history' ||
      ex.reason === 'symlink-escape' ||
      ex.reason === 'nonportable-path' ||
      ex.reason === 'binary'
    ) {
      return { ok: false, reason: ex.reason, offendingPath: ex.path };
    }
  }
  if (opts.requireComplete && walked.excluded.length > 0) {
    const first = walked.excluded[0];
    return { ok: false, reason: first.reason, offendingPath: first.path };
  }

  const hash = crypto.createHash('sha256');
  const fileHashes = [];
  for (const f of walked.files) {
    const read = readSafeTextFile(f.absPath, { fsOps, allowSymlink: false });
    if (read.ok === false) {
      return { ok: false, reason: read.reason, offendingPath: f.absPath };
    }
    if (checkSecrets && detectPlaintextSecrets(read.text, f.relPath)) {
      return { ok: false, reason: 'secret-content', offendingPath: f.absPath };
    }
    hash.update(f.relPath);
    hash.update('\0');
    hash.update(read.sha256);
    hash.update('\n');
    fileHashes.push({ absPath: f.absPath, relPath: f.relPath, sha256: read.sha256 });
  }

  return {
    ok: true,
    sha256: hash.digest('hex'),
    fileCount: fileHashes.length,
    files: fileHashes,
  };
}

/**
 * Resolve a source-repo relative path (supporting both canonical portable layout and
 * allowlisted dot-prefixed mirror layout) to its canonical repo key and host target path.
 *
 * @param {string} rawRel
 * @param {DotfileEnv} env
 * @returns {{
 *   repoKey: string,
 *   category: DotfileCategory,
 *   kind: DotfileEntryKind,
 *   hostPath: string,
 *   redactTemplate: boolean,
 *   wslRel: string | null,
 * } | null}
 */
export function resolveAllowlistedSourceRelPath(rawRel, env) {
  // Reject nonportable components on the RAW path, before any separator conversion.
  if (typeof rawRel !== 'string' || !rawRel || rawRel.includes('\0')) return null;
  if (!env.isWin && rawRel.includes('\\')) return null;
  if (rawRel.split(/[\\/]+/).some((seg) => seg === '..')) return null;
  const rel = toPosixRel(rawRel);
  if (!isSafeRelativePath(rel)) return null;

  // 1. Exact file allowlist match (portable or mirror)
  for (const spec of PORTABLE_FILE_SPECS) {
    if (rel === spec.repoRel || (spec.mirrorRel && rel === spec.mirrorRel)) {
      return {
        repoKey: spec.repoRel,
        category: spec.category,
        kind: 'file',
        hostPath: spec.resolveHostPath(env),
        redactTemplate: spec.redactTemplate,
        wslRel: spec.wslRel,
      };
    }
  }

  // 2. Directory-based allowlist match
  for (const spec of PORTABLE_DIR_SPECS) {
    const prefixes = [spec.repoRel];
    if (spec.mirrorRel) prefixes.push(spec.mirrorRel);
    for (const prefix of prefixes) {
      if (rel.startsWith(`${prefix}/`)) {
        const sub = rel.slice(prefix.length + 1);
        if (!isSafeRelativePath(sub)) return null;
        const baseDir = spec.resolveHostDir(env);
        const assembled = path.join(baseDir, ...sub.split('/'));
        if (!isPathInsideDir(assembled, baseDir, env.platform)) return null;
        if (spec.entryKind === 'dir') {
          // Only immediate child skill directory names map to dir entries
          if (sub.includes('/')) return null;
          return {
            repoKey: `${spec.repoRel}/${sub}`,
            category: spec.category,
            kind: 'dir',
            hostPath: assembled,
            redactTemplate: spec.redactTemplate,
            wslRel: spec.wslRel ? `${spec.wslRel}/${sub}` : null,
          };
        }
        return {
          repoKey: `${spec.repoRel}/${sub}`,
          category: spec.category,
          kind: 'file',
          hostPath: assembled,
          redactTemplate: spec.redactTemplate,
          wslRel: spec.wslRel ? `${spec.wslRel}/${sub}` : null,
        };
      }
    }
  }

  // 3. Flat skills/<skillName> shorthand -> ~/.agents/skills/<skillName>
  if (rel.startsWith('skills/')) {
    const sub = rel.slice('skills/'.length);
    if (isSafeRelativePath(sub) && !sub.includes('/') && !SKILL_NAMESPACE_NAMES.has(sub.toLowerCase())) {
      return {
        repoKey: `skills/agents/${sub}`,
        category: 'skills',
        kind: 'dir',
        hostPath: path.join(env.homeDir, '.agents', 'skills', sub),
        redactTemplate: false,
        wslRel: `.agents/skills/${sub}`,
      };
    }
  }

  return null;
}

/**
 * Check if `candidatePath` is inside any of the allowed local host roots.
 *
 * @param {string} candidatePath
 * @param {DotfileEnv} env
 * @returns {boolean}
 */
function isWithinHostRoots(candidatePath, env) {
  if (!candidatePath || isRemoteOrWslUncPath(candidatePath)) return false;
  const roots = [env.homeDir, env.configDir, env.xdgConfigHome, env.appData, env.localAppData].filter(Boolean);
  if (!roots.some((root) => isPathInsideDir(candidatePath, root, env.platform))) return false;
  // Physical check: a symlinked parent (e.g. `~/.claude -> /elsewhere`) must not move the target out of the host roots.
  const physLeaf = resolvePhysicalLeafPath(candidatePath, env.fsOps);
  if (!physLeaf) return false;
  return roots.some((root) => {
    const physRoot = resolvePhysicalPath(root, env.fsOps);
    return Boolean(physRoot) && isPathInsideDir(physLeaf, physRoot, env.platform);
  });
}

/**
 * Physical roots a host dotfile's symlink referent may live in: the host roots plus the tracked
 * dotfiles source repository (managed links legitimately point there).
 *
 * @param {DotfileEnv} env
 * @param {Record<string, any>} [opts]
 * @returns {string[]}
 */
function getApprovedReferentRoots(env, opts = {}) {
  const lexical = [env.homeDir, env.configDir, env.xdgConfigHome, env.appData, env.localAppData];
  const tracked = loadDotfilesState(opts).sourceDir;
  if (tracked && !isRemoteOrWslUncPath(tracked)) lexical.push(tracked);
  const roots = [];
  for (const root of lexical) {
    if (!root) continue;
    const phys = resolvePhysicalPath(root, env.fsOps);
    if (phys && !roots.includes(phys)) roots.push(phys);
  }
  return roots.sort((a, b) => b.length - a.length);
}

/**
 * Resolve every symlink of an existing host path and verify the PHYSICAL referent: it must stay
 * inside an approved root and pass the same path exclusion checks as the lexical path.
 *
 * @param {string} hostPath
 * @param {DotfileEnv} env
 * @param {string[]} approvedRoots
 * @returns {{ ok: true, realPath: string } | { ok: false, reason: string }}
 */
function resolveApprovedReferent(hostPath, env, approvedRoots) {
  const real = realpathSafe(hostPath, env.fsOps);
  if (!real) return { ok: false, reason: lstatSafe(hostPath, env.fsOps) ? 'broken-symlink' : 'not-found' };
  if (isRemoteOrWslUncPath(real)) return { ok: false, reason: 'remote-unc' };
  const root = approvedRoots.find((r) => isPathInsideDir(real, r, env.platform));
  if (!root) return { ok: false, reason: 'symlink-escape' };
  const tail = path.relative(root, real);
  if (tail) {
    const excl = classifyDotfilePathExclusion(path.join(path.sep, tail));
    if (excl) return { ok: false, reason: excl };
  }
  return { ok: true, realPath: real };
}

/**
 * Read a host dotfile through its verified physical referent (symlinks resolved and approved first).
 *
 * @param {string} hostPath
 * @param {DotfileEnv} env
 * @param {string[]} approvedRoots
 * @returns {ReturnType<typeof readSafeTextFile>}
 */
function readHostDotfile(hostPath, env, approvedRoots) {
  const referent = resolveApprovedReferent(hostPath, env, approvedRoots);
  if (referent.ok === false) return { ok: false, reason: referent.reason };
  return readSafeTextFile(referent.realPath, { fsOps: env.fsOps, allowSymlink: false });
}

/**
 * Discover all allowlisted, secret-safe dotfiles currently present on the local host.
 * Also reports excluded files (e.g. protected auth/credentials/SQLite/history) found in harness dirs.
 *
 * @param {Record<string, any>} [opts]
 * @returns {{
 *   entries: Array<{
 *     repoKey: string,
 *     category: DotfileCategory,
 *     kind: DotfileEntryKind,
 *     hostPath: string,
 *     redactTemplate: boolean,
 *     wslRel: string | null,
 *     sha256: string,
 *     fileCount: number,
 *   }>,
 *   excluded: Array<{ path: string, reason: string }>,
 * }}
 */
export function discoverHostDotfiles(opts = {}) {
  const env = resolveDotfilesEnv(opts);
  const approvedRoots = getApprovedReferentRoots(env, opts);
  const trackedLinkTargets = new Set(
    Object.values(loadDotfilesState(opts).entries)
      .filter((rec) => rec && typeof rec.targetPath === 'string' && rec.method !== 'copy')
      .map((rec) => exactPathKey(rec.targetPath, env))
  );
  const entries = [];
  const excluded = [];
  const seenKeys = new Set();

  // 1. Scan well-known harness root dirs for excluded secret/state files so audit output reports them cleanly
  const auditDirs = [
    path.join(env.homeDir, '.claude'),
    path.join(env.homeDir, '.codex'),
    path.join(env.homeDir, '.gemini'),
    path.join(env.homeDir, '.cursor'),
    path.join(env.homeDir, '.hermes'),
    path.join(env.homeDir, '.agents'),
    path.join(env.xdgConfigHome, 'opencode'),
    env.configDir,
  ];
  const seenExcluded = new Set();
  const recordExcluded = (p, reason) => {
    const key = `${exactPathKey(p, env)}|${reason}`;
    if (seenExcluded.has(key)) return;
    seenExcluded.add(key);
    excluded.push({ path: p, reason });
  };

  for (const dir of auditDirs) {
    const lst = lstatSafe(dir, env.fsOps);
    if (!lst || !lst.isDirectory() || lst.isSymbolicLink()) continue;
    let names;
    try {
      names = env.fsOps.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      const reason = classifyDotfilePathExclusion(full);
      if (reason && reason !== 'excluded-dir') {
        recordExcluded(full, reason);
      }
    }
  }

  // 2. Allowlisted single files
  for (const spec of PORTABLE_FILE_SPECS) {
    const hostPath = spec.resolveHostPath(env);
    if (!isWithinHostRoots(hostPath, env)) continue;
    const pathExcl = classifyDotfilePathExclusion(hostPath);
    if (pathExcl) {
      recordExcluded(hostPath, pathExcl);
      continue;
    }
    const lst = lstatSafe(hostPath, env.fsOps);
    if (!lst) continue;
    const read = readHostDotfile(hostPath, env, approvedRoots);
    if (read.ok === false) {
      if (read.reason !== 'not-found') recordExcluded(hostPath, read.reason);
      continue;
    }
    if (!seenKeys.has(spec.repoRel)) {
      seenKeys.add(spec.repoRel);
      entries.push({
        repoKey: spec.repoRel,
        category: spec.category,
        kind: 'file',
        hostPath,
        redactTemplate: spec.redactTemplate,
        wslRel: spec.wslRel,
        sha256: read.sha256,
        fileCount: 1,
      });
    }
  }

  // 3. Allowlisted directories (skills, themes, hooks)
  for (const spec of PORTABLE_DIR_SPECS) {
    const hostDir = spec.resolveHostDir(env);
    if (!isWithinHostRoots(hostDir, env)) continue;
    const dirStat = lstatSafe(hostDir, env.fsOps);
    if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;

    if (spec.entryKind === 'dir') {
      let children;
      try {
        children = env.fsOps.readdirSync(hostDir);
      } catch {
        continue;
      }
      children.sort((a, b) => a.localeCompare(b));
      for (const child of children) {
        if (!isSafeRelativePath(child)) continue;
        const childPath = path.join(hostDir, child);
        const pathExcl = classifyDotfilePathExclusion(childPath);
        if (pathExcl) {
          recordExcluded(childPath, pathExcl);
          continue;
        }
        const childLst = lstatSafe(childPath, env.fsOps);
        if (!childLst) continue;
        let isDir = childLst.isDirectory();
        if (childLst.isSymbolicLink()) {
          try {
            isDir = env.fsOps.statSync(childPath).isDirectory();
          } catch {
            isDir = false;
          }
        }
        if (!isDir) continue;
        const childReferent = resolveApprovedReferent(childPath, env, approvedRoots);
        if (childReferent.ok === false) {
          recordExcluded(childPath, childReferent.reason);
          continue;
        }
        const inspected = inspectAndHashDirectory(childReferent.realPath, {
          fsOps: env.fsOps,
          platform: env.platform,
          checkSecrets: false, // Export redacts text files; check path/binary safety here
        });
        if (inspected.ok === false) {
          recordExcluded(inspected.offendingPath || childPath, inspected.reason);
          continue;
        }
        if (inspected.fileCount === 0) continue;
        const repoKey = `${spec.repoRel}/${child}`;
        if (!seenKeys.has(repoKey)) {
          seenKeys.add(repoKey);
          entries.push({
            repoKey,
            category: spec.category,
            kind: 'dir',
            hostPath: childPath,
            redactTemplate: spec.redactTemplate,
            wslRel: spec.wslRel ? `${spec.wslRel}/${child}` : null,
            sha256: inspected.sha256,
            fileCount: inspected.fileCount,
          });
        }
      }
    } else {
      const walked = walkSafeDirectory(hostDir, { fsOps: env.fsOps, platform: env.platform });
      /** @type {Array<{ absPath: string, relPath: string }>} */
      const managedLinks = [];
      for (const ex of walked.excluded) {
        // An hm-managed file symlink (tracked in state) is exported through its physical referent,
        // which `readHostDotfile` below checks against the approved roots and every exclusion.
        if (
          (ex.reason === 'symlink' || ex.reason === 'symlink-escape') &&
          trackedLinkTargets.has(exactPathKey(ex.path, env)) &&
          !classifyDotfilePathExclusion(ex.path)
        ) {
          const relPath = toPosixRel(path.relative(hostDir, ex.path));
          if (isSafeRelativePath(relPath)) {
            managedLinks.push({ absPath: ex.path, relPath });
            continue;
          }
        }
        recordExcluded(ex.path, ex.reason);
      }
      for (const f of [...walked.files, ...managedLinks]) {
        const repoKey = `${spec.repoRel}/${f.relPath}`;
        const read = readHostDotfile(f.absPath, env, approvedRoots);
        if (read.ok === false) {
          recordExcluded(f.absPath, read.reason);
          continue;
        }
        if (!seenKeys.has(repoKey)) {
          seenKeys.add(repoKey);
          entries.push({
            repoKey,
            category: spec.category,
            kind: 'file',
            hostPath: f.absPath,
            redactTemplate: spec.redactTemplate,
            wslRel: spec.wslRel ? `${spec.wslRel}/${f.relPath}` : null,
            sha256: read.sha256,
            fileCount: 1,
          });
        }
      }
    }
  }

  entries.sort((a, b) => a.repoKey.localeCompare(b.repoKey));
  excluded.sort((a, b) => a.path.localeCompare(b.path));
  return { entries, excluded };
}

/**
 * Discover all allowlisted, secret-safe dotfile entries inside a portable dotfiles `--source` directory.
 * Strictly rejects path traversal, symlink escapes, non-allowlisted files, protected auth/secret/SQLite
 * files, binary files, and files containing unredacted plaintext secrets.
 *
 * @param {string} sourceDir
 * @param {Record<string, any>} [opts]
 * @returns {{
 *   ok: boolean,
 *   error?: string,
 *   code?: string,
 *   sourceDir: string,
 *   entries: Array<{
 *     repoKey: string,
 *     sourceRel: string,
 *     sourcePath: string,
 *     targetPath: string,
 *     category: DotfileCategory,
 *     kind: DotfileEntryKind,
 *     redactTemplate: boolean,
 *     wslRel: string | null,
 *     sha256: string,
 *     fileCount: number,
 *   }>,
 *   excluded: Array<{ path: string, relPath: string, reason: string }>,
 * }}
 */
export function discoverSourceDotfiles(sourceDir, opts = {}) {
  const env = resolveDotfilesEnv(opts);
  if (typeof sourceDir !== 'string' || !sourceDir.trim()) {
    return { ok: false, code: 'EINVAL', error: 'Dotfiles source directory is required.', sourceDir: '', entries: [], excluded: [] };
  }
  if (isRemoteOrWslUncPath(sourceDir)) {
    return {
      ok: false,
      code: 'EACCES',
      error: 'Refused remote SMB or WSL UNC path as dotfiles source directory.',
      sourceDir,
      entries: [],
      excluded: [],
    };
  }

  const absSource = path.resolve(sourceDir.trim());
  const rootStat = lstatSafe(absSource, env.fsOps);
  if (!rootStat) {
    return {
      ok: false,
      code: 'ENOENT',
      error: `Dotfiles source directory does not exist: ${absSource}`,
      sourceDir: absSource,
      entries: [],
      excluded: [],
    };
  }
  if (!rootStat.isDirectory()) {
    return {
      ok: false,
      code: 'ENOTDIR',
      error: `Dotfiles source path is not a directory: ${absSource}`,
      sourceDir: absSource,
      entries: [],
      excluded: [],
    };
  }

  const realSource = realpathSafe(absSource, env.fsOps) || absSource;
  const entries = [];
  const excluded = [];
  const seenRepoKeys = new Set();

  /** @param {string} absPath @param {string} relPath @param {string} reason */
  const addExcluded = (absPath, relPath, reason) => {
    excluded.push({ path: absPath, relPath, reason });
  };

  /** @type {Array<{ dir: string, depth: number, rel: string }>} */
  const stack = [{ dir: absSource, depth: 0, rel: '' }];
  let visited = 0;

  while (stack.length > 0) {
    const { dir, depth, rel: dirRel } = stack.pop();
    if (depth > MAX_DIR_DEPTH) continue;

    let names;
    try {
      names = env.fsOps.readdirSync(dir);
    } catch (err) {
      if (dir === absSource) {
        // The root itself cannot be listed: an error, never an empty (and then recorded) source.
        return {
          ok: false,
          code: err?.code === 'ENOENT' ? 'ENOENT' : 'EACCES',
          error: `Dotfiles source directory cannot be read: ${absSource}`,
          sourceDir: absSource,
          entries: [],
          excluded: [],
        };
      }
      addExcluded(dir, dirRel, 'read-error');
      continue;
    }
    names.sort((a, b) => a.localeCompare(b));

    for (const name of names) {
      const full = path.join(dir, name);
      if (visited >= MAX_DIR_ENTRIES) {
        addExcluded(full, dirRel, 'walk-limit');
        break;
      }
      visited += 1;

      // Validate the raw component BEFORE it becomes part of a POSIX relative path (no `\`, `..`, NUL).
      if (!isPortablePathComponent(name) || !isPathInsideDir(full, absSource, env.platform)) {
        addExcluded(full, dirRel, 'nonportable-path');
        continue;
      }
      const rel = dirRel ? `${dirRel}/${name}` : name;
      const lower = name.toLowerCase();

      if (lower === '.git' || lower === 'node_modules') continue;
      // Repository metadata is skipped at the repository root only; `hooks/claude/README.md` is a dotfile.
      const relLower = rel.toLowerCase();
      if (rel === 'hm-dotfiles.json' || relLower === 'readme.md' || relLower === '.gitignore' || relLower === 'license') {
        continue;
      }

      const lst = lstatSafe(full, env.fsOps);
      if (!lst) {
        addExcluded(full, rel, 'read-error');
        continue;
      }

      if (lst.isSymbolicLink()) {
        const realChild = realpathSafe(full, env.fsOps);
        if (!realChild || !isPathInsideDir(realChild, realSource, env.platform)) {
          addExcluded(full, rel, 'symlink-escape');
          continue;
        }
        addExcluded(full, rel, 'symlink-in-source');
        continue;
      }

      if (lst.isDirectory()) {
        if (AUTH_DIR_SEGMENTS.has(lower)) {
          addExcluded(full, rel, 'protected-auth');
          continue;
        }
        if (STATE_OR_HISTORY_DIR_SEGMENTS.has(lower)) {
          addExcluded(full, rel, 'sqlite-or-history');
          continue;
        }
        if (EXCLUDED_DIR_SEGMENTS.has(lower)) {
          addExcluded(full, rel, 'excluded-dir');
          continue;
        }

        // Check if this directory itself is an allowlisted directory unit (e.g. skills/agents/<name>)
        const dirMatch = resolveAllowlistedSourceRelPath(rel, env);
        if (dirMatch && dirMatch.kind === 'dir') {
          if (!isWithinHostRoots(dirMatch.hostPath, env)) {
            addExcluded(full, rel, 'outside-root');
            continue;
          }
          const inspected = inspectAndHashDirectory(full, {
            fsOps: env.fsOps,
            platform: env.platform,
            checkSecrets: true,
            requireComplete: true,
          });
          if (inspected.ok === false) {
            addExcluded(inspected.offendingPath || full, rel, inspected.reason);
            continue;
          }
          if (inspected.fileCount === 0) {
            addExcluded(full, rel, 'empty-dir');
            continue;
          }
          if (!seenRepoKeys.has(dirMatch.repoKey)) {
            seenRepoKeys.add(dirMatch.repoKey);
            entries.push({
              repoKey: dirMatch.repoKey,
              sourceRel: rel,
              sourcePath: full,
              targetPath: dirMatch.hostPath,
              category: dirMatch.category,
              kind: 'dir',
              redactTemplate: dirMatch.redactTemplate,
              wslRel: dirMatch.wslRel,
              sha256: inspected.sha256,
              fileCount: inspected.fileCount,
            });
          }
          continue;
        }

        if (depth < MAX_DIR_DEPTH) {
          stack.push({ dir: full, depth: depth + 1, rel });
        } else {
          addExcluded(full, rel, 'max-depth');
        }
        continue;
      }

      if (lst.isFile()) {
        // Classify the path below the source root, never the ancestors of the source directory.
        const pathExcl = classifyDotfilePathExclusion('/' + rel);
        if (pathExcl) {
          addExcluded(full, rel, pathExcl);
          continue;
        }
        const match = resolveAllowlistedSourceRelPath(rel, env);
        if (!match || match.kind !== 'file') {
          addExcluded(full, rel, 'not-allowlisted');
          continue;
        }
        if (!isWithinHostRoots(match.hostPath, env)) {
          addExcluded(full, rel, 'outside-root');
          continue;
        }
        const read = readSafeTextFile(full, { fsOps: env.fsOps, allowSymlink: false });
        if (read.ok === false) {
          addExcluded(full, rel, read.reason);
          continue;
        }
        if (detectPlaintextSecrets(read.text, rel)) {
          addExcluded(full, rel, 'secret-content');
          continue;
        }
        if (!seenRepoKeys.has(match.repoKey)) {
          seenRepoKeys.add(match.repoKey);
          entries.push({
            repoKey: match.repoKey,
            sourceRel: rel,
            sourcePath: full,
            targetPath: match.hostPath,
            category: match.category,
            kind: 'file',
            redactTemplate: match.redactTemplate,
            wslRel: match.wslRel,
            sha256: read.sha256,
            fileCount: 1,
          });
        }
      }
    }
  }

  entries.sort((a, b) => a.repoKey.localeCompare(b.repoKey));
  excluded.sort((a, b) => a.relPath.localeCompare(b.relPath));

  return {
    ok: true,
    sourceDir: absSource,
    entries,
    excluded,
  };
}

/**
 * Inspect whether a host target is currently linked to `sourcePath` via symlink, junction,
 * or hash-tracked managed copy, and classify drift/conflicts.
 *
 * @param {{
 *   repoKey: string,
 *   sourcePath: string,
 *   targetPath: string,
 *   kind: DotfileEntryKind,
 *   sha256: string,
 * }} entry
 * @param {any} trackedStateEntry
 * @param {DotfileEnv} env
 * @returns {{
 *   status: 'linked' | 'drifted' | 'missing-target' | 'conflict' | 'broken-link',
 *   method: DotfileLinkMethod | null,
 *   driftKind: 'source-ahead' | 'target-modified' | 'both-modified' | null,
 *   targetHash: string | null,
 * }}
 */
function inspectTargetLinkState(entry, trackedStateEntry, env) {
  const lst = lstatSafe(entry.targetPath, env.fsOps);
  if (!lst) {
    return { status: 'missing-target', method: null, driftKind: null, targetHash: null };
  }

  const realSource = realpathSafe(entry.sourcePath, env.fsOps) || path.resolve(entry.sourcePath);

  if (lst.isSymbolicLink()) {
    const realTarget = realpathSafe(entry.targetPath, env.fsOps);
    if (!realTarget) {
      return { status: 'broken-link', method: trackedStateEntry?.method || 'symlink', driftKind: null, targetHash: null };
    }
    if (exactPathKey(realTarget, env) === exactPathKey(realSource, env)) {
      const method =
        trackedStateEntry?.method === 'junction'
          ? 'junction'
          : 'symlink';
      return { status: 'linked', method, driftKind: null, targetHash: entry.sha256 };
    }
    return { status: 'conflict', method: null, driftKind: null, targetHash: null };
  }

  // Non-symlink regular file or directory
  let currentTargetHash = null;
  if (entry.kind === 'file' && lst.isFile()) {
    const read = readSafeTextFile(entry.targetPath, { fsOps: env.fsOps, allowSymlink: false });
    if (read.ok) currentTargetHash = read.sha256;
  } else if (entry.kind === 'dir' && lst.isDirectory()) {
    const inspected = inspectAndHashDirectory(entry.targetPath, {
      fsOps: env.fsOps,
      platform: env.platform,
      checkSecrets: false,
      requireComplete: true,
    });
    if (inspected.ok) currentTargetHash = inspected.sha256;
  }

  if (trackedStateEntry && trackedStateEntry.method === 'copy') {
    if (currentTargetHash && currentTargetHash === entry.sha256) {
      return { status: 'linked', method: 'copy', driftKind: null, targetHash: currentTargetHash };
    }
    const sourceChanged = trackedStateEntry.sourceHash && trackedStateEntry.sourceHash !== entry.sha256;
    const targetChanged = trackedStateEntry.targetHash && currentTargetHash !== trackedStateEntry.targetHash;
    const driftKind =
      sourceChanged && targetChanged
        ? 'both-modified'
        : targetChanged
          ? 'target-modified'
          : 'source-ahead';
    return { status: 'drifted', method: 'copy', driftKind, targetHash: currentTargetHash };
  }

  return { status: 'conflict', method: null, driftKind: null, targetHash: currentTargetHash };
}

/**
 * Copy a validated file tree (directory) into `targetDir` atomically-per-file without following symlinks.
 *
 * @param {string} srcDir
 * @param {string} dstDir
 * @param {DotfileEnv} env
 * @returns {{ ok: boolean, fileCount: number, error?: string, conflict?: boolean }}
 * @feature config-writes
 * @boundary Creates directories and atomically writes each file of a validated tree into the target without following symlinks.
 */
function copyDirectorySafe(srcDir, dstDir, env) {
  const stageIndex = new Map();
  const walked = walkSafeDirectory(srcDir, { fsOps: env.fsOps, platform: env.platform });
  if (walked.excluded.length > 0) {
    const first = walked.excluded[0];
    return {
      ok: false,
      fileCount: 0,
      error: `Refused directory copy with an incomplete inventory: ${first.path} (${first.reason})`,
    };
  }
  try {
    env.fsOps.mkdirSync(dstDir, { recursive: true });
    for (const f of walked.files) {
      const read = readSafeTextFile(f.absPath, { fsOps: env.fsOps, allowSymlink: false });
      if (read.ok === false) {
        return { ok: false, fileCount: 0, error: `Refused unsafe file in directory copy: ${f.relPath} (${read.reason})` };
      }
      const destFile = path.join(dstDir, ...f.relPath.split('/'));
      if (!isPhysicallyInsideDir(destFile, dstDir, env)) {
        return { ok: false, fileCount: 0, error: `Refused directory copy outside its target: ${f.relPath}` };
      }
      writeFileAtomic(destFile, read.buffer, {
        mode: portableCopyMode(read.mode, env),
        tmpPrefix: '.dotfiles-copy',
        stageIndex,
        expectedHash: null,
        fsOps: env.fsOps,
        platform: env.platform,
      });
    }
    return { ok: true, fileCount: walked.files.length };
  } catch (err) {
    return { ok: false, fileCount: 0, error: err?.message || String(err), conflict: err?.code === 'ECONFLICT' };
  }
}

/**
 * Remove an existing file, symlink, junction, or directory at `targetPath` safely before re-linking.
 *
 * @param {string} targetPath
 * @param {DotfileEnv} env
 * @feature config-writes
 * @boundary Deletes an existing file, symlink, junction, or directory at a link target before re-linking.
 */
function removeExistingTarget(targetPath, env) {
  let lst;
  try {
    lst = env.fsOps.lstatSync(targetPath);
  } catch (err) {
    // #557: only a missing path means "nothing to remove"; EIO/EACCES must reach the caller.
    rethrowUnlessMissing(err);
    return;
  }
  if (lst.isSymbolicLink() || lst.isFile()) {
    env.fsOps.unlinkSync(targetPath);
  } else if (lst.isDirectory()) {
    env.fsOps.rmSync(targetPath, { recursive: true, force: true });
  } else {
    env.fsOps.unlinkSync(targetPath);
  }
}

/**
 * Exact identity key of a filesystem path. Unlike `normalizeFsPath` it keeps the name as it is on
 * disk: POSIX allows trailing spaces and quotes in a filename, so `note.md` and `note.md ` are two
 * files. Windows keys are lower-cased (case-insensitive filesystem).
 *
 * @param {string} p
 * @param {DotfileEnv} env
 * @returns {string}
 */
function exactPathKey(p, env) {
  const resolved = path.resolve(String(p));
  return env.isWin ? resolved.toLowerCase() : resolved;
}

/**
 * Why a link target must not be created or replaced, or `null` when it is allowed. Checks the
 * lexical target, the PHYSICALLY resolved parent directory and the physical final path against the
 * protected-path exclusions (auth dirs, credential files, state/history), each relative to the host
 * root that contains it. A parent symlink such as `~/.codex -> ~/.ssh` is therefore refused.
 *
 * @param {string} targetPath
 * @param {DotfileEnv} env
 * @returns {string | null}
 */
function classifyTargetProtection(targetPath, env) {
  const roots = [env.homeDir, env.configDir, env.xdgConfigHome, env.appData, env.localAppData].filter(Boolean);
  const physRoots = [];
  for (const root of roots) {
    const phys = resolvePhysicalPath(root, env.fsOps);
    if (phys) physRoots.push(phys);
  }
  const physLeaf = resolvePhysicalLeafPath(targetPath, env.fsOps);
  if (!physLeaf) return 'unresolvable-path';
  /** @param {string} candidate @param {string[]} rootList */
  const check = (candidate, rootList) => {
    const root = [...rootList]
      .sort((a, b) => b.length - a.length)
      .find((r) => isPathInsideDir(candidate, r, env.platform));
    if (!root) return 'outside-root';
    const tail = path.relative(root, candidate);
    return tail ? classifyDotfilePathExclusion(path.join(path.sep, tail)) : null;
  };
  return (
    check(path.resolve(targetPath), roots) || check(path.dirname(physLeaf), physRoots) || check(physLeaf, physRoots)
  );
}

/**
 * Identity fingerprint of a link/unlink target, taken before the pre-mutation backup and compared
 * again right before the target is replaced or removed. Covers type, device/inode, symlink text,
 * and file size/mtime/content for the target and everything below a directory target.
 *
 * @param {string} targetPath
 * @param {DotfileEnv} env
 * @returns {string | null} `'missing'`, a digest, or `null` when the target cannot be inspected (callers fail closed).
 */
function fingerprintTarget(targetPath, env) {
  const hash = crypto.createHash('sha256');
  const stack = [{ abs: targetPath, rel: '' }];
  let visited = 0;
  const consts = env.fsOps.constants || fs.constants;
  const openFlags = consts.O_RDONLY | (consts.O_NOFOLLOW || 0) | (consts.O_NONBLOCK || 0);
  while (stack.length > 0) {
    const cur = stack.pop();
    visited += 1;
    if (visited > MAX_BACKUP_COVERAGE_ENTRIES) return null;
    let fd = null;
    try {
      // The entry is opened before it is inspected and file bytes are read through that descriptor,
      // so the bytes that are hashed belong to the inode that is recorded. A failed open (symlink,
      // directory on Windows, special file) only matters for a regular file.
      try {
        fd = env.fsOps.openSync(cur.abs, openFlags);
      } catch {
        // Fail closed below: a regular file without a descriptor returns `null` (uninspectable),
        // and a missing entry is reported by the lstat that follows.
      }
      const lst = env.fsOps.lstatSync(cur.abs);
      const type = lst.isSymbolicLink() ? 'l' : lst.isDirectory() ? 'd' : lst.isFile() ? 'f' : 'o';
      hash.update(`${cur.rel}\0${type}\0${lst.dev}\0${lst.ino}\0`);
      if (type === 'l') {
        hash.update(String(env.fsOps.readlinkSync(cur.abs)));
      } else if (type === 'f') {
        hash.update(`${lst.size}\0${lst.mtimeMs}\0`);
        if (lst.size <= MAX_DOTFILE_BYTES) {
          if (fd === null) return null;
          const fst = env.fsOps.fstatSync(fd);
          if (fst.dev !== lst.dev || fst.ino !== lst.ino) return null;
          hash.update(env.fsOps.readFileSync(fd));
        }
      } else if (type === 'd') {
        const names = env.fsOps.readdirSync(cur.abs).sort();
        for (const name of names.reverse()) {
          stack.push({ abs: path.join(cur.abs, name), rel: cur.rel ? `${cur.rel}/${name}` : name });
        }
      }
      hash.update('\n');
    } catch (err) {
      if (err?.code === 'ENOENT' && cur.rel === '') return 'missing';
      return null;
    } finally {
      if (fd !== null) {
        try {
          env.fsOps.closeSync(fd);
        } catch {
          // best-effort close; the fingerprint bytes were already hashed
        }
      }
    }
  }
  return hash.digest('hex');
}

/**
 * Create `filePath` exclusively (`wx`): fails with `EEXIST` instead of replacing a file that
 * appeared after planning. A partially written file this call created is removed again.
 *
 * @param {string} filePath
 * @param {Buffer} buffer
 * @param {number} mode
 * @param {typeof fs} fsOps
 * @feature config-writes
 * @boundary Creates a file with the wx flag so it never replaces an existing file, removing it again on a failed write.
 */
function writeFileExclusive(filePath, buffer, mode, fsOps) {
  const fd = fsOps.openSync(filePath, 'wx', mode);
  let createdFileIdVal = null;
  try {
    fsOps.writeFileSync(fd, buffer);
    const st = typeof fsOps.fstatSync === 'function' ? fsOps.fstatSync(fd) : fs.fstatSync(fd);
    createdFileIdVal = [st.dev, st.ino, st.birthtimeMs].join('/');
  } catch (err) {
    try { fsOps.closeSync(fd); } catch { /* best-effort close; write error is rethrown */ }
    try { fsOps.unlinkSync(filePath); } catch { /* best-effort removal of partial file */ }
    throw err;
  }
  fsOps.closeSync(fd);
  return createdFileIdVal;
}

/**
 * Run the link ladder for one entry, creating `destPath` exclusively (`symlinkSync`, `wx` file,
 * non-recursive `mkdir`), so anything that already exists at `destPath` is never overwritten:
 *   1. Native symlink (`symlinkSync`)
 *   2. Windows NTFS directory junction (`symlinkSync(..., 'junction')`) for directories on EPERM/EACCES
 *   3. Hash-tracked managed copy (exclusive file write / safe dir copy) when symlinks are restricted
 *
 * @param {string} destPath
 * @param {{ sourcePath: string, kind: DotfileEntryKind, sha256?: string }} entry `sha256` is the hash recorded
 *   at discovery; a managed copy whose bytes no longer match it is refused.
 * @param {DotfileEnv} env
 * @param {{ preferCopy?: boolean }} opts
 * @returns {{ ok: boolean, method: DotfileLinkMethod | null, fallbackReason?: string | null, error?: string, conflict?: boolean, createdFileId?: string | null, createdLinkIdentity?: { dev: string, ino: string, symlinkTarget: string } | null }}
 * @feature config-writes
 * @boundary Creates a symlink, junction, or exclusive copy at a dotfile target path.
 */
function createLinkAt(destPath, entry, env, opts) {
  let fallbackReason = null;

  if (!opts.preferCopy) {
    // Tier 1: Native symlink (staged and identity-captured before publish so undo receipts bind strictly to hm's link)
    try {
      const { createdLinkIdentity } = createVerifiedSymlinkExclusive(entry.sourcePath, destPath, entry.kind === 'dir' ? 'dir' : 'file', env);
      return { ok: true, method: 'symlink', fallbackReason: null, createdLinkIdentity };
    } catch (symErr) {
      if (!SYMLINK_FALLBACK_CODES.has(symErr?.code || '')) {
        return { ok: false, method: null, error: symErr?.message || String(symErr) };
      }
      fallbackReason = symErr?.code || 'EPERM';
    }

    // Tier 2: Windows NTFS directory junction (requires zero UAC / no Developer Mode)
    if (env.isWin && entry.kind === 'dir') {
      try {
        const { createdLinkIdentity } = createVerifiedSymlinkExclusive(entry.sourcePath, destPath, 'junction', env);
        return { ok: true, method: 'junction', fallbackReason, createdLinkIdentity };
      } catch (juncErr) {
        if (!SYMLINK_FALLBACK_CODES.has(juncErr?.code || '')) {
          return { ok: false, method: null, error: juncErr?.message || String(juncErr) };
        }
        fallbackReason = juncErr?.code || fallbackReason;
      }
    }
  } else {
    fallbackReason = 'prefer-copy';
  }

  // Tier 3: Hash-tracked managed copy
  if (entry.kind === 'file') {
    const read = readSafeTextFile(entry.sourcePath, { fsOps: env.fsOps, allowSymlink: false });
    if (read.ok === false) {
      return { ok: false, method: null, error: `Failed to read source file: ${read.reason}` };
    }
    // The bytes that are copied must be the bytes that passed inspection (secret scan, hash in state).
    if (entry.sha256 && read.sha256 !== entry.sha256) return { ok: false, method: null, error: SOURCE_CHANGED_ERROR };
    try {
      const createdFileId = writeFileExclusive(destPath, read.buffer, portableCopyMode(read.mode, env), env.fsOps);
      return { ok: true, method: 'copy', fallbackReason, createdFileId };
    } catch (copyErr) {
      return { ok: false, method: null, error: copyErr?.message || String(copyErr) };
    }
  }

  try {
    env.fsOps.mkdirSync(destPath);
  } catch (mkErr) {
    return { ok: false, method: null, error: mkErr?.message || String(mkErr) };
  }
  const dirCopy = copyDirectorySafe(entry.sourcePath, destPath, env);
  if (!dirCopy.ok) {
    if (dirCopy.conflict) {
      return { ok: false, method: null, conflict: true, error: `${dirCopy.error}. Partial directory preserved at ${destPath}.` };
    }
    // This call created `destPath` (exclusive `mkdir`): never leave a partial, untracked copy behind.
    return { ok: false, method: null, error: `${dirCopy.error || 'Directory copy failed'}${removeCreatedCopy(destPath, env)}` };
  }
  if (entry.sha256) {
    const copied = inspectAndHashDirectory(destPath, { fsOps: env.fsOps, platform: env.platform, checkSecrets: false, requireComplete: true });
    if (copied.ok === false || copied.sha256 !== entry.sha256) {
      return { ok: false, method: null, error: `${SOURCE_CHANGED_ERROR}${removeCreatedCopy(destPath, env)}` };
    }
  }
  return { ok: true, method: 'copy', fallbackReason };
}

/**
 * Remove a directory copy this call created. `rmSync` with `force` already accepts a missing path,
 * so any error is real and is returned as a suffix for the caller's error message (#557).
 *
 * @param {string} destPath
 * @param {DotfileEnv} env
 * @returns {string} `''` on success, otherwise `'; partial copy left at <path> (<code>)'`.
 * @feature config-writes
 * @boundary Removes a partial directory copy that this link attempt created.
 */
function removeCreatedCopy(destPath, env) {
  try {
    env.fsOps.rmSync(destPath, { recursive: true, force: true });
    return '';
  } catch (err) {
    if (isMissingPathError(err)) return '';
    return `; partial copy left at ${destPath} (${err?.code || err?.message || String(err)})`;
  }
}

/**
 * Move a set-aside original back to `targetPath` without overwriting anything that appeared there.
 *
 * @param {string} asidePath
 * @param {string} targetPath
 * @param {DotfileEnv} env
 * @returns {boolean} `false` when `targetPath` is occupied or the move failed (the original stays at `asidePath`).
 * @feature config-writes
 * @boundary Moves a set-aside original back to its target path without overwriting a newer file.
 */
function restoreAside(asidePath, targetPath, env) {
  const fsOps = env.fsOps;
  try {
    const lst = fsOps.lstatSync(asidePath);
    // Every branch creates `targetPath` with an exclusive operation, so a file saved there
    // meanwhile is never overwritten; the original then stays at `asidePath`.
    if (lst.isFile()) {
      try {
        fsOps.linkSync(asidePath, targetPath); // EEXIST when something is there
      } catch (err) {
        if (err?.code === 'EEXIST') return false;
        // Filesystems without hard links: exclusive copy.
        fsOps.copyFileSync(asidePath, targetPath, fsOps.constants.COPYFILE_EXCL);
      }
      fsOps.unlinkSync(asidePath);
      return true;
    }
    if (lst.isSymbolicLink()) {
      const linkText = fsOps.readlinkSync(asidePath);
      if (env.isWin) {
        let isDir = false;
        try {
          isDir = fsOps.statSync(asidePath).isDirectory();
        } catch (err) {
          // A dangling link (ENOENT) is restored as a file link. Any other error aborts the restore,
          // and the original stays at `asidePath` (caught below).
          rethrowUnlessMissing(err);
        }
        fsOps.symlinkSync(linkText, targetPath, isDir ? 'junction' : 'file');
      } else {
        fsOps.symlinkSync(linkText, targetPath); // EEXIST when something is there
      }
      removeExistingTarget(asidePath, env);
      return true;
    }
    if (lst.isDirectory()) {
      // POSIX `rename` replaces only an EMPTY directory; this call creates that directory exclusively.
      // Windows `rename` of a directory already fails when the destination exists.
      if (!env.isWin) fsOps.mkdirSync(targetPath);
      try {
        fsOps.renameSync(asidePath, targetPath);
      } catch {
        if (!env.isWin) {
          try {
            fsOps.rmdirSync(targetPath);
          } catch {
            // Best-effort removal of the empty directory this call created; the original stays at
            // `asidePath` and the caller reports that path.
          }
        }
        return false;
      }
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Install a staged replacement at `targetPath` only while nothing is there, so a file saved by
 * another program after the original was moved aside is never overwritten. Links are created in
 * place (`symlinkSync` is exclusive), a file copy is hard-linked (exclusive), and a directory copy
 * is renamed over an empty directory this call created exclusively.
 *
 * @param {string} stagePath
 * @param {{ sourcePath: string, targetPath: string, kind: DotfileEntryKind }} entry
 * @param {DotfileLinkMethod} method
 * @param {DotfileEnv} env
 * @feature config-writes
 * @boundary Moves a staged replacement into a target path only while that path is empty.
 */
function publishStagedExclusive(stagePath, entry, method, env) {
  const fsOps = env.fsOps;
  if (method !== 'copy') {
    if (env.isWin) {
      fsOps.symlinkSync(entry.sourcePath, entry.targetPath, method === 'junction' ? 'junction' : entry.kind === 'dir' ? 'dir' : 'file');
    } else {
      fsOps.symlinkSync(entry.sourcePath, entry.targetPath);
    }
    removeExistingTarget(stagePath, env);
    return;
  }
  if (entry.kind === 'file') {
    try {
      fsOps.linkSync(stagePath, entry.targetPath);
    } catch (err) {
      // Filesystems without hard links: exclusive copy of the staged bytes.
      if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EMLINK', 'EXDEV'].includes(err?.code || '')) throw err;
      writeFileExclusive(entry.targetPath, fsOps.readFileSync(stagePath), fsOps.statSync(stagePath).mode & 0o777, fsOps);
    }
    fsOps.unlinkSync(stagePath);
    return;
  }
  // Windows `rename` of a directory already fails when the destination exists.
  if (!env.isWin) fsOps.mkdirSync(entry.targetPath);
  try {
    fsOps.renameSync(stagePath, entry.targetPath);
  } catch (err) {
    if (!env.isWin) {
      try {
        fsOps.rmdirSync(entry.targetPath);
      } catch {
        // Best-effort removal of the empty directory this call created; the rename error is rethrown.
      }
    }
    throw err;
  }
}

/**
 * Link one allowlisted entry to its host target through the ladder of `createLinkAt`.
 *
 * A missing target is created in place, exclusively, so a file that appears at a planned-missing
 * target is never deleted or overwritten. An existing target is replaced without a window in which
 * the original is gone and the replacement is not complete:
 *   1. stage the full replacement (link, file or directory copy) at a sibling temp path;
 *   2. move the original to a sibling backup path;
 *   3. install the staged replacement only while the target is still absent (never over a file that
 *      another program saved meanwhile), and move the original back when that fails;
 *   4. remove the sibling backup only after the swap succeeded.
 *
 * @param {{
 *   sourcePath: string,
 *   targetPath: string,
 *   kind: DotfileEntryKind,
 *   sha256: string,
 * }} entry
 * @param {DotfileEnv} env
 * @param {{ preferCopy?: boolean, expected?: string | null }} [opts] `expected` is the
 *   `fingerprintTarget` value recorded before the backup; a target that no longer matches it is refused.
 * @returns {{ ok: boolean, method: DotfileLinkMethod | null, fallbackReason?: string | null, error?: string, warning?: string, createdFileId?: string | null, createdLinkIdentity?: { dev: string, ino: string, symlinkTarget: string } | null }}
 * @feature config-writes
 * @boundary Creates parent directories and replaces an allowlisted host target with a link or copy, setting the original aside first.
 */
function applyCrossPlatformLink(entry, env, opts = {}) {
  // Checked BEFORE any mkdir/replace/remove: physical containment in the host roots, no protected
  // physical parent or destination, and no equal/nested physical source and target (replacing the
  // target would destroy the source).
  if (!isWithinHostRoots(entry.targetPath, env)) {
    return { ok: false, method: null, error: 'Refused target whose physical location is outside the allowed host roots.' };
  }
  const protection = classifyTargetProtection(entry.targetPath, env);
  if (protection) {
    return {
      ok: false,
      method: null,
      error: `Refused target whose physical parent directory or destination is a protected path (${protection}).`,
    };
  }
  if (physicalPathsOverlap(entry.sourcePath, entry.targetPath, env)) {
    return { ok: false, method: null, error: 'Refused link whose source and target are the same or nested physical paths.' };
  }
  const parentDir = path.dirname(entry.targetPath);
  try {
    env.fsOps.mkdirSync(parentDir, { recursive: true });
  } catch (err) {
    return { ok: false, method: null, error: err?.message || String(err) };
  }

  const changedError = {
    ok: false,
    method: null,
    error: 'Refused to replace a target that changed after the pre-mutation backup was collected; run the command again.',
  };
  const current = fingerprintTarget(entry.targetPath, env);
  if (opts.expected !== undefined && (current === null || current !== opts.expected)) return changedError;
  if (current === 'missing') return createLinkAt(entry.targetPath, entry, env, opts);
  if (current === null) {
    return { ok: false, method: null, error: 'Refused to replace a target that cannot be inspected.' };
  }

  const suffix = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const base = path.basename(entry.targetPath).slice(0, 100);
  const stagePath = path.join(parentDir, `.${base}.hm-stage-${suffix}`);
  const origPath = path.join(parentDir, `.${base}.hm-orig-${suffix}`);
  const discardStage = () => {
    try {
      removeExistingTarget(stagePath, env);
    } catch {
      // Best-effort removal of this call's own hidden stage entry on a path that already failed.
    }
  };

  const staged = createLinkAt(stagePath, entry, env, opts);
  if (!staged.ok) {
    if (!staged.conflict) discardStage();
    return staged;
  }
  // Staging a directory takes time: the original must still be the one that was backed up.
  if (fingerprintTarget(entry.targetPath, env) !== current) {
    discardStage();
    return changedError;
  }
  try {
    env.fsOps.renameSync(entry.targetPath, origPath);
  } catch (err) {
    discardStage();
    return { ok: false, method: null, error: `Failed to replace existing target: ${err?.message || String(err)}` };
  }
  // The displaced original is the object that is about to be discarded: it must still be the one
  // that was backed up. A save that landed after the last check and before the rename is in
  // `origPath` now; put it back instead of publishing the replacement over it.
  if (fingerprintTarget(origPath, env) !== current) {
    const restored = restoreAside(origPath, entry.targetPath, env);
    discardStage();
    return restored
      ? changedError
      : { ...changedError, error: `${changedError.error} The changed target is preserved at ${origPath}.` };
  }
  try {
    publishStagedExclusive(stagePath, entry, /** @type {DotfileLinkMethod} */ (staged.method), env);
  } catch (err) {
    // An occupied target (a concurrent save) is left as it is; both files are preserved.
    const restored = restoreAside(origPath, entry.targetPath, env);
    discardStage();
    return {
      ok: false,
      method: null,
      error: `Failed to replace existing target: ${err?.message || String(err)}. ${
        restored ? 'The original target was restored.' : `The original target is preserved at ${origPath}.`
      }`,
    };
  }
  try {
    removeExistingTarget(origPath, env);
  } catch (err) {
    // The link is in place; an original that cannot be removed is reported, never hidden (#557).
    if (!isMissingPathError(err)) {
      return {
        ...staged,
        warning: `The replaced original could not be removed and is kept at ${origPath} (${err?.code || err?.message || String(err)}).`,
      };
    }
  }
  return staged;
}

/**
 * Collect existing host file/symlink target paths that will be mutated so `createPreMutationBackup`
 * can capture a mandatory recovery snapshot before any mutation occurs.
 *
 * @param {Array<{ targetPath: string, kind: DotfileEntryKind }>} entriesToMutate
 * @param {DotfileEnv} env
 * @returns {string[]}
 */
function collectExistingBackupTargets(entriesToMutate, env) {
  const targets = [];
  const seen = new Set();
  for (const item of entriesToMutate) {
    const lst = lstatSafe(item.targetPath, env.fsOps);
    if (!lst) continue;
    // Exact key: `normalizeFsPath` trims, which merges `note.md` and `note.md ` on POSIX.
    const key = exactPathKey(item.targetPath, env);
    if (!seen.has(key)) {
      seen.add(key);
      targets.push(item.targetPath);
    }
  }
  return targets;
}

/**
 * Run mandatory pre-mutation backup via `src/backup.js` when existing targets are about to be mutated
 * or when `dotfiles-link` will create new targets needing creation receipts (#645).
 *
 * @param {string} actionName
 * @param {string[]} existingTargets
 * @param {DotfileEnv} env
 * @param {{
 *   sourceDir?: string | null,
 *   previousSourceDirs?: string[],
 *   backupFn?: Function,
 *   absentTargets?: Array<{ path: string, sourcePath: string, kind: DotfileEntryKind, expectedSha256?: string }>,
 *   managedLinkTargets?: Array<{ path: string, kind: DotfileEntryKind }>,
 *   unmanagedTargets?: Array<{ path: string, kind: DotfileEntryKind }>,
 * }} [extra]
 *   `previousSourceDirs`: source roots that existing hm-managed links still point into (a switch of repository).
 * @returns {{ ok: boolean, snapshotId: string | null, skipped?: boolean, error?: string }}
 */
function runMandatoryPreMutationBackup(actionName, existingTargets, env, extra = {}) {
  const absentTargets = Array.isArray(extra.absentTargets) ? extra.absentTargets : [];
  const hasExisting = Array.isArray(existingTargets) && existingTargets.length > 0;
  if (!hasExisting && absentTargets.length === 0) return { ok: true, snapshotId: null, skipped: true };
  const backupFn = typeof extra.backupFn === 'function' ? extra.backupFn : createPreMutationBackup;
  const extraAllowedRoots = [...new Set([extra.sourceDir, ...(extra.previousSourceDirs || [])].filter(Boolean))];
  const allTargets = [...(hasExisting ? existingTargets : [])];
  const seenKeys = new Set(allTargets.map((p) => exactPathKey(p, env)));
  for (const a of absentTargets) {
    const key = exactPathKey(a.path, env);
    if (!seenKeys.has(key)) { seenKeys.add(key); allTargets.push(a.path); }
  }
  const res = backupFn(actionName, allTargets, {
    homeDir: env.homeDir, configDir: env.configDir, backupDir: env.backupDir,
    xdgConfigHome: env.xdgConfigHome, appData: env.appData, localAppData: env.localAppData, extraAllowedRoots,
    ...(absentTargets.length > 0 ? { expectedDotfilesCreations: absentTargets } : {}),
    ...(extra.managedLinkTargets?.length > 0 ? { managedLinkTargets: extra.managedLinkTargets } : {}),
    ...(extra.unmanagedTargets?.length > 0 ? { unmanagedDotfilesTargets: extra.unmanagedTargets } : {}),
  });
  if (!res || !res.ok) return { ok: false, snapshotId: null, error: res?.error || 'Pre-mutation backup failed' };
  const coverage = verifyBackupCoverage(res, hasExisting ? existingTargets : [], env);
  if (coverage.ok === false) return { ok: false, snapshotId: null, error: coverage.error };
  if (absentTargets.length > 0 && Array.isArray(res.snapshot?.entries)) {
    const receiptKeys = new Set(
      res.snapshot.entries
        .filter((e) => e?.kind === 'absent' && e.receiptKind === 'dotfiles-link' && typeof e.path === 'string')
        .map((e) => exactPathKey(e.path, env))
    );
    const missingReceipt = absentTargets.find((a) => !receiptKeys.has(exactPathKey(a.path, env)));
    if (missingReceipt) {
      return { ok: false, snapshotId: null, error: `Pre-mutation backup omitted pending creation receipt for "${missingReceipt.path}"` };
    }
  }
  return { ok: true, snapshotId: res.snapshot?.id || res.snapshotId || null };
}

/**
 * List every path the snapshot must contain before the targets may be mutated: each file/symlink
 * target itself and every file/symlink below a directory target (unfiltered, complete walk).
 *
 * @param {string[]} existingTargets
 * @param {DotfileEnv} env
 * @returns {{ ok: true, paths: string[] } | { ok: false, error: string }}
 */
function listRequiredBackupPaths(existingTargets, env) {
  const paths = [];
  const stack = [...existingTargets];
  let visited = 0;
  while (stack.length > 0) {
    const cur = stack.pop();
    visited += 1;
    if (visited > MAX_BACKUP_COVERAGE_ENTRIES) {
      return { ok: false, error: `too many entries to verify backup coverage (> ${MAX_BACKUP_COVERAGE_ENTRIES})` };
    }
    const lst = lstatSafe(cur, env.fsOps);
    if (!lst) continue;
    if (lst.isDirectory() && !lst.isSymbolicLink()) {
      let names;
      try {
        names = env.fsOps.readdirSync(cur);
      } catch (err) {
        return { ok: false, error: `cannot read ${cur}: ${err?.code || err?.message || 'read-error'}` };
      }
      for (const name of names) stack.push(path.join(cur, name));
    } else {
      paths.push(cur);
    }
  }
  return { ok: true, paths };
}

/**
 * Verify the snapshot covers EVERY file that is about to be replaced or removed (including the
 * children of replaced directories). Any target or child that is missing from the manifest, or
 * listed in `snapshot.skipped`, fails the backup so the caller aborts before mutation.
 *
 * @param {any} backupResult
 * @param {string[]} existingTargets
 * @param {DotfileEnv} env
 * @returns {{ ok: true } | { ok: false, error: string }}
 */
function verifyBackupCoverage(backupResult, existingTargets, env) {
  const snapshot = backupResult?.snapshot;
  if (!snapshot || !Array.isArray(snapshot.entries)) {
    return { ok: false, error: 'Pre-mutation backup returned no snapshot manifest to verify coverage.' };
  }
  const required = listRequiredBackupPaths(existingTargets, env);
  if (required.ok === false) {
    return { ok: false, error: `Pre-mutation backup coverage could not be verified: ${required.error}` };
  }
  const skippedLists = [snapshot.skipped, backupResult.skipped].filter(Array.isArray).flat();
  const skippedHit = skippedLists.find(
    (sk) =>
      sk &&
      typeof sk.path === 'string' &&
      existingTargets.some((t) => isPathInsideDir(path.resolve(sk.path), path.resolve(t), env.platform))
  );
  if (skippedHit) {
    return {
      ok: false,
      error: `Pre-mutation backup skipped a file that would be replaced: ${skippedHit.path} (${skippedHit.reason || 'skipped'})`,
    };
  }
  const captured = new Set(
    snapshot.entries.filter((e) => e && typeof e.path === 'string').map((e) => exactPathKey(e.path, env))
  );
  const missing = required.paths.filter((p) => !captured.has(exactPathKey(p, env)));
  if (missing.length > 0) {
    return {
      ok: false,
      error: `Pre-mutation backup did not capture ${missing.length} file(s) that would be replaced, e.g. ${missing[0]}`,
    };
  }
  return { ok: true };
}

/**
 * Inspect portable dotfiles link/drift status against `sourceDir`, plus optional Windows <-> WSL parity.
 *
 * @param {{
 *   sourceDir?: string | null,
 *   wsl?: boolean,
 *   scan?: boolean,
 *   wslAdapter?: any,
 *   signal?: AbortSignal | null,
 * } & Record<string, any>} [opts]
 */
export async function getDotfilesStatus(opts = {}) {
  const env = resolveDotfilesEnv(opts);
  const state = loadDotfilesState(opts);
  if (state.error) {
    // An unusable state file must not read as "nothing is managed".
    return {
      ok: false,
      code: 'ESTATE',
      error: state.error,
      sourceDir: null,
      items: [],
      excluded: [],
      summary: { total: 0, linked: 0, drifted: 0, missingTarget: 0, conflict: 0, brokenLink: 0, excluded: 0 },
      wsl: null,
    };
  }
  const effectiveSource =
    typeof opts.sourceDir === 'string' && opts.sourceDir.trim()
      ? path.resolve(opts.sourceDir.trim())
      : state.sourceDir
        ? path.resolve(state.sourceDir)
        : null;

  let sourceInfo = null;
  /** @type {Array<Record<string, any>>} */
  const items = [];
  /** @type {Array<Record<string, any>>} */
  const excluded = [];

  if (effectiveSource) {
    sourceInfo = discoverSourceDotfiles(effectiveSource, opts);
    if (!sourceInfo.ok) {
      return {
        ok: false,
        code: sourceInfo.code || 'ENOENT',
        error: sourceInfo.error || 'Unable to inspect dotfiles source directory.',
        sourceDir: effectiveSource,
        items: [],
        excluded: [],
        summary: { total: 0, linked: 0, drifted: 0, missingTarget: 0, conflict: 0, brokenLink: 0, excluded: 0 },
        wsl: null,
      };
    }

    for (const ex of sourceInfo.excluded) {
      excluded.push(ex);
    }

    for (const entry of sourceInfo.entries) {
      const tracked = state.entries[entry.repoKey] || null;
      const inspected = inspectTargetLinkState(entry, tracked, env);
      items.push({
        repoKey: entry.repoKey,
        sourceRel: entry.sourceRel,
        sourcePath: entry.sourcePath,
        targetPath: entry.targetPath,
        category: entry.category,
        kind: entry.kind,
        status: inspected.status,
        method: inspected.method,
        driftKind: inspected.driftKind,
        sourceHash: entry.sha256,
        targetHash: inspected.targetHash,
      });
    }

    // Union with tracked state: an entry whose source was deleted, renamed or is no longer linkable
    // is not discovered above, but its host link still exists and must be reported.
    const discoveredKeys = new Set(sourceInfo.entries.map((e) => e.repoKey));
    const realEffectiveSource = realpathSafe(effectiveSource, env.fsOps) || effectiveSource;
    // A harness that writes a token through a linked path lands it in the source tree: name that state.
    const secretSourceKeys = new Set(
      sourceInfo.excluded
        .filter((ex) => ex.reason === 'secret-content')
        .flatMap((ex) => [exactPathKey(ex.path, env), exactPathKey(path.join(effectiveSource, ...String(ex.relPath).split('/')), env)])
    );
    for (const [repoKey, rec] of Object.entries(state.entries || {})) {
      if (discoveredKeys.has(repoKey)) continue;
      if (!rec || typeof rec !== 'object' || typeof rec.targetPath !== 'string') continue;
      const recSource = typeof rec.sourcePath === 'string' && rec.sourcePath ? rec.sourcePath : null;
      if (recSource) {
        const physRecSource = resolvePhysicalPath(recSource, env.fsOps) || path.resolve(recSource);
        if (
          !isPathInsideDir(physRecSource, realEffectiveSource, env.platform) &&
          !isPathInsideDir(path.resolve(recSource), effectiveSource, env.platform)
        ) {
          continue;
        }
      }
      const targetLst = lstatSafe(rec.targetPath, env.fsOps);
      const sourceExists = Boolean(recSource && lstatSafe(recSource, env.fsOps));
      items.push({
        repoKey,
        sourceRel: repoKey,
        sourcePath: recSource,
        targetPath: rec.targetPath,
        category: rec.category || null,
        kind: rec.kind || null,
        status: !targetLst
          ? 'missing-target'
          : sourceExists && recSource && secretSourceKeys.has(exactPathKey(recSource, env))
            ? 'secret-content'
            : sourceExists
              ? 'conflict'
              : 'broken-link',
        method: rec.method || null,
        driftKind: null,
        sourceHash: rec.sourceHash || null,
        targetHash: null,
        sourceMissing: !sourceExists,
      });
    }
    items.sort((a, b) => String(a.repoKey).localeCompare(String(b.repoKey)));
  } else {
    // No sourceDir configured yet: report currently tracked state entries and host discoverable dotfiles
    const hostDisc = discoverHostDotfiles(opts);
    for (const ex of hostDisc.excluded) {
      excluded.push({ path: ex.path, relPath: path.basename(ex.path), reason: ex.reason });
    }
    for (const entry of hostDisc.entries) {
      const tracked = state.entries[entry.repoKey] || null;
      items.push({
        repoKey: entry.repoKey,
        sourceRel: entry.repoKey,
        sourcePath: tracked?.sourcePath || null,
        targetPath: entry.hostPath,
        category: entry.category,
        kind: entry.kind,
        status: tracked ? 'linked' : 'unlinked',
        method: tracked?.method || null,
        driftKind: null,
        sourceHash: tracked?.sourceHash || null,
        targetHash: entry.sha256,
      });
    }
  }

  // Files in the source tree that hold plaintext secrets: never commit them (`hm dotfiles protect`).
  const secretContent = effectiveSource
    ? excluded.filter((ex) => ex.reason === 'secret-content').map((ex) => ({ relPath: ex.relPath, path: ex.path }))
    : [];
  const summary = {
    total: items.length,
    linked: items.filter((i) => i.status === 'linked').length,
    drifted: items.filter((i) => i.status === 'drifted').length,
    missingTarget: items.filter((i) => i.status === 'missing-target').length,
    conflict: items.filter((i) => i.status === 'conflict').length,
    brokenLink: items.filter((i) => i.status === 'broken-link').length,
    unlinked: items.filter((i) => i.status === 'unlinked').length,
    excluded: excluded.length,
    secretContent: secretContent.length,
  };

  let wslParity = null;
  if (opts.wsl) {
    wslParity = await compareWslDotfiles({
      ...opts,
      scan: Boolean(opts.scan),
      signal: opts.signal || null,
    });
  }

  return {
    ok: true,
    sourceDir: effectiveSource,
    platform: env.platform,
    items,
    excluded,
    secretContent,
    summary,
    wsl: wslParity,
  };
}

/**
 * Export allowlisted, secret-safe/redacted local agent dotfiles to `destDir` (`--source <dir>`).
 * Never exports protected auth/secret/credential/key/env/SQLite/history/binary files.
 *
 * @param {string} destDir
 * @param {{ dryRun?: boolean } & Record<string, any>} [opts]
 * @feature config-writes
 * @boundary Writes allowlisted, secret-redacted agent dotfiles into the chosen export directory.
 */
export function exportDotfiles(destDir, opts = {}) {
  try {
    return runDotfilesExport(destDir, opts);
  } catch (err) {
    if (err?.code !== 'ECONFLICT') throw err;
    return { ok: false, code: err.code, error: `Export stopped. ${err.message} Earlier files may already be exported.` };
  }
}

function runDotfilesExport(destDir, opts) {
  const stageIndex = new Map();
  const env = resolveDotfilesEnv(opts);
  const dryRun = Boolean(opts.dryRun);

  if (typeof destDir !== 'string' || !destDir.trim()) return { ok: false, code: 'EINVAL', error: 'Export destination directory (`--source <dir>`) is required.' };
  if (isRemoteOrWslUncPath(destDir)) return { ok: false, code: 'EACCES', error: 'Refused remote SMB or WSL UNC path as dotfiles export directory.' };

  const absDest = path.resolve(destDir.trim());
  const existingDest = lstatSafe(absDest, env.fsOps);
  if (existingDest && (existingDest.isSymbolicLink() || !existingDest.isDirectory())) {
    return { ok: false, code: 'ENOTDIR', error: `Refused symlink or non-directory export target: ${absDest}` };
  }

  const manifestPath = path.join(absDest, 'hm-dotfiles.json');
  if (!dryRun && !isPhysicallyInsideDir(manifestPath, absDest, env)) {
    return { ok: false, code: 'EACCES', error: `Refused export manifest outside the export directory: ${manifestPath}` };
  }
  // #644: a run with `overwritePlan` (path -> hash, null = absent) replaces only what its dry run planned.
  const planned = (p) => (opts.overwritePlan ? (opts.overwritePlan.get(p) ?? null) : readFileHash(p, env.fsOps));
  if (dryRun) opts.overwritePlan?.set(manifestPath, readFileHash(manifestPath, env.fsOps));
  const manifestHash = dryRun ? undefined : planned(manifestPath);
  const discovered = discoverHostDotfiles(opts);
  const approvedRoots = getApprovedReferentRoots(env, opts);
  const maxDirBytes = Number(opts.maxExportDirBytes) > 0 ? Number(opts.maxExportDirBytes) : MAX_EXPORT_DIR_BYTES;
  const exported = [];
  const skipped = [...discovered.excluded];

  for (const entry of discovered.entries) {
    if (entry.kind === 'file') {
      // Symlinks are resolved first; the physical referent must pass every exclusion check and stay in an approved root.
      const read = readHostDotfile(entry.hostPath, env, approvedRoots);
      if (read.ok === false) {
        skipped.push({ path: entry.hostPath, reason: read.reason });
        continue;
      }
      const { content, redacted, refused } = redactDotfileContent(read.text, entry.repoKey, { homeDir: env.homeDir });
      if (refused) {
        skipped.push({ path: entry.hostPath, reason: refused });
        continue;
      }
      // Final fail-closed defense: never write any plaintext secret to exported repo
      if (detectPlaintextSecrets(content, entry.repoKey)) {
        skipped.push({ path: entry.hostPath, reason: 'secret-content' });
        continue;
      }
      const outPath = path.join(absDest, ...entry.repoKey.split('/'));
      if (!isPhysicallyInsideDir(outPath, absDest, env)) {
        skipped.push({ path: entry.hostPath, reason: 'export-path-escape' });
        continue;
      }
      // The host path can be a link INTO this export directory (repo already linked): writing would
      // redact the live configuration in place, with no backup. Identical content needs no write.
      const inPlace = isSamePhysicalFile(entry.hostPath, outPath, env);
      if (inPlace && sha256Hex(content) !== read.sha256) {
        skipped.push({ path: entry.hostPath, reason: 'export-in-place' });
        continue;
      }
      const expectedHash = dryRun || inPlace ? undefined : planned(outPath);
      const destExists = expectedHash === undefined ? Boolean(lstatSafe(outPath, env.fsOps)) : expectedHash !== null;
      const action = inPlace ? 'unchanged' : destExists ? 'overwrite' : 'create';
      if (dryRun && action === 'overwrite') opts.overwritePlan?.set(outPath, readFileHash(outPath, env.fsOps));
      if (!dryRun && !inPlace) {
        writeFileAtomic(outPath, content, {
          expectedHash,
          mode: portableCopyMode(read.mode, env),
          tmpPrefix: '.dotfiles-export',
          stageIndex,
          fsOps: env.fsOps,
          platform: env.platform,
        });
      }
      exported.push({
        repoKey: entry.repoKey,
        category: entry.category,
        kind: 'file',
        sourcePath: entry.hostPath,
        destPath: outPath,
        action,
        redacted,
        sha256: sha256Hex(content),
      });
    } else if (entry.kind === 'dir') {
      const dirReferent = resolveApprovedReferent(entry.hostPath, env, approvedRoots);
      if (dirReferent.ok === false) {
        skipped.push({ path: entry.hostPath, reason: dirReferent.reason });
        continue;
      }
      const walked = walkSafeDirectory(dirReferent.realPath, { fsOps: env.fsOps, platform: env.platform });
      let dirHasSecretExclusion = false;
      let preparedBytes = 0;
      let oversized = false;
      const preparedFiles = [];
      for (const ex of walked.excluded) {
        skipped.push({ path: ex.path, reason: ex.reason });
        if (ex.reason === 'protected-auth' || ex.reason === 'sqlite-or-history') {
          dirHasSecretExclusion = true;
        }
      }
      for (const f of walked.files) {
        const read = readSafeTextFile(f.absPath, { fsOps: env.fsOps, allowSymlink: false });
        if (read.ok === false) {
          skipped.push({ path: f.absPath, reason: read.reason });
          continue;
        }
        const { content, redacted, refused } = redactDotfileContent(read.text, f.relPath, { homeDir: env.homeDir });
        if (refused) {
          skipped.push({ path: f.absPath, reason: refused });
          dirHasSecretExclusion = true;
          continue;
        }
        if (detectPlaintextSecrets(content, f.relPath)) {
          skipped.push({ path: f.absPath, reason: 'secret-content' });
          dirHasSecretExclusion = true;
          continue;
        }
        const destPath = path.join(absDest, ...entry.repoKey.split('/'), ...f.relPath.split('/'));
        // Every nested output (not only the entry root) must physically stay inside the export directory.
        if (!isPhysicallyInsideDir(destPath, absDest, env)) {
          skipped.push({ path: f.absPath, reason: 'export-path-escape' });
          continue;
        }
        const inPlace = isSamePhysicalFile(f.absPath, destPath, env);
        if (inPlace && sha256Hex(content) !== read.sha256) {
          skipped.push({ path: f.absPath, reason: 'export-in-place' });
          continue;
        }
        // Bound the redacted content buffered for one directory; an oversized tree is skipped whole.
        if (!inPlace) preparedBytes += Buffer.byteLength(content, 'utf8');
        if (preparedBytes > maxDirBytes) {
          skipped.push({ path: entry.hostPath, reason: 'exceeds-export-size-cap' });
          oversized = true;
          break;
        }
        preparedFiles.push({
          relPath: f.relPath,
          destPath,
          content: inPlace ? '' : content,
          expectedHash: dryRun || inPlace ? undefined : planned(destPath),
          inPlace,
          redacted,
          mode: portableCopyMode(read.mode, env),
        });
      }
      if (oversized || preparedFiles.length === 0) continue;
      const outDir = path.join(absDest, ...entry.repoKey.split('/'));
      if (!isPhysicallyInsideDir(outDir, absDest, env)) {
        skipped.push({ path: entry.hostPath, reason: 'export-path-escape' });
        continue;
      }
      const destExists = Boolean(lstatSafe(outDir, env.fsOps));
      const action = destExists ? 'overwrite' : 'create';
      if (dryRun) for (const pf of preparedFiles) if (!pf.inPlace && lstatSafe(pf.destPath, env.fsOps)) opts.overwritePlan?.set(pf.destPath, readFileHash(pf.destPath, env.fsOps));
      if (!dryRun) {
        env.fsOps.mkdirSync(outDir, { recursive: true });
        for (const pf of preparedFiles) {
          if (pf.inPlace) continue;
          if (!isPhysicallyInsideDir(pf.destPath, absDest, env)) {
            return { ok: false, code: 'EACCES', error: `Refused export path outside the export directory: ${pf.destPath}` };
          }
          writeFileAtomic(pf.destPath, pf.content, {
            expectedHash: pf.expectedHash,
            mode: pf.mode,
            tmpPrefix: '.dotfiles-export',
            stageIndex,
            fsOps: env.fsOps,
            platform: env.platform,
          });
        }
      }
      exported.push({
        repoKey: entry.repoKey,
        category: entry.category,
        kind: 'dir',
        sourcePath: entry.hostPath,
        destPath: outDir,
        action,
        fileCount: preparedFiles.length,
        redacted: preparedFiles.some((pf) => pf.redacted) || dirHasSecretExclusion,
      });
    }
  }

  if (!dryRun && exported.length > 0 && !isPhysicallyInsideDir(manifestPath, absDest, env)) {
    return { ok: false, code: 'EACCES', error: `Refused export manifest outside the export directory: ${manifestPath}` };
  }
  if (!dryRun && exported.length > 0) {
    const manifest = {
      schemaVersion: DOTFILES_MANIFEST_VERSION,
      exportedAt: new Date().toISOString(),
      platform: env.platform,
      entries: exported.map((e) => ({
        repoKey: e.repoKey,
        category: e.category,
        kind: e.kind,
        redacted: Boolean(e.redacted),
      })),
    };
    writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n', {
      mode: 0o600,
      tmpPrefix: '.dotfiles-manifest',
      stageIndex,
      expectedHash: manifestHash,
      fsOps: env.fsOps,
      platform: env.platform,
    });
  }

  return {
    ok: true,
    dryRun,
    destDir: absDest,
    manifestPath: exported.length > 0 ? manifestPath : null,
    exported,
    skipped,
  };
}

/**
 * True when linking `entry` would replace a live regular-file config that holds plaintext secrets with a
 * source copy whose secrets were redacted (`[REDACTED]` markers): the secrets would be lost silently.
 *
 * @param {{ kind: string, sourcePath: string, targetPath: string, repoKey: string }} entry
 * @param {ReturnType<typeof resolveDotfilesEnv>} env
 * @returns {boolean}
 */
function wouldDropLiveSecrets(entry, env) {
  if (entry.kind !== 'file') return false;
  const source = readSafeTextFile(entry.sourcePath, { fsOps: env.fsOps, allowSymlink: false });
  if (source.ok === false || !REDACTION_MARKER_RE.test(source.text)) return false;
  const live = readSafeTextFile(entry.targetPath, { fsOps: env.fsOps, allowSymlink: false });
  if (live.ok === false || live.sha256 === source.sha256) return false;
  return detectPlaintextSecrets(live.text, entry.repoKey);
}

/**
 * Link allowlisted, secret-safe dotfiles from `sourceDir` into local host locations using
 * the cross-platform link ladder (symlink -> NTFS directory junction -> hash-tracked managed copy).
 * Takes a mandatory `src/backup.js` pre-mutation snapshot before modifying any existing targets.
 *
 * @param {string} sourceDir
 * @param {{
 *   dryRun?: boolean,
 *   preferCopy?: boolean,
 *   backupFn?: Function,
 * } & Record<string, any>} [opts]
 */
export function linkDotfiles(sourceDir, opts = {}) {
  // Dry-run never mutates or saves state, so it does not take the lock.
  if (opts.dryRun) return linkDotfilesUnlocked(sourceDir, opts);
  const env = resolveDotfilesEnv(opts);
  const res = withDotfilesLock(env, opts, () => linkDotfilesUnlocked(sourceDir, opts));
  if ('lockError' in res) {
    return {
      ok: false,
      code: 'ELOCKED',
      error: res.lockError,
      sourceDir: typeof sourceDir === 'string' ? sourceDir : '',
      dryRun: false,
      linked: [],
      unchanged: [],
      excluded: [],
      errors: [],
      backupSnapshotId: null,
    };
  }
  return res;
}

/**
 * `linkDotfiles` body; the caller holds the dotfiles lock for the whole read -> plan -> mutate -> save lifecycle.
 *
 * @param {string} sourceDir
 * @param {Record<string, any>} [opts]
 * @returns {Record<string, any>}
 */
function linkDotfilesUnlocked(sourceDir, opts = {}) {
  const env = resolveDotfilesEnv(opts);
  const dryRun = Boolean(opts.dryRun);

  const discovered = discoverSourceDotfiles(sourceDir, opts);
  if (!discovered.ok) {
    return {
      ok: false,
      code: discovered.code || 'ENOENT',
      error: discovered.error || 'Failed to read dotfiles source directory.',
      sourceDir: discovered.sourceDir,
      dryRun,
      linked: [],
      unchanged: [],
      excluded: discovered.excluded || [],
      errors: [],
      backupSnapshotId: null,
    };
  }

  const { state, expectedHash } = readDotfilesState(opts);
  if (state.error) {
    return {
      ok: false,
      code: 'ESTATE',
      error: state.error,
      sourceDir: discovered.sourceDir,
      dryRun,
      linked: [],
      unchanged: [],
      excluded: discovered.excluded,
      errors: [],
      backupSnapshotId: null,
    };
  }
  const planned = [];
  const unchanged = [];
  /** @type {Record<string, any>} */
  const refreshedRecords = {};

  for (const entry of discovered.entries) {
    const tracked = state.entries[entry.repoKey] || null;
    const current = inspectTargetLinkState(entry, tracked, env);
    if (current.status === 'linked') {
      // Keep the ownership record on THIS source: after a switch of source repository an identical
      // managed copy (or an already correct link) must still be recognized by a later default `unlink`.
      if (
        !tracked ||
        tracked.method !== current.method ||
        tracked.sourceHash !== entry.sha256 ||
        exactPathKey(String(tracked.sourcePath || ''), env) !== exactPathKey(entry.sourcePath, env)
      ) {
        refreshedRecords[entry.repoKey] = {
          repoKey: entry.repoKey,
          sourcePath: entry.sourcePath,
          targetPath: entry.targetPath,
          kind: entry.kind,
          category: entry.category,
          method: current.method,
          sourceHash: entry.sha256,
          targetHash: entry.sha256,
          linkedAt: tracked?.linkedAt || new Date().toISOString(),
        };
      }
      unchanged.push({
        repoKey: entry.repoKey,
        sourcePath: entry.sourcePath,
        targetPath: entry.targetPath,
        kind: entry.kind,
        category: entry.category,
        method: current.method,
        status: 'linked',
      });
      continue;
    }
    const existing = Boolean(lstatSafe(entry.targetPath, env.fsOps));
    planned.push({
      ...entry,
      previousStatus: current.status,
      action: existing ? 'replace' : 'create',
      willOverwrite: existing,
    });
  }

  // Reject equal physical paths and parent/child overlaps between source and target BEFORE any
  // replacement or removal is planned (e.g. `--source ~` in mirror layout maps a file onto itself).
  // Every target is checked against EVERY source, not only its own: replacing a target that
  // contains (or sits inside) another entry's source would destroy that source.
  const physSources = discovered.entries.map((p) => resolvePhysicalPath(p.sourcePath, env.fsOps));
  const overlaps = discovered.entries.filter((p) => {
    const physTarget = resolvePhysicalLeafPath(p.targetPath, env.fsOps);
    if (!physTarget) return true;
    return physSources.some(
      (physSource) =>
        !physSource ||
        isPathInsideDir(physSource, physTarget, env.platform) ||
        isPathInsideDir(physTarget, physSource, env.platform)
    );
  });
  if (overlaps.length > 0) {
    return {
      ok: false,
      code: 'EOVERLAP',
      error: `Refused to link: ${overlaps.length} host target(s) are the same as, or nested with, a dotfile source path (first: ${overlaps[0].targetPath}).`,
      sourceDir: discovered.sourceDir,
      dryRun,
      linked: [],
      unchanged: [],
      excluded: discovered.excluded,
      errors: overlaps.map((p) => ({
        repoKey: p.repoKey,
        targetPath: p.targetPath,
        error: 'source-target-overlap',
      })),
      backupSnapshotId: null,
    };
  }

  // A redacted source copy (`"[REDACTED]"` where the live file has a credential) must never replace the
  // live config: the link would silently drop the secret the harness needs.
  const secretLoss = planned.filter((p) => wouldDropLiveSecrets(p, env));
  if (secretLoss.length > 0) {
    return {
      ok: false,
      code: 'ESECRETLOSS',
      error:
        `Refused to link: ${secretLoss.length} live config(s) hold secrets that the redacted source copy would drop ` +
        `(first: ${secretLoss[0].targetPath}). Move each secret to an environment variable reference such as \${API_KEY}, then link again.`,
      sourceDir: discovered.sourceDir,
      dryRun,
      linked: [],
      unchanged: [],
      excluded: discovered.excluded,
      errors: secretLoss.map((p) => ({ repoKey: p.repoKey, targetPath: p.targetPath, error: 'would-drop-live-secrets' })),
      backupSnapshotId: null,
    };
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      sourceDir: discovered.sourceDir,
      linked: planned.map((p) => ({
        repoKey: p.repoKey,
        sourcePath: p.sourcePath,
        targetPath: p.targetPath,
        kind: p.kind,
        category: p.category,
        action: p.action,
        previousStatus: p.previousStatus,
        plannedMethod: opts.preferCopy ? 'copy' : 'symlink',
      })),
      unchanged,
      excluded: discovered.excluded,
      errors: [],
      backupSnapshotId: null,
    };
  }

  // Pre-check physical host-root containment and protected paths BEFORE backup so refused targets
  // report their direct protection error (never creating bogus snapshots or failing creation receipts),
  // and record each safe target's identity before backup for `applyCrossPlatformLink` TOCTOU checks.
  const { safePlanned, errors } = partitionSafeDotfilesTargets(planned, env, {
    isWithinHostRoots, classifyTargetProtection, fingerprintTarget,
  });

  // Mandatory pre-mutation backup of ALL safe existing targets + ownership-only transfers + creation receipts
  const { absentTargets, absentTargetKeys, previousSourceDirs, managedLinkTargets, unmanagedTargets, ownershipOnlyTargets } =
    collectDotfilesLinkBackupMeta(safePlanned, state, discovered.sourceDir, env, { lstatSafe, exactPathKey, isSamePhysicalFile, isPathInsideDir }, refreshedRecords);
  const existingTargets = collectExistingBackupTargets([...safePlanned, ...ownershipOnlyTargets], env);
  const backupRes = runMandatoryPreMutationBackup('dotfiles-link', existingTargets, env, {
    sourceDir: discovered.sourceDir, previousSourceDirs, backupFn: opts.backupFn, absentTargets, managedLinkTargets, unmanagedTargets,
  });
  if (!backupRes.ok) {
    return {
      ok: false,
      code: 'BACKUP_FAILED',
      error: `Aborted dotfiles link because pre-mutation backup failed: ${backupRes.error}`,
      sourceDir: discovered.sourceDir,
      dryRun: false,
      linked: [],
      unchanged,
      excluded: discovered.excluded,
      errors: [...errors, { path: discovered.sourceDir, error: backupRes.error }],
      backupSnapshotId: null,
    };
  }

  const linked = [];
  const nextEntries = { ...state.entries, ...refreshedRecords };
  const finalizedCreations = [];

  for (const item of safePlanned) {
    const res = applyCrossPlatformLink(item, env, {
      preferCopy: Boolean(opts.preferCopy),
      expected: item.expectedFingerprint,
    });
    if (!res.ok || !res.method) {
      errors.push({ repoKey: item.repoKey, targetPath: item.targetPath, error: res.error || 'Link failed' });
      continue;
    }
    const dirCopyUndoWarning = recordDotfilesCreationOutcome(
      item, res.method, absentTargetKeys, exactPathKey, env, finalizedCreations,
      { createdFileId: res.createdFileId || null, createdLinkIdentity: res.createdLinkIdentity || null }
    );
    nextEntries[item.repoKey] = {
      repoKey: item.repoKey, sourcePath: item.sourcePath, targetPath: item.targetPath,
      kind: item.kind, category: item.category, method: res.method,
      sourceHash: item.sha256, targetHash: item.sha256, linkedAt: new Date().toISOString(),
    };
    const warningText = [res.warning, dirCopyUndoWarning].filter(Boolean).join(' ') || null;
    linked.push({
      repoKey: item.repoKey, sourcePath: item.sourcePath, targetPath: item.targetPath,
      kind: item.kind, category: item.category, action: item.action, method: res.method,
      fallbackReason: res.fallbackReason || null, ...(warningText ? { warning: warningText } : {}),
    });
  }

  const receiptError = finalizeDotfilesLinkReceipts(
    backupRes.snapshotId, absentTargets, finalizedCreations, opts, env, discovered.sourceDir, errors, publishDotfilesCreations
  );

  const stateError = saveDotfilesState(
    {
      schemaVersion: DOTFILES_STATE_VERSION,
      sourceDir: discovered.sourceDir,
      entries: nextEntries,
    },
    expectedHash,
    opts
  );

  return {
    ok: !stateError && !receiptError && errors.length === 0,
    code: stateError ? 'ECONFLICT' : receiptError || errors.length > 0 ? 'PARTIAL_FAILURE' : null,
    error: stateError || receiptError || (errors.length > 0 ? `${errors.length} dotfile target(s) failed to link.` : null),
    dryRun: false,
    sourceDir: discovered.sourceDir,
    linked,
    unchanged,
    excluded: discovered.excluded,
    errors,
    backupSnapshotId: backupRes.snapshotId,
  };
}

/**
 * Cleanly unlink hm-managed dotfiles (symlinks, NTFS junctions, and unmodified hash-tracked copies).
 * Refuses to remove unmanaged or locally edited (drifted) copies so user edits are never lost.
 * Takes a mandatory `src/backup.js` pre-mutation snapshot before mutating any targets.
 *
 * @param {{
 *   sourceDir?: string | null,
 *   dryRun?: boolean,
 *   backupFn?: Function,
 * } & Record<string, any>} [opts]
 */
export function unlinkDotfiles(opts = {}) {
  // Dry-run never mutates or saves state, so it does not take the lock.
  if (opts.dryRun) return unlinkDotfilesUnlocked(opts);
  const env = resolveDotfilesEnv(opts);
  const res = withDotfilesLock(env, opts, () => unlinkDotfilesUnlocked(opts));
  if ('lockError' in res) {
    return {
      ok: false,
      code: 'ELOCKED',
      error: res.lockError,
      dryRun: false,
      sourceDir: null,
      unlinked: [],
      skipped: [],
      errors: [],
      backupSnapshotId: null,
    };
  }
  return res;
}

/**
 * `unlinkDotfiles` body; the caller holds the dotfiles lock for the whole read -> plan -> mutate -> save lifecycle.
 *
 * @param {Record<string, any>} [opts]
 * @returns {Record<string, any>}
 * @feature config-writes
 * @boundary Renames hm-managed link targets aside, removes them, and restores the originals.
 */
function unlinkDotfilesUnlocked(opts = {}) {
  const env = resolveDotfilesEnv(opts);
  const dryRun = Boolean(opts.dryRun);
  const { state, expectedHash } = readDotfilesState(opts);
  if (state.error) {
    return {
      ok: false,
      code: 'ESTATE',
      error: state.error,
      dryRun,
      sourceDir: null,
      unlinked: [],
      skipped: [],
      errors: [],
      backupSnapshotId: null,
    };
  }

  const effectiveSource =
    typeof opts.sourceDir === 'string' && opts.sourceDir.trim()
      ? path.resolve(opts.sourceDir.trim())
      : state.sourceDir
        ? path.resolve(state.sourceDir)
        : null;

  if (effectiveSource && isRemoteOrWslUncPath(effectiveSource)) {
    return {
      ok: false,
      code: 'EACCES',
      error: 'Refused remote SMB or WSL UNC path as dotfiles source directory.',
      dryRun,
      unlinked: [],
      skipped: [],
      errors: [],
      backupSnapshotId: null,
    };
  }

  const realSourceDir = effectiveSource ? realpathSafe(effectiveSource, env.fsOps) || effectiveSource : null;
  const candidates = new Map();

  for (const [repoKey, rec] of Object.entries(state.entries || {})) {
    if (!rec || typeof rec !== 'object' || typeof rec.targetPath !== 'string') continue;
    if (effectiveSource && rec.sourcePath) {
      const realRecSrc = realpathSafe(rec.sourcePath, env.fsOps) || path.resolve(rec.sourcePath);
      if (realSourceDir && !isPathInsideDir(realRecSrc, realSourceDir, env.platform)) {
        continue;
      }
    }
    candidates.set(repoKey, rec);
  }

  // A symlink into the source WITHOUT a state record is no evidence of hm ownership (it may be a
  // manual link): it is reported and left in place. `hm dotfiles link` records it; then it can be unlinked.
  /** @type {Array<{ repoKey: string, targetPath: string, reason: string }>} */
  const untracked = [];
  if (effectiveSource) {
    const disc = discoverSourceDotfiles(effectiveSource, opts);
    if (disc.ok) {
      for (const entry of disc.entries) {
        if (candidates.has(entry.repoKey)) continue;
        const lst = lstatSafe(entry.targetPath, env.fsOps);
        if (!lst || !lst.isSymbolicLink()) continue;
        const realTarget = realpathSafe(entry.targetPath, env.fsOps);
        const realEntrySrc = realpathSafe(entry.sourcePath, env.fsOps) || path.resolve(entry.sourcePath);
        if (realTarget && exactPathKey(realTarget, env) === exactPathKey(realEntrySrc, env)) {
          untracked.push({ repoKey: entry.repoKey, targetPath: entry.targetPath, reason: 'untracked-symlink' });
        }
      }
    }
  }

  const toRemove = [];
  const skipped = [...untracked];

  for (const [repoKey, rec] of candidates.entries()) {
    if (!isWithinHostRoots(rec.targetPath, env)) {
      skipped.push({ repoKey, targetPath: rec.targetPath, reason: 'outside-root' });
      continue;
    }
    // Identity recorded BEFORE the ownership checks below (link referent, managed-copy hash), and
    // required unchanged right before removal: an edit made after the ownership check is never removed.
    const expectedFingerprint = dryRun ? null : fingerprintTarget(rec.targetPath, env);
    let lst;
    try {
      lst = env.fsOps.lstatSync(rec.targetPath);
    } catch (err) {
      // Only ENOENT proves the target is gone; any other error keeps the ownership record for a retry.
      skipped.push({ repoKey, targetPath: rec.targetPath, reason: err?.code === 'ENOENT' ? 'not-found' : 'uninspectable' });
      continue;
    }
    if (lst.isSymbolicLink()) {
      const realTarget = realpathSafe(rec.targetPath, env.fsOps);
      const storedSource = typeof rec.sourcePath === 'string' && rec.sourcePath ? path.resolve(rec.sourcePath) : null;
      const realExpected = storedSource ? realpathSafe(storedSource, env.fsOps) || storedSource : null;
      let managed = false;
      if (realTarget) {
        managed = Boolean(realExpected) && exactPathKey(realTarget, env) === exactPathKey(realExpected, env);
      } else if (storedSource) {
        // Dangling link: nothing to resolve, so compare the raw link text against the stored source path.
        let linkText = null;
        try {
          linkText = String(env.fsOps.readlinkSync(rec.targetPath)).replace(/^\\\\\?\\/, '');
        } catch (err) {
          // ENOENT: the link vanished after the lstat, so ownership stays unproven (unmanaged below).
          // Any other error keeps the ownership record for a retry instead of calling it unmanaged.
          if (!isMissingPathError(err)) {
            skipped.push({ repoKey, targetPath: rec.targetPath, reason: 'uninspectable' });
            continue;
          }
        }
        if (linkText) {
          const linkAbs = path.resolve(path.dirname(rec.targetPath), linkText);
          managed =
            exactPathKey(linkAbs, env) === exactPathKey(storedSource, env) ||
            (Boolean(realExpected) && exactPathKey(linkAbs, env) === exactPathKey(realExpected, env));
        }
      }
      if (!managed) {
        skipped.push({ repoKey, targetPath: rec.targetPath, reason: 'unmanaged-symlink' });
        continue;
      }
      toRemove.push({ ...rec, actualMethod: rec.method === 'junction' ? 'junction' : 'symlink', expectedFingerprint });
      continue;
    }

    if (rec.method === 'copy') {
      let curHash = null;
      if (rec.kind === 'file' && lst.isFile()) {
        const read = readSafeTextFile(rec.targetPath, { fsOps: env.fsOps, allowSymlink: false });
        if (read.ok) curHash = read.sha256;
      } else if (rec.kind === 'dir' && lst.isDirectory()) {
        const inspected = inspectAndHashDirectory(rec.targetPath, {
          fsOps: env.fsOps,
          platform: env.platform,
          checkSecrets: false,
          requireComplete: true,
        });
        if (inspected.ok) curHash = inspected.sha256;
      }
      if (!curHash || !rec.targetHash || curHash !== rec.targetHash) {
        skipped.push({ repoKey, targetPath: rec.targetPath, reason: 'drifted-local-edits' });
        continue;
      }
      toRemove.push({ ...rec, actualMethod: 'copy', expectedFingerprint });
      continue;
    }

    skipped.push({ repoKey, targetPath: rec.targetPath, reason: 'unmanaged-file' });
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      sourceDir: effectiveSource,
      unlinked: toRemove.map((r) => ({
        repoKey: r.repoKey,
        targetPath: r.targetPath,
        kind: r.kind,
        method: r.actualMethod,
        action: 'unlink',
      })),
      skipped,
      errors: [],
      backupSnapshotId: null,
    };
  }

  const existingTargets = collectExistingBackupTargets(toRemove, env);
  const backupRes = runMandatoryPreMutationBackup('dotfiles-unlink', existingTargets, env, {
    sourceDir: effectiveSource || state.sourceDir,
    backupFn: opts.backupFn,
  });
  if (!backupRes.ok) {
    return {
      ok: false,
      code: 'BACKUP_FAILED',
      error: `Aborted dotfiles unlink because pre-mutation backup failed: ${backupRes.error}`,
      dryRun: false,
      sourceDir: effectiveSource,
      unlinked: [],
      skipped,
      errors: [{ path: effectiveSource || env.configDir, error: backupRes.error }],
      backupSnapshotId: null,
    };
  }

  const unlinked = [];
  const errors = [];
  const nextEntries = { ...state.entries };

  for (const item of toRemove) {
    try {
      if (!isWithinHostRoots(item.targetPath, env)) {
        throw new Error('Refused target whose physical location is outside the allowed host roots.');
      }
      const currentFingerprint = fingerprintTarget(item.targetPath, env);
      if (currentFingerprint === null || currentFingerprint !== item.expectedFingerprint) {
        throw new Error(
          'Refused to unlink a target that changed after the pre-mutation backup was collected; run the command again.'
        );
      }
      // Move the target aside first and check the DISPLACED item: a file another program put at the
      // path after the check above is then never the one that is deleted.
      const asidePath = path.join(
        path.dirname(item.targetPath),
        `.${path.basename(item.targetPath).slice(0, 100)}.hm-orig-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
      );
      env.fsOps.renameSync(item.targetPath, asidePath);
      if (fingerprintTarget(asidePath, env) !== item.expectedFingerprint) {
        const restored = restoreAside(asidePath, item.targetPath, env);
        throw new Error(
          `Refused to unlink a target that changed after the pre-mutation backup was collected; ${
            restored ? 'it was put back' : `it is preserved at ${asidePath}`
          }. Run the command again.`
        );
      }
      removeExistingTarget(asidePath, env);
      delete nextEntries[item.repoKey];
      unlinked.push({
        repoKey: item.repoKey,
        targetPath: item.targetPath,
        kind: item.kind,
        method: item.actualMethod,
      });
    } catch (err) {
      errors.push({ repoKey: item.repoKey, targetPath: item.targetPath, error: err?.message || String(err) });
    }
  }

  // Clean up missing entries from state too
  for (const sk of skipped) {
    if (sk.reason === 'not-found') {
      delete nextEntries[sk.repoKey];
    }
  }

  const stateError = saveDotfilesState(
    {
      schemaVersion: DOTFILES_STATE_VERSION,
      sourceDir: Object.keys(nextEntries).length > 0 ? state.sourceDir : null,
      entries: nextEntries,
    },
    expectedHash,
    opts
  );

  return {
    ok: !stateError && errors.length === 0,
    code: stateError ? 'ECONFLICT' : errors.length > 0 ? 'PARTIAL_FAILURE' : null,
    error: stateError || (errors.length > 0 ? `${errors.length} dotfile target(s) failed to unlink.` : null),
    dryRun: false,
    sourceDir: effectiveSource,
    unlinked,
    skipped,
    errors,
    backupSnapshotId: backupRes.snapshotId,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Windows <-> WSL Dotfile Parity (never wakes stopped WSL2 distros silently)
// ─────────────────────────────────────────────────────────────────────────────

// Basenames the WSL probe never reads; with the patterns in the probe script they mirror the host
// rules (`isProtectedAuthFile`, `isProtectedBackupAuthPath`, `classifyDotfilePathExclusion`), so a
// protected file's content never leaves the distro.
const WSL_PROBE_PROTECTED_BASENAMES = new Set([
  'hosts.yml',
  'authorized_keys',
  'known_hosts',
  'secring.gpg',
  'pubring.kbx',
  'trustdb.gpg',
  ...SQLITE_OR_HISTORY_BASENAMES,
  ...EPHEMERAL_CACHE_BASENAMES,
]);

const WSL_EXE_UNRESOLVED = 'Unable to resolve wsl.exe under the authoritative Windows system root.';

/**
 * Absolute path of `wsl.exe` under the authoritative Windows system root (NT kernel `\\SystemRoot`,
 * independent of `PATH`, the working directory and `SystemRoot`/`windir` env vars). `wsl.exe` is never
 * spawned by bare name: a `wsl.exe` planted earlier on the search path would receive dotfile contents.
 *
 * @param {{ systemRootFs?: any }} [opts] `systemRootFs` replaces `fs` for the lookup (tests).
 * @returns {string | null} `null` when the root or the binary cannot be resolved (callers fail closed).
 */
function resolveWslExePath(opts = {}) {
  const fsOps = opts.systemRootFs || fs;
  const root = resolveAuthoritativeWindowsSystemRoot(opts.systemRootFs ? { fs: opts.systemRootFs } : {});
  if (!root) return null;
  // `Sysnative` is how a 32-bit process reaches the 64-bit `System32`, where `wsl.exe` lives.
  for (const dir of ['System32', 'Sysnative']) {
    const candidate = `${root}\\${dir}\\wsl.exe`;
    try {
      if (fsOps.statSync(candidate).isFile()) return candidate;
    } catch {
      // Absent (`Sysnative` does not exist for a 64-bit process) or unreadable: try the next
      // candidate. Callers fail closed with WSL_EXE_UNRESOLVED when none resolves; nothing is spawned.
    }
  }
  return null;
}

/**
 * List WSL distributions and their state WITHOUT starting stopped distros (`wsl.exe --list --verbose`
 * through the resolved absolute path, `shell: false`).
 *
 * @param {{ signal?: AbortSignal | null, wslExec?: Function, systemRootFs?: any }} [opts]
 * @returns {Promise<{ available: boolean, error: string | null, distros: Array<{ name: string, state: string, version: string, isDefault: boolean, running: boolean }> }>}
 * @feature wsl-probe
 * @boundary Runs the resolved wsl.exe --list --verbose without starting stopped distros.
 */
async function listWslDistrosResolved(opts = {}) {
  const wslExe = resolveWslExePath(opts);
  if (!wslExe) return { available: false, error: WSL_EXE_UNRESOLVED, distros: [] };
  const runner = typeof opts.wslExec === 'function' ? opts.wslExec : execCapture;
  const res = await runner(wslExe, ['--list', '--verbose'], {
    timeoutMs: 4000,
    encoding: 'utf16le',
    signal: opts.signal || null,
  });
  if (!res || res.code !== 0) {
    return { available: false, error: cleanWslError(res?.stderr || res?.stdout || res?.error || 'WSL unavailable'), distros: [] };
  }
  /** @param {unknown} stdout @returns {string[]} */
  const toLines = (stdout) =>
    String(stdout || '')
      .replace(/^\uFEFF/, '')
      .replace(/\0/g, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  // The STATE column of `--list --verbose` is localized. `--list --running --quiet` prints only
  // the names of running distros (and still starts none), so it decides `running` on every display
  // language. When it fails (older WSL, or no running distro) the English state label is the fallback.
  const runningRes = await runner(wslExe, ['--list', '--running', '--quiet'], {
    timeoutMs: 4000,
    encoding: 'utf16le',
    signal: opts.signal || null,
  });
  const runningNames = runningRes && runningRes.code === 0 ? new Set(toLines(runningRes.stdout).map((n) => n.toLowerCase())) : null;
  const distros = [];
  for (const line of toLines(res.stdout).slice(1)) {
    const parts = line.replace(/^\*\s*/, '').trim().split(/\s{2,}/);
    if (parts.length >= 3) {
      const name = parts[0].trim();
      const state = parts[1].trim();
      distros.push({
        name,
        state,
        version: parts[2].trim(),
        isDefault: line.startsWith('*'),
        running: runningNames ? runningNames.has(name.toLowerCase()) : state.toLowerCase() === 'running',
      });
    }
  }
  return { available: true, error: null, distros };
}

/** @param {string} text @returns {string} */
function shellSingleQuote(text) {
  return `'${String(text).replace(/'/g, `'\\''`)}'`;
}

// Fixed read-only probe. `__SPECS__`, `__DIRS__`, `__SKIPDIRS__`, `__MAX__`, `__TOTAL__`, `__DEPTH__` and
// `__ENTRIES__` are replaced with JSON/number literals. It never follows a symlinked leaf or a redirected
// parent and reports one explicit status per path. Each file is opened once without following links;
// its type, size and bytes come from that descriptor, and at most the remaining byte budget is read. Allowlisted directories (`__DIRS__`: hooks, skills,
// themes, ...) are walked without following symlinks; each regular file is reported under
// `<repoKey>/<relative path>`, and `dirs[repoKey]` says whether that walk was complete (`ok`/`missing`).
// The probe frames its JSON so text a login profile prints on stdout (a banner) is not parsed.
const WSL_PROBE_BEGIN = '<<<HM_DOTFILES_PROBE_BEGIN>>>';
const WSL_PROBE_END = '<<<HM_DOTFILES_PROBE_END>>>';
const WSL_PROBE_SCRIPT_TEMPLATE = String.raw`
const fs=require("fs"),path=require("path"),os=require("os"),crypto=require("crypto");
const specs=__SPECS__,dirSpecs=__DIRS__,skipDirs=new Set(__SKIPDIRS__);
const skipNames=new Set(__SKIPNAMES__);
const skipRes=[/^\.env(\..*)?$/i,/^\.(netrc|npmrc|pypirc)$/i,/^id_(rsa|ed25519|ecdsa|dsa)/i,
/\.(key|pem|p12|pfx|jks|keystore|kdbx|gpg|asc|pgp|ppk)$/i,
/(^|[\W_])(auth|oauth|cred(ential)?s?|tokens?|secrets?|api[-_]?keys?|private[-_]?keys?|passwd|password)($|[\W_])/i,
/(^|[\W_])keys?(\.(json|jsonc|yaml|yml|toml|ini|conf|cfg|txt|env))?$/i,
/\.(sqlite|sqlite3|sqlite-wal|sqlite-shm|db|db-wal|db-shm|ldb|vscdb|log|jsonl)$/i];
const skipFile={test:(n)=>skipNames.has(n.toLowerCase())||skipRes.some((re)=>re.test(n))};
let home=os.homedir();
try{home=fs.realpathSync(home);}catch(_){}
const out={home,files:{},statuses:{},dirs:{}};
let total=0;
const openFlags=fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0)|(fs.constants.O_NONBLOCK||0);
const readOne=(key,rel,p)=>{
  let status="unreadable",fd=null;
  try{
    fd=fs.openSync(p,openFlags);
    const st=fs.fstatSync(fd);
    const budget=Math.min(__MAX__,__TOTAL__-total);
    if(!st.isFile())status="unreadable";
    else if(fs.realpathSync(path.dirname(p))!==path.dirname(p))status="symlink";
    else if(st.size>budget)status="oversized";
    else{
      const buf=Buffer.allocUnsafe(Math.min(budget,st.size)+1);
      let n=0;
      for(;n<buf.length;){const r=fs.readSync(fd,buf,n,buf.length-n,null);if(r<=0)break;n+=r;}
      if(n>budget)status="oversized";
      else if(n>st.size)status="unreadable";
      else if(buf.subarray(0,Math.min(n,8192)).includes(0))status="binary";
      else{
        const data=buf.subarray(0,n);
        total+=n;
        status="ok";
        out.files[key]={wslRel:rel,sha256:crypto.createHash("sha256").update(data).digest("hex"),b64:data.toString("base64")};
      }
    }
  }catch(e){
    const code=e&&e.code;
    status=code==="ENOENT"?"missing":(code==="ELOOP"||code==="EMLINK")?"symlink":"unreadable";
  }finally{
    if(fd!==null){try{fs.closeSync(fd);}catch(_){}}
  }
  out.statuses[key]=status;
};
for(const s of specs)readOne(s.repoKey,s.wslRel,path.join(home,...s.wslRel.split("/")));
for(const d of dirSpecs){
  const root=path.join(home,...d.wslRel.split("/"));
  let dirStatus="ok";
  try{
    const lst=fs.lstatSync(root);
    if(lst.isSymbolicLink()||fs.realpathSync(root)!==root)dirStatus="symlink";
    else if(!lst.isDirectory())dirStatus="unreadable";
  }catch(e){
    dirStatus=e&&e.code==="ENOENT"?"missing":"unreadable";
  }
  if(dirStatus==="ok"){
    let seen=0;
    const stack=[{abs:root,rel:"",depth:0}];
    while(stack.length){
      const cur=stack.pop();
      let names;
      try{names=fs.readdirSync(cur.abs).sort();}catch(_){dirStatus="unreadable";break;}
      for(const name of names){
        seen+=1;
        if(seen>__ENTRIES__){dirStatus="truncated";break;}
        const rel=cur.rel?cur.rel+"/"+name:name;
        const key=d.repoKey+"/"+rel;
        const abs=path.join(cur.abs,name);
        if(name.includes("\\")){out.statuses[key]="unreadable";continue;}
        let lst;
        try{lst=fs.lstatSync(abs);}catch(_){out.statuses[key]="unreadable";continue;}
        if(lst.isSymbolicLink())out.statuses[key]="symlink";
        else if(lst.isDirectory()){
          if(skipDirs.has(name.toLowerCase())||cur.depth+1>__DEPTH__)out.statuses[key]="unreadable";
          else stack.push({abs,rel,depth:cur.depth+1});
        }
        else if(!lst.isFile()||skipFile.test(name))out.statuses[key]="unreadable";
        else readOne(key,d.wslRel+"/"+rel,abs);
      }
      if(dirStatus!=="ok")break;
    }
  }
  out.dirs[d.repoKey]=dirStatus;
}
process.stdout.write("\n__BEGIN__"+JSON.stringify(out)+"__END__\n");
`;

// Fixed writer. The request ({ rel, action, b64, expectSha, stamp, exec }) arrives as JSON on stdin, never in argv.
// It refuses symlinked/redirected parents and leaves. Order of an update:
//   1. stage the replacement in an exclusive temp sibling;
//   2. move the existing file aside (rename), so the file that is checked is the file that was displaced;
//   3. stop and put it back unless it is a regular file whose hash is the probed one (`expectSha`, required);
//   4. write its bytes to a NEW, exclusively created in-distro backup file (an independent copy, never a
//      hard link: a process that still has the original open cannot change the backup) under backup
//      directories that are created one component at a time, never through a symlink, and check the copy's hash;
//   5. link() the staged file into place, which never clobbers a file that appeared meanwhile.
// A create is step 1 followed by step 5.
const WSL_WRITER_SCRIPT = String.raw`
const fs=require("fs"),path=require("path"),os=require("os"),crypto=require("crypto");
const done=(o)=>{process.stdout.write(JSON.stringify(o));process.exit(o.ok?0:1);};
const sha=(b)=>crypto.createHash("sha256").update(b).digest("hex");
let raw="";
process.stdin.setEncoding("utf8");
process.stdin.on("data",(d)=>{raw+=d;});
process.stdin.on("end",()=>{
  let tmp=null,held=null,dst=null;
  const dropTmp=()=>{if(tmp){try{fs.unlinkSync(tmp);}catch(_){}tmp=null;}};
  const putBack=(error)=>{
    dropTmp();
    if(!held)return done({ok:false,error});
    try{fs.linkSync(held,dst);}
    catch(_){
      try{fs.copyFileSync(held,dst,fs.constants.COPYFILE_EXCL);}
      catch(_2){return done({ok:false,error:error+"; original-preserved-at "+held});}
    }
    try{fs.unlinkSync(held);}catch(_){}
    done({ok:false,error});
  };
  try{
    const req=JSON.parse(raw);
    const segs=String(req.rel||"").split("/");
    if(segs.some((s)=>!s||s==="."||s===".."||/[\\\0]/.test(s)))return done({ok:false,error:"unsafe-path"});
    const home=fs.realpathSync(os.homedir());
    let dir=home;
    for(const seg of segs.slice(0,-1)){
      dir=path.join(dir,seg);
      let st=null;
      try{st=fs.lstatSync(dir);}catch(e){if(e.code!=="ENOENT")throw e;}
      if(!st){fs.mkdirSync(dir,{mode:0o700});continue;}
      if(st.isSymbolicLink()||!st.isDirectory())return done({ok:false,error:"symlink-or-non-directory-parent"});
    }
    if(fs.realpathSync(dir)!==dir)return done({ok:false,error:"redirected-parent"});
    dst=path.join(dir,segs[segs.length-1]);
    let cur=null;
    try{cur=fs.lstatSync(dst);}catch(e){if(e.code!=="ENOENT")throw e;}
    if(cur&&(cur.isSymbolicLink()||!cur.isFile()))return done({ok:false,error:"symlink-or-non-regular-destination"});
    if(req.action==="create"&&cur)return done({ok:false,error:"destination-exists"});
    if(req.action!=="create"&&!cur)return done({ok:false,error:"destination-missing"});
    if(cur&&!req.expectSha)return done({ok:false,error:"missing-expected-hash"});
    const buf=Buffer.from(String(req.b64||""),"base64");
    const rand=process.pid+"."+crypto.randomBytes(6).toString("hex");
    tmp=path.join(dir,".hm-dotfiles."+rand+".tmp");
    const fd=fs.openSync(tmp,"wx",cur?(cur.mode&0o777):(req.exec?0o700:0o600));
    try{let off=0;while(off<buf.length)off+=fs.writeSync(fd,buf,off);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    let backupPath=null;
    if(cur){
      const aside=path.join(dir,".hm-dotfiles."+rand+".orig");
      fs.renameSync(dst,aside);
      held=aside;
      const st=fs.lstatSync(aside);
      if(st.isSymbolicLink()||!st.isFile())return putBack("changed-since-probe");
      const orig=fs.readFileSync(aside);
      if(sha(orig)!==req.expectSha)return putBack("changed-since-probe");
      const stamp=String(req.stamp||Date.now()).replace(/[^0-9A-Za-z_-]/g,"")||"backup";
      let bdir=home;
      for(const seg of [".local","state","harness-mgr","dotfiles-wsl-backups",stamp,...segs.slice(0,-1)]){
        bdir=path.join(bdir,seg);
        let bst=null;
        try{bst=fs.lstatSync(bdir);}catch(e){if(e.code!=="ENOENT")throw e;}
        if(!bst){fs.mkdirSync(bdir,{mode:0o700});continue;}
        if(bst.isSymbolicLink()||!bst.isDirectory())return putBack("redirected-backup-dir");
      }
      if(fs.realpathSync(bdir)!==bdir)return putBack("redirected-backup-dir");
      backupPath=path.join(bdir,segs[segs.length-1]);
      let bfd;
      try{bfd=fs.openSync(backupPath,"wx",0o600);}
      catch(e){return putBack(e.code==="EEXIST"?"backup-exists":String(e.code||e.message));}
      try{let off=0;while(off<orig.length)off+=fs.writeSync(bfd,orig,off);fs.fsyncSync(bfd);}finally{fs.closeSync(bfd);}
      if(sha(fs.readFileSync(backupPath))!==req.expectSha||sha(fs.readFileSync(aside))!==req.expectSha){
        try{fs.unlinkSync(backupPath);}catch(_){}
        return putBack("changed-during-backup");
      }
    }
    try{fs.linkSync(tmp,dst);}catch(e){return putBack(e.code==="EEXIST"?"destination-recreated":String(e.code||e.message));}
    dropTmp();
    if(held){try{fs.unlinkSync(held);}catch(_){}held=null;}
    done({ok:true,backupPath});
  }catch(e){
    putBack(String((e&&e.code)||(e&&e.message)||e));
  }
});
`;

/**
 * Build a read-only Linux probe command that inspects ONLY allowlisted non-secret dotfiles under
 * `$HOME` inside a WSL distro: the `PORTABLE_FILE_SPECS` files and every file below the
 * `PORTABLE_DIR_SPECS` directories (hooks, skills, themes, ...). It prints JSON
 * `{ home, files, statuses, dirs }`: one explicit status per path (`missing`, `ok`, `oversized`,
 * `binary`, `unreadable`, `symlink`), one walk status per directory, and base64 content for `ok`
 * files, bounded per file (`MAX_DOTFILE_BYTES`) and in total (`WSL_PROBE_TOTAL_BYTES`).
 *
 * @returns {string}
 */
export function buildWslDotfilesProbeScript() {
  /** @param {{ repoRel: string, wslRel: string | null, category: string }} s */
  const toProbeSpec = (s) => ({ repoKey: s.repoRel, wslRel: s.wslRel, category: s.category });
  const allowlistedFiles = PORTABLE_FILE_SPECS.filter((s) => Boolean(s.wslRel)).map(toProbeSpec);
  const allowlistedDirs = PORTABLE_DIR_SPECS.filter((s) => Boolean(s.wslRel)).map(toProbeSpec);
  const script = WSL_PROBE_SCRIPT_TEMPLATE.replace('__SPECS__', () => JSON.stringify(allowlistedFiles))
    .replace('__DIRS__', () => JSON.stringify(allowlistedDirs))
    .replace('__SKIPDIRS__', () => JSON.stringify([...EXCLUDED_DIR_SEGMENTS]))
    .replace('__SKIPNAMES__', () => JSON.stringify([...WSL_PROBE_PROTECTED_BASENAMES]))
    .replace('__BEGIN__', WSL_PROBE_BEGIN)
    .replace('__END__', WSL_PROBE_END)
    .replace(/__MAX__/g, String(MAX_DOTFILE_BYTES))
    .replace(/__TOTAL__/g, String(WSL_PROBE_TOTAL_BYTES))
    .replace(/__DEPTH__/g, String(MAX_DIR_DEPTH))
    .replace(/__ENTRIES__/g, String(MAX_DIR_ENTRIES));
  return `node -e ${shellSingleQuote(script)}`;
}

/**
 * Build the fixed WSL writer command. It carries no path and no content: both arrive on stdin.
 *
 * @returns {string}
 */
export function buildWslDotfilesWriterScript() {
  return `node -e ${shellSingleQuote(WSL_WRITER_SCRIPT)}`;
}

/**
 * Spawn a command (`shell: false`) and stream `input` to its stdin, with bounded output, timeout and abort.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {string} input
 * @param {{ timeoutMs?: number, signal?: AbortSignal | null }} [opts]
 * @returns {Promise<{ code: number, stdout: string, stderr: string, error: string | null }>}
 * @feature subprocess
 * @boundary Spawns a command with shell: false, streams input over stdin, and enforces output, timeout, and abort limits.
 */
function execWithStdin(cmd, args, input, opts = {}) {
  return new Promise((resolve) => {
    const signal = opts.signal || null;
    if (signal?.aborted) {
      resolve({ code: -1, stdout: '', stderr: '', error: 'aborted' });
      return;
    }
    /** @type {any[]} */
    const outChunks = [];
    /** @type {any[]} */
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let settled = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    /** @type {any} */
    let child = null;

    /** @param {{ code: number, stdout: string, stderr: string, error: string | null }} result */
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(result);
    };
    const kill = () => {
      try {
        child?.kill();
      } catch {
        // best-effort: the child already exited; the abort/timeout result is reported either way
      }
    };
    function onAbort() {
      kill();
      finish({ code: -1, stdout: '', stderr: '', error: 'aborted' });
    }

    try {
      child = spawn(cmd, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      finish({ code: -1, stdout: '', stderr: '', error: err?.message || String(err) });
      return;
    }
    timer = setTimeout(() => {
      kill();
      finish({ code: -1, stdout: '', stderr: '', error: 'timed out' });
    }, opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 15_000);
    signal?.addEventListener?.('abort', onAbort, { once: true });

    child.stdout?.on('data', (/** @type {Buffer} */ d) => {
      if (outLen < 65536) outChunks.push(d);
      outLen += d.length;
    });
    child.stderr?.on('data', (/** @type {Buffer} */ d) => {
      if (errLen < 65536) errChunks.push(d);
      errLen += d.length;
    });
    child.on('error', (err) => finish({ code: -1, stdout: '', stderr: '', error: err?.message || String(err) }));
    child.on('close', (code) =>
      finish({
        code: typeof code === 'number' ? code : -1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        error: null,
      })
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

/**
 * Write one file inside a WSL distro through the fixed stdin-fed writer (resolved absolute `wsl.exe`, `shell: false`).
 *
 * @param {string} distroName
 * @param {{ rel: string, action: 'create' | 'update', content: string, expectSha: string | null, stamp: string }} request
 * @param {{ signal?: AbortSignal | null, wslExecWithStdin?: Function, systemRootFs?: any }} [opts]
 * @returns {Promise<{ ok: boolean, backupPath: string | null, error?: string }>}
 */
async function writeWslDotfile(distroName, request, opts = {}) {
  const runner = typeof opts.wslExecWithStdin === 'function' ? opts.wslExecWithStdin : execWithStdin;
  const wslExe = resolveWslExePath(opts);
  if (!wslExe) return { ok: false, backupPath: null, error: WSL_EXE_UNRESOLVED };
  const payload = JSON.stringify({
    rel: request.rel,
    action: request.action,
    b64: Buffer.from(request.content, 'utf8').toString('base64'),
    expectSha: request.expectSha,
    stamp: request.stamp,
    // A created hook/script keeps the owner execute bit; an update keeps the mode of the file it replaces.
    exec: SCRIPT_LIKE_EXT_RE.test(request.rel) || request.content.startsWith('#!'),
  });
  const res = await runner(
    wslExe,
    ['-d', distroName, '--', 'bash', '-lc', buildWslDotfilesWriterScript()],
    payload,
    { timeoutMs: 15_000, signal: opts.signal || null }
  );
  let parsed = null;
  try {
    const stdout = String(res?.stdout || '');
    parsed = JSON.parse(stdout.slice(stdout.lastIndexOf('{"ok"')));
  } catch (err) {
    // Unframed or truncated output is reported as a failed write below; nothing else is expected here.
    if (!(err instanceof SyntaxError)) throw err;
  }
  if (!res || res.code !== 0 || !parsed || parsed.ok !== true) {
    const detail = parsed?.error || res?.error || String(res?.stderr || '').trim() || 'WSL write failed';
    return { ok: false, backupPath: null, error: cleanWslError(detail) };
  }
  return { ok: true, backupPath: typeof parsed.backupPath === 'string' ? parsed.backupPath : null };
}

/** @param {unknown} detail @returns {string} */
function cleanWslError(detail) {
  return redactSensitiveOutput(String(detail ?? '')).replace(/\s+/g, ' ').trim().slice(0, 300) || 'WSL command failed';
}

/**
 * Probe allowlisted dotfiles inside a single WSL distro using the resolved absolute `wsl.exe` (`shell: false`).
 * The stdout bound is explicit (`WSL_PROBE_STDOUT_BYTES`), so large rules files are never cut by the
 * default 64 KiB capture limit; anything the bound still cuts fails JSON parsing and is reported as an error.
 *
 * @param {string} distroName
 * @param {{ signal?: AbortSignal | null, wslAdapter?: any, wslExec?: Function, systemRootFs?: any }} [opts]
 * @returns {Promise<{ ok: boolean, home?: string, files: Record<string, { wslRel: string, sha256: string, rawSha256: string | null, text: string }>, statuses: Record<string, string>, dirs?: Record<string, string>, error?: string }>}
 * @feature wsl-probe
 * @boundary Runs a read-only dotfile probe inside one WSL distro through the resolved wsl.exe with shell: false.
 */
async function probeWslDistroDotfiles(distroName, opts = {}) {
  /** @type {any} */
  let parsed;
  if (opts.wslAdapter && typeof opts.wslAdapter.probeDistro === 'function') {
    parsed = await opts.wslAdapter.probeDistro(distroName, opts);
    if (!parsed || parsed.ok === false) {
      return { ok: false, files: {}, statuses: {}, error: cleanWslError(parsed?.error || 'WSL probe failed') };
    }
  } else {
    const runner = typeof opts.wslExec === 'function' ? opts.wslExec : execCapture;
    const wslExe = resolveWslExePath(opts);
    if (!wslExe) return { ok: false, files: {}, statuses: {}, dirs: {}, error: WSL_EXE_UNRESOLVED };
    const res = await runner(wslExe, ['-d', distroName, '--', 'bash', '-lc', buildWslDotfilesProbeScript()], {
      timeoutMs: 20_000,
      signal: opts.signal || null,
      maxStdoutBytes: WSL_PROBE_STDOUT_BYTES,
      maxCombinedBytes: WSL_PROBE_STDOUT_BYTES + 65536,
    });
    if (!res || res.code !== 0) {
      return {
        ok: false,
        files: {},
        statuses: {},
        error: cleanWslError(res?.stderr || res?.error || 'WSL probe failed'),
      };
    }
    try {
      const stdout = String(res.stdout || '');
      const begin = stdout.lastIndexOf(WSL_PROBE_BEGIN);
      const end = stdout.lastIndexOf(WSL_PROBE_END);
      parsed = JSON.parse(begin !== -1 && end > begin ? stdout.slice(begin + WSL_PROBE_BEGIN.length, end) : stdout);
    } catch {
      return { ok: false, files: {}, statuses: {}, error: 'WSL probe output was truncated or is not valid JSON.' };
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, files: {}, statuses: {}, error: 'WSL probe returned no result.' };
  }

  const home = typeof parsed.home === 'string' ? parsed.home : '';
  const rawFiles = parsed.files && typeof parsed.files === 'object' ? parsed.files : {};
  const rawStatuses = parsed.statuses && typeof parsed.statuses === 'object' ? parsed.statuses : {};
  /** @type {Record<string, string>} */
  const statuses = {};
  for (const [repoKey, status] of Object.entries(rawStatuses)) {
    statuses[repoKey] = WSL_PROBE_STATUSES.has(String(status)) ? String(status) : 'unreadable';
  }
  /** @type {Record<string, { wslRel: string, sha256: string, rawSha256: string | null, text: string }>} */
  const safeFiles = {};
  for (const [repoKey, info] of Object.entries(rawFiles)) {
    if (!info || typeof info !== 'object') continue;
    const rec = /** @type {any} */ (info);
    const wslRel = String(rec.wslRel || '');
    if (!isSafeRelativePath(wslRel) || wslRel.includes('\\') || isExcludedDotfilePath(wslRel)) {
      statuses[repoKey] = 'unreadable';
      continue;
    }
    const rawText =
      typeof rec.b64 === 'string' ? Buffer.from(rec.b64, 'base64').toString('utf8') : typeof rec.text === 'string' ? rec.text : '';
    const { content, refused } = redactDotfileContent(rawText, repoKey, { homeDir: home || '/home' });
    if (refused) {
      statuses[repoKey] = 'unreadable';
      continue;
    }
    statuses[repoKey] = 'ok';
    safeFiles[repoKey] = {
      wslRel,
      sha256: sha256Hex(content),
      rawSha256: typeof rec.b64 === 'string' && typeof rec.sha256 === 'string' ? rec.sha256 : null,
      text: content,
    };
  }
  /** @type {Record<string, string>} */
  const dirs = {};
  if (parsed.dirs && typeof parsed.dirs === 'object') {
    for (const [repoKey, status] of Object.entries(parsed.dirs)) dirs[repoKey] = String(status);
  }
  return { ok: true, home, files: safeFiles, statuses, dirs };
}

/**
 * Read the files of a (dry-run) link result from the source repository, keyed by `repoKey`, so a
 * `link --source --wsl --dry-run` preview can plan the WSL sync against the host contents the link
 * WOULD produce instead of the current host contents. Directory entries (skills) are walked, so a
 * new or replaced skill is previewed with the files of the proposed directory.
 *
 * @param {{ linked?: Array<Record<string, any>>, unchanged?: Array<Record<string, any>> } | null} linkResult
 * @param {Record<string, any>} [opts]
 * @returns {Record<string, string | null>} `null`: a replacement that was not read (aggregate bound).
 */
export function collectProposedHostContents(linkResult, opts = {}) {
  const env = resolveDotfilesEnv(opts);
  /** @type {Record<string, string | null>} */
  const proposed = {};
  let total = 0;
  /** @param {string} repoKey @param {string} absPath */
  const add = (repoKey, absPath) => {
    // Over the bound the key is kept with `null`: the link still replaces this file, so the
    // comparison reports it as skipped instead of previewing the current host content.
    if (total > WSL_HOST_TOTAL_BYTES) {
      proposed[repoKey] = null;
      return;
    }
    const read = readSafeTextFile(absPath, { fsOps: env.fsOps, allowSymlink: false });
    if (read.ok === false) return;
    total += read.sizeBytes;
    proposed[repoKey] = total <= WSL_HOST_TOTAL_BYTES ? read.text : null;
  };
  for (const item of [...(linkResult?.linked || []), ...(linkResult?.unchanged || [])]) {
    if (!item || typeof item.sourcePath !== 'string' || typeof item.repoKey !== 'string') continue;
    if (item.kind === 'file') {
      add(item.repoKey, item.sourcePath);
    } else if (item.kind === 'dir') {
      // A skill directory: its complete proposed inventory, one entry per file (`<repoKey>/<relative path>`).
      const walked = walkSafeDirectory(item.sourcePath, { fsOps: env.fsOps, platform: env.platform });
      for (const f of walked.files) add(`${item.repoKey}/${f.relPath}`, f.absPath);
    }
  }
  return proposed;
}

/**
 * Compare host allowlisted dotfiles against WSL distro `$HOME` dotfiles: the `PORTABLE_FILE_SPECS`
 * files and every file below the `PORTABLE_DIR_SPECS` directories (hooks, skills, themes, ...).
 * Strictly skips stopped WSL2 distros unless `opts.scan === true` (never wakes stopped VMs silently).
 *
 * A file that exists on the host only is `host-only` (creatable in WSL) ONLY when the probe reported
 * `missing` for it; any other probe status (`symlink`, `oversized`, `binary`, `unreadable`, unknown)
 * is reported as `wsl-blocked` and is never written.
 *
 * @param {{
 *   scan?: boolean,
 *   distro?: string | null,
 *   signal?: AbortSignal | null,
 *   proposedHostFiles?: Record<string, string | null> | null,
 *   wslAdapter?: {
 *     listDistros?: (opts?: any) => Promise<{ available: boolean, distros: Array<{ name: string, state: string, version?: string, isDefault?: boolean }>, error?: string | null }>,
 *     probeDistro?: (distroName: string, opts?: any) => Promise<any>,
 *     backupFile?: (distroName: string, wslRel: string, opts?: any) => Promise<{ ok: boolean, backupPath?: string, error?: string }>,
 *     writeFile?: (distroName: string, wslRel: string, content: string, opts?: any) => Promise<{ ok: boolean, error?: string }>,
 *   },
 * } & Record<string, any>} [opts]
 */
export async function compareWslDotfiles(opts = {}) {
  return (await compareWslDotfilesDetailed(opts)).comparison;
}

/**
 * `compareWslDotfiles` plus the redacted host contents the sync writes (kept out of the public result).
 *
 * @param {Record<string, any>} [opts]
 * @returns {Promise<{ comparison: Record<string, any>, hostFiles: Record<string, { hostPath: string, wslRel: string, sha256: string, text: string, redacted: boolean }> }>}
 */
async function compareWslDotfilesDetailed(opts = {}) {
  const env = resolveDotfilesEnv(opts);
  const allowWake = Boolean(opts.scan);
  const filterDistro = typeof opts.distro === 'string' && opts.distro.trim() ? opts.distro.trim().toLowerCase() : null;
  /** @type {Record<string, { hostPath: string, wslRel: string, sha256: string, text: string, redacted: boolean }>} */
  const hostFiles = {};

  const listFn =
    opts.wslAdapter && typeof opts.wslAdapter.listDistros === 'function'
      ? opts.wslAdapter.listDistros
      : (/** @type {any} */ listOpts) => listWslDistrosResolved({ ...opts, ...listOpts });

  if (!opts.wslAdapter && !env.isWin) {
    return {
      comparison: { available: false, reason: 'WSL dotfile parity requires a Windows host.', distros: [] },
      hostFiles,
    };
  }

  const listed = await listFn({ signal: opts.signal || null });
  if (!listed || !listed.available) {
    return {
      comparison: { available: false, reason: listed?.error || 'WSL unavailable', distros: [] },
      hostFiles,
    };
  }

  // Prepare redacted host snapshot for allowlisted WSL-comparable files
  const approvedRoots = getApprovedReferentRoots(env, opts);
  const proposed =
    opts.proposedHostFiles && typeof opts.proposedHostFiles === 'object' ? opts.proposedHostFiles : null;
  // The redacted host contents are kept in memory for every distro comparison: bound them in
  // aggregate (`WSL_HOST_TOTAL_BYTES`), as the probe bounds the WSL side. A file over the bound is
  // not retained and is reported in `hostSkipped`, never synced.
  let hostBytes = 0;
  // `maxHostTotalBytes` can only lower the bound.
  const hostCap = Number(opts.maxHostTotalBytes) > 0 ? Math.min(Number(opts.maxHostTotalBytes), WSL_HOST_TOTAL_BYTES) : WSL_HOST_TOTAL_BYTES;
  /** @type {Array<{ repoKey: string, wslRel: string, reason: string }>} */
  const hostSkipped = [];
  /** @param {string} repoKey @param {{ hostPath: string, wslRel: string, sha256: string, text: string, redacted: boolean }} rec */
  const retain = (repoKey, rec) => {
    const size = Buffer.byteLength(rec.text, 'utf8');
    if (hostBytes + size > hostCap) {
      hostSkipped.push({ repoKey, wslRel: rec.wslRel, reason: 'host-total-size-cap' });
      return;
    }
    hostBytes += size;
    hostFiles[repoKey] = rec;
  };
  for (const spec of PORTABLE_FILE_SPECS) {
    if (!spec.wslRel) continue;
    const hostPath = spec.resolveHostPath(env);
    if (!isWithinHostRoots(hostPath, env) || isExcludedDotfilePath(hostPath)) continue;
    let rawText;
    if (proposed && proposed[spec.repoRel] === null) {
      hostSkipped.push({ repoKey: spec.repoRel, wslRel: spec.wslRel, reason: 'proposed-total-size-cap' });
      continue;
    }
    if (proposed && typeof proposed[spec.repoRel] === 'string') {
      rawText = proposed[spec.repoRel];
    } else {
      const read = readHostDotfile(hostPath, env, approvedRoots);
      if (!read.ok) continue;
      rawText = read.text;
    }
    const { content, redacted, refused } = redactDotfileContent(rawText, spec.repoRel, { homeDir: env.homeDir });
    if (refused || detectPlaintextSecrets(content, spec.repoRel)) continue;
    retain(spec.repoRel, { hostPath, wslRel: spec.wslRel, sha256: sha256Hex(content), text: content, redacted: Boolean(redacted) });
  }

  // Files below the allowlisted directories (`PORTABLE_DIR_SPECS`: hooks, skills, themes, ...), one
  // entry per file under `<spec.repoRel>/<relative path>`, the key the WSL probe uses for the same file.
  const dirSpecs = PORTABLE_DIR_SPECS.filter((spec) => Boolean(spec.wslRel));
  /** @param {string} repoKey @param {string} hostPath @param {string} wslRel @param {string} rawText */
  const addHostFile = (repoKey, hostPath, wslRel, rawText) => {
    if (hostFiles[repoKey] || isExcludedDotfilePath(wslRel)) return;
    const { content, redacted, refused } = redactDotfileContent(rawText, repoKey, { homeDir: env.homeDir });
    if (refused || detectPlaintextSecrets(content, repoKey)) return;
    retain(repoKey, { hostPath, wslRel, sha256: sha256Hex(content), text: content, redacted: Boolean(redacted) });
  };
  const proposedKeys = Object.keys(proposed || {});
  for (const entry of discoverHostDotfiles(opts).entries) {
    if (!entry.wslRel || !dirSpecs.some((spec) => entry.repoKey.startsWith(`${spec.repoRel}/`))) continue;
    if (entry.kind === 'file') {
      if (proposed && Object.hasOwn(proposed, entry.repoKey)) continue; // added from `proposed` below
      const read = readHostDotfile(entry.hostPath, env, approvedRoots);
      if (read.ok) addHostFile(entry.repoKey, entry.hostPath, entry.wslRel, read.text);
      continue;
    }
    // The link would replace this directory: its proposed inventory (added below) is the whole
    // content, so files of the current host directory are not previewed.
    if (proposedKeys.some((k) => k.startsWith(`${entry.repoKey}/`))) continue;
    // A skill directory (possibly an hm-managed link): walk its verified physical referent.
    const referent = resolveApprovedReferent(entry.hostPath, env, approvedRoots);
    if (referent.ok === false) continue;
    const walked = walkSafeDirectory(referent.realPath, { fsOps: env.fsOps, platform: env.platform });
    for (const f of walked.files) {
      const read = readSafeTextFile(f.absPath, { fsOps: env.fsOps, allowSymlink: false });
      if (hostBytes >= hostCap) break;
      if (read.ok) {
        addHostFile(`${entry.repoKey}/${f.relPath}`, path.join(entry.hostPath, ...f.relPath.split('/')), `${entry.wslRel}/${f.relPath}`, read.text);
      }
    }
  }
  for (const [repoKey, rawText] of Object.entries(proposed || {})) {
    if ((typeof rawText !== 'string' && rawText !== null) || hostFiles[repoKey]) continue;
    const spec = dirSpecs.find((s) => repoKey.startsWith(`${s.repoRel}/`));
    if (!spec || !spec.wslRel) continue;
    const rel = repoKey.slice(spec.repoRel.length + 1);
    if (!isSafeRelativePath(rel) || rel.includes('\\')) continue;
    if (rawText === null) {
      hostSkipped.push({ repoKey, wslRel: `${spec.wslRel}/${rel}`, reason: 'proposed-total-size-cap' });
      continue;
    }
    const hostPath = path.join(spec.resolveHostDir(env), ...rel.split('/'));
    if (!isWithinHostRoots(hostPath, env) || isExcludedDotfilePath(hostPath)) continue;
    addHostFile(repoKey, hostPath, `${spec.wslRel}/${rel}`, rawText);
  }

  /**
   * Probe status of a path the host has and the probe returned no content for. A file below an
   * allowlisted directory is `missing` only when that directory walk was complete and no ancestor
   * was reported (symlink, unreadable, ...).
   *
   * @param {string} repoKey
   * @param {Record<string, string>} statuses
   * @param {Record<string, string>} dirStatuses
   * @returns {string}
   */
  const wslStatusFor = (repoKey, statuses, dirStatuses) => {
    if (WSL_PROBE_STATUSES.has(statuses[repoKey])) return statuses[repoKey];
    const spec = dirSpecs.find((s) => repoKey.startsWith(`${s.repoRel}/`));
    if (!spec) return 'unknown';
    const dirStatus = dirStatuses[spec.repoRel];
    if (dirStatus === 'missing') return 'missing';
    if (dirStatus !== 'ok') return WSL_PROBE_STATUSES.has(dirStatus) ? dirStatus : 'unknown';
    const segs = repoKey.slice(spec.repoRel.length + 1).split('/');
    for (let i = 1; i < segs.length; i += 1) {
      const ancestor = statuses[`${spec.repoRel}/${segs.slice(0, i).join('/')}`];
      if (ancestor) return WSL_PROBE_STATUSES.has(ancestor) && ancestor !== 'ok' && ancestor !== 'missing' ? ancestor : 'unreadable';
    }
    return 'missing';
  };

  const emptySummary = () => ({ inSync: 0, hostOnly: 0, wslOnly: 0, different: 0, blocked: 0 });
  const results = [];
  for (const d of listed.distros || []) {
    if (filterDistro && String(d.name || '').toLowerCase() !== filterDistro) continue;
    const isRunning = typeof d.running === 'boolean' ? d.running : String(d.state || '').toLowerCase() === 'running';
    if (!isRunning && !allowWake) {
      results.push({
        distro: d.name,
        state: d.state,
        version: d.version || '',
        isDefault: Boolean(d.isDefault),
        scanned: false,
        skippedReason: 'stopped',
        entries: [],
        summary: emptySummary(),
      });
      continue;
    }

    let probe;
    try {
      probe = await probeWslDistroDotfiles(d.name, opts);
    } catch (err) {
      probe = { ok: false, files: {}, statuses: {}, dirs: {}, error: cleanWslError(err?.message || err) };
    }
    if (!probe.ok) {
      results.push({
        distro: d.name,
        state: d.state,
        version: d.version || '',
        isDefault: Boolean(d.isDefault),
        scanned: false,
        skippedReason: 'probe-failed',
        error: probe.error || 'WSL probe failed',
        entries: [],
        summary: emptySummary(),
      });
      continue;
    }

    const wslFiles = probe.files || {};
    const statuses = probe.statuses || {};
    const allKeys = [...new Set([...Object.keys(hostFiles), ...Object.keys(wslFiles)])].sort();
    const entries = [];

    for (const repoKey of allKeys) {
      const h = hostFiles[repoKey] || null;
      const w = wslFiles[repoKey] || null;
      if (h && w) {
        const wHash = w.sha256;
        if (h.sha256 === wHash) {
          entries.push({
            repoKey,
            wslRel: h.wslRel,
            hostPath: h.hostPath,
            status: 'in-sync',
            wslStatus: 'ok',
            hostHash: h.sha256,
            wslHash: wHash,
            diffLines: [],
          });
        } else {
          const diffObj = computeLineDiff(w.text, h.text, {
            leftLabel: `wsl:${d.name}:~/${h.wslRel}`,
            rightLabel: `host:${repoKey}`,
          });
          const diffLines = renderUnifiedDiff(diffObj, { color: false });
          entries.push({
            repoKey,
            wslRel: h.wslRel,
            hostPath: h.hostPath,
            status: 'different',
            wslStatus: 'ok',
            wslRawSha256: w.rawSha256 || null,
            hostHash: h.sha256,
            wslHash: wHash,
            diffLines,
          });
        }
      } else if (h && !w) {
        const wslStatus = wslStatusFor(repoKey, statuses, probe.dirs || {});
        entries.push({
          repoKey,
          wslRel: h.wslRel,
          hostPath: h.hostPath,
          // Creation is permitted ONLY when the probe positively reported ENOENT for this path.
          status: wslStatus === 'missing' ? 'host-only' : 'wsl-blocked',
          wslStatus,
          hostHash: h.sha256,
          wslHash: null,
          diffLines: [],
        });
      } else if (!h && w) {
        entries.push({
          repoKey,
          wslRel: w.wslRel,
          hostPath: null,
          status: 'wsl-only',
          wslStatus: 'ok',
          hostHash: null,
          wslHash: w.sha256,
          diffLines: [],
        });
      }
    }

    results.push({
      distro: d.name,
      state: d.state,
      version: d.version || '',
      isDefault: Boolean(d.isDefault),
      scanned: true,
      skippedReason: null,
      entries,
      summary: {
        inSync: entries.filter((e) => e.status === 'in-sync').length,
        hostOnly: entries.filter((e) => e.status === 'host-only').length,
        wslOnly: entries.filter((e) => e.status === 'wsl-only').length,
        different: entries.filter((e) => e.status === 'different').length,
        blocked: entries.filter((e) => e.status === 'wsl-blocked').length,
      },
    });
  }

  return {
    comparison: {
      available: true,
      reason: null,
      distros: results,
      hostSkipped,
    },
    hostFiles,
  };
}

/**
 * Sync allowlisted, redacted host dotfiles into running (or `--scan`) WSL distros.
 *
 * Host files are never mutated here, so the mandatory pre-mutation backup is taken where the
 * mutation happens: before a differing WSL file is overwritten, the ORIGINAL WSL content is copied
 * to `~/.local/state/harness-mgr/dotfiles-wsl-backups/<stamp>/` inside the distro and verified, and
 * the overwrite is refused when that backup fails. A probe failure on a running/selected distro is a
 * sync failure (`ok: false`); stopped distros stay skips.
 *
 * @param {{
 *   dryRun?: boolean,
 *   scan?: boolean,
 *   distro?: string | null,
 *   proposedHostFiles?: Record<string, string | null> | null,
 *   wslAdapter?: any,
 *   signal?: AbortSignal | null,
 * } & Record<string, any>} [opts]
 * @feature config-writes
 * @boundary Writes allowlisted, redacted host dotfiles into WSL distros, backing up replaced files inside the distro; never mutates host files.
 */
export async function syncWslDotfiles(opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const { comparison, hostFiles } = await compareWslDotfilesDetailed(opts);

  if (!comparison.available) {
    return {
      ok: false,
      code: 'WSL_UNAVAILABLE',
      error: comparison.reason || 'WSL unavailable',
      dryRun,
      synced: [],
      skipped: [],
      skippedDistros: [],
      errors: [],
      wslBackups: [],
      backupSnapshotId: null,
    };
  }

  /** @type {Array<{ distro: string, repoKey?: string, error: string }>} */
  const errors = [];
  const skippedDistros = [];
  for (const d of comparison.distros) {
    if (d.scanned) continue;
    if (d.skippedReason === 'probe-failed') {
      errors.push({ distro: d.distro, error: `WSL probe failed: ${d.error || 'unknown error'}` });
    } else {
      skippedDistros.push({ distro: d.distro, state: d.state, reason: d.skippedReason });
    }
  }
  const selected = typeof opts.distro === 'string' && opts.distro.trim() ? opts.distro.trim() : null;
  if (selected && comparison.distros.length === 0) {
    errors.push({ distro: selected, error: 'Selected WSL distro was not found.' });
  }

  /** @type {Array<{ distro: string, repoKey: string, wslRel: string, action: 'create-in-wsl' | 'update-in-wsl', content: string, expectSha: string | null, diffLines: string[] }>} */
  const planned = [];
  const skipped = [];

  for (const d of comparison.distros) {
    if (!d.scanned) continue;
    for (const hs of comparison.hostSkipped || []) {
      skipped.push({ distro: d.distro, repoKey: hs.repoKey, wslRel: hs.wslRel, reason: hs.reason });
    }
    for (const e of d.entries) {
      if (e.status === 'wsl-blocked') {
        skipped.push({ distro: d.distro, repoKey: e.repoKey, wslRel: e.wslRel, reason: `wsl-${e.wslStatus}` });
        continue;
      }
      if (e.status !== 'host-only' && e.status !== 'different') continue;
      const host = hostFiles[e.repoKey];
      if (!host) continue;
      // Redaction changed the host content (`"[REDACTED]"` placeholders, `~` home paths): writing it
      // would replace a live WSL config with placeholders. The comparison still shows the diff.
      if (host.redacted) {
        skipped.push({ distro: d.distro, repoKey: e.repoKey, wslRel: e.wslRel, reason: 'host-redacted' });
        continue;
      }
      planned.push({
        distro: d.distro,
        repoKey: e.repoKey,
        wslRel: e.wslRel,
        action: e.status === 'host-only' ? 'create-in-wsl' : 'update-in-wsl',
        content: host.text,
        expectSha: e.wslRawSha256 || null,
        diffLines: e.diffLines || [],
      });
    }
  }

  const failure = () => ({
    ok: errors.length === 0,
    code: errors.length > 0 ? 'PARTIAL_FAILURE' : null,
    error: errors.length > 0 ? `${errors.length} WSL dotfile sync step(s) failed: ${errors[0].error}` : null,
  });

  if (dryRun) {
    return {
      ...failure(),
      dryRun: true,
      synced: planned.map((p) => ({
        distro: p.distro,
        repoKey: p.repoKey,
        wslRel: p.wslRel,
        action: p.action,
        diffLines: p.diffLines,
      })),
      skipped,
      skippedDistros,
      errors,
      wslBackups: [],
      backupSnapshotId: null,
    };
  }

  const synced = [];
  const wslBackups = [];
  const stamp = new Date().toISOString().replace(/[^0-9A-Za-z]/g, '-');
  const adapter = opts.wslAdapter && typeof opts.wslAdapter.writeFile === 'function' ? opts.wslAdapter : null;

  for (const item of planned) {
    if (!isSafeRelativePath(item.wslRel) || item.wslRel.includes('\\') || isExcludedDotfilePath(item.wslRel)) {
      errors.push({ distro: item.distro, repoKey: item.repoKey, error: 'Excluded or unsafe WSL path' });
      continue;
    }
    const isUpdate = item.action === 'update-in-wsl';
    let backupPath = null;

    if (adapter) {
      if (isUpdate) {
        // Refuse the overwrite unless the adapter confirms it captured the original WSL file first.
        const bk =
          typeof adapter.backupFile === 'function'
            ? await adapter.backupFile(item.distro, item.wslRel, { ...opts, stamp, expectedRawSha256: item.expectSha })
            : null;
        if (!bk || !bk.ok) {
          errors.push({
            distro: item.distro,
            repoKey: item.repoKey,
            error: `Refused to overwrite WSL file: backup of the original failed (${cleanWslError(bk?.error || 'no WSL backup available')})`,
          });
          continue;
        }
        backupPath = typeof bk.backupPath === 'string' ? bk.backupPath : null;
      }
      const wr = await adapter.writeFile(item.distro, item.wslRel, item.content, {
        ...opts,
        action: isUpdate ? 'update' : 'create',
        expectedRawSha256: item.expectSha,
      });
      if (!wr || !wr.ok) {
        errors.push({ distro: item.distro, repoKey: item.repoKey, error: cleanWslError(wr?.error || 'WSL write failed') });
        continue;
      }
    } else {
      const wr = await writeWslDotfile(
        item.distro,
        {
          rel: item.wslRel,
          action: isUpdate ? 'update' : 'create',
          content: item.content,
          expectSha: item.expectSha,
          stamp,
        },
        opts
      );
      if (!wr.ok) {
        errors.push({ distro: item.distro, repoKey: item.repoKey, error: wr.error || 'WSL write failed' });
        continue;
      }
      if (isUpdate && !wr.backupPath) {
        errors.push({ distro: item.distro, repoKey: item.repoKey, error: 'WSL writer did not confirm a backup of the original file.' });
        continue;
      }
      backupPath = wr.backupPath;
    }

    if (backupPath) wslBackups.push({ distro: item.distro, repoKey: item.repoKey, wslRel: item.wslRel, backupPath });
    synced.push({
      distro: item.distro,
      repoKey: item.repoKey,
      wslRel: item.wslRel,
      action: item.action,
      wslBackupPath: backupPath,
    });
  }

  return {
    ...failure(),
    dryRun: false,
    synced,
    skipped,
    skippedDistros,
    errors,
    wslBackups,
    backupSnapshotId: null,
  };
}

const PROTECT_BEGIN = '# >>> hm dotfiles protect >>>';
const PROTECT_END = '# <<< hm dotfiles protect <<<';
const PROTECT_HOOK_MARKER = '# hm-dotfiles-protect-hook';
const PROTECT_GITIGNORE_BLOCK = [
  PROTECT_BEGIN,
  '# Managed by `hm dotfiles protect`: keep credentials and machine state out of this repository.',
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.jks',
  '*.keystore',
  '*.kdbx',
  '*.gpg',
  '*.asc',
  '*.ppk',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.ssh/',
  '.gnupg/',
  'id_rsa*',
  'id_ed25519*',
  'id_ecdsa*',
  'auth.json',
  '.credentials.json',
  '*credentials*',
  '*oauth*',
  '*secret*',
  '*token*',
  '*.sqlite',
  '*.sqlite3',
  '*.db',
  '*.db-wal',
  '*.db-shm',
  '*.log',
  '*.jsonl',
  'sessions/',
  'history/',
  'transcripts/',
  PROTECT_END,
].join('\n');
const PROTECT_HOOK_SCRIPT = [
  '#!/bin/sh',
  `${PROTECT_HOOK_MARKER}: written by \`hm dotfiles protect --hook\`.`,
  '# Blocks a commit while the dotfiles source tree holds plaintext secrets.',
  'top=$(git rev-parse --show-toplevel) || exit 1',
  'if ! command -v hm >/dev/null 2>&1; then',
  '  echo "hm dotfiles protect: hm is not on PATH, so the secret check cannot run. Commit blocked." >&2',
  '  echo "Install harness-mgr, or skip the check once with: git commit --no-verify" >&2',
  '  exit 1',
  'fi',
  'exec hm dotfiles status --source "$top" --fail-on-secrets',
  '',
].join('\n');

/**
 * Insert or replace the managed `hm dotfiles protect` block in `.gitignore` text.
 *
 * @param {string} current
 * @returns {string}
 */
function upsertProtectBlock(current) {
  const begin = current.indexOf(PROTECT_BEGIN);
  const end = begin === -1 ? -1 : current.indexOf(PROTECT_END, begin);
  if (begin !== -1 && end !== -1) {
    return current.slice(0, begin) + PROTECT_GITIGNORE_BLOCK + current.slice(end + PROTECT_END.length);
  }
  const sep = !current ? '' : current.endsWith('\n') ? '\n' : '\n\n';
  return `${current}${sep}${PROTECT_GITIGNORE_BLOCK}\n`;
}

/**
 * @param {string} code
 * @param {string} error
 * @param {string} sourceDir
 * @param {boolean} dryRun
 */
function protectFailure(code, error, sourceDir, dryRun) {
  return { ok: false, code, error, sourceDir, dryRun, actions: [] };
}

/**
 * Write a protective `.gitignore` block (credentials, keys, databases, history) into the dotfiles source
 * repository and, with `hook`, a git pre-commit hook that runs `hm dotfiles status --fail-on-secrets`.
 * Never overwrites a pre-commit hook that `hm` did not write. Everything is checked before anything is written.
 *
 * @param {string} sourceDir
 * @param {{ dryRun?: boolean, hook?: boolean } & Record<string, any>} [opts]
 * @feature config-writes
 * @boundary Writes a managed .gitignore block and an optional .git/hooks/pre-commit file inside the dotfiles source repository.
 */
export function protectDotfilesSource(sourceDir, opts = {}) {
  const env = resolveDotfilesEnv(opts);
  const dryRun = Boolean(opts.dryRun);
  if (typeof sourceDir !== 'string' || !sourceDir.trim()) {
    return protectFailure('EINVAL', 'Dotfiles source directory is required.', '', dryRun);
  }
  if (isRemoteOrWslUncPath(sourceDir)) {
    return protectFailure('EACCES', 'Refused remote SMB or WSL UNC path as dotfiles source directory.', sourceDir, dryRun);
  }
  const absSource = path.resolve(sourceDir.trim());
  const rootLst = lstatSafe(absSource, env.fsOps);
  if (!rootLst) return protectFailure('ENOENT', `Dotfiles source directory does not exist: ${absSource}`, absSource, dryRun);
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
    return protectFailure('ENOTDIR', `Dotfiles source path is not a real directory: ${absSource}`, absSource, dryRun);
  }

  /** @type {Array<{ kind: string, path: string, content: string, mode: number, action: string, expectedHash: string | null, mkdir?: string }>} */
  const plan = [];
  const giPath = path.join(absSource, '.gitignore');
  const giLst = lstatSafe(giPath, env.fsOps);
  let current = '';
  let gitignoreHash = null;
  if (giLst) {
    const read = readSafeTextFile(giPath, { fsOps: env.fsOps, allowSymlink: false });
    if (read.ok === false) {
      return protectFailure('EACCES', `Refused to update .gitignore (${read.reason}): ${giPath}`, absSource, dryRun);
    }
    current = read.text;
    gitignoreHash = read.sha256;
  }
  const nextGi = upsertProtectBlock(current);
  plan.push({ kind: 'gitignore', path: giPath, content: nextGi, mode: 0o600, expectedHash: gitignoreHash,
    action: nextGi === current ? 'unchanged' : giLst ? 'update' : 'create' });

  if (opts.hook) {
    const gitDir = path.join(absSource, '.git');
    const gitLst = lstatSafe(gitDir, env.fsOps);
    if (!gitLst || gitLst.isSymbolicLink() || !gitLst.isDirectory()) {
      return protectFailure('ENOGIT', `--hook needs a git repository with a .git directory at the source root: ${absSource}`, absSource, dryRun);
    }
    const hooksDir = path.join(gitDir, 'hooks');
    const hooksLst = lstatSafe(hooksDir, env.fsOps);
    if (hooksLst && (hooksLst.isSymbolicLink() || !hooksLst.isDirectory())) {
      return protectFailure('EACCES', `Refused to write a hook: ${hooksDir} is not a real directory.`, absSource, dryRun);
    }
    // Ask git where it runs hooks (`core.hooksPath` included). A hook anywhere else would never run, and a
    // git that cannot answer (missing, `safe.directory` refusal, bad config) fails closed.
    const gitHooks = captureSubprocessSync('git', ['-C', absSource, 'rev-parse', '--git-path', 'hooks'], {
      timeoutMs: 5000,
      ...(opts.gitEnv ? { env: opts.gitEnv } : {}),
    });
    const gitHooksOut = gitHooks.ok ? gitHooks.stdout.trim() : '';
    if (!gitHooksOut) {
      return protectFailure(
        'EGITCONFIG',
        `git could not report the hooks directory of ${absSource}; no hook was written.`,
        absSource,
        dryRun
      );
    }
    const resolvedHooks = path.resolve(absSource, gitHooksOut);
    const physicalKey = (p) => {
      const key = exactPathKey(resolvePhysicalPath(p, env.fsOps) || path.resolve(p), env);
      return env.platform === 'win32' || env.platform === 'darwin' ? key.toLowerCase() : key;
    };
    if (physicalKey(resolvedHooks) !== physicalKey(hooksDir)) {
      return protectFailure(
        'EHOOKSPATH',
        `Git runs hooks from ${resolvedHooks} (core.hooksPath), so a hook in ${hooksDir} would never run. ` +
          'Add `hm dotfiles status --source <dir> --fail-on-secrets` to the pre-commit hook there yourself.',
        absSource,
        dryRun
      );
    }
    const hookPath = path.join(hooksDir, 'pre-commit');
    let hookAction = 'create';
    let hookHash = null;
    if (lstatSafe(hookPath, env.fsOps)) {
      const read = readSafeTextFile(hookPath, { fsOps: env.fsOps, allowSymlink: false });
      if (read.ok === false || !read.text.includes(PROTECT_HOOK_MARKER)) {
        return protectFailure(
          'EEXIST',
          `A pre-commit hook that hm did not write already exists: ${hookPath}. Add \`hm dotfiles status --source <dir> --fail-on-secrets\` to it yourself.`,
          absSource,
          dryRun
        );
      }
      hookAction = read.text === PROTECT_HOOK_SCRIPT ? 'unchanged' : 'update';
      hookHash = read.sha256;
    }
    plan.push({
      kind: 'pre-commit-hook',
      path: hookPath,
      content: PROTECT_HOOK_SCRIPT,
      mode: 0o700,
      action: hookAction,
      expectedHash: hookHash,
      ...(hooksLst ? {} : { mkdir: hooksDir }),
    });
  }

  const actions = [];
  for (const item of plan) {
    if (!dryRun && item.action !== 'unchanged') {
      if (item.mkdir) env.fsOps.mkdirSync(item.mkdir, { recursive: false, mode: 0o700 });
      try {
        writeFileAtomic(item.path, item.content, {
          mode: item.mode,
          tmpPrefix: '.dotfiles-protect',
          expectedHash: item.expectedHash,
          fsOps: env.fsOps,
          platform: env.platform,
        });
      } catch (err) {
        if (err?.code !== 'ECONFLICT') throw err;
        return { ...protectFailure('ECONFLICT', `File changed before commit: ${item.path}. Retry dotfiles protect.`, absSource, dryRun), actions };
      }
    }
    actions.push({ kind: item.kind, path: item.path, action: item.action });
  }
  return {
    ok: true,
    dryRun,
    sourceDir: absSource,
    actions,
  };
}

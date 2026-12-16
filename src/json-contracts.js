/**
 * Versioned machine-readable JSON schema contracts and runtime validators for
 * Harness Manager (`hm`) CLI `--json` outputs and programmatic ESM API envelopes.
 *
 * Zero runtime dependencies, zero I/O or stdout/stderr side effects on import.
 */

import { validateGuidance } from './guidance-schema.js';
import { validateSkillSizeActionPayload } from './json-contracts-skills.js';
import { validateBackupPayload as validateBackupPayloadImpl, validateUndoPayload as validateUndoPayloadImpl } from './backup-json-contracts.js';
import { validateAgentStatusContract } from './mux/agent-status.js';
import { validateTelemetryCliPayload as validateTelemetryCliPayloadImpl } from './telemetry-schema.js';

/** Current version of the `--json` contracts and API envelopes. */
export const JSON_SCHEMA_VERSION = 1;

/**
 * Canonical CLI `--json` contract metadata keyed by command name.
 * @type {Readonly<Record<string, Readonly<{
 *   command: string,
 *   aliases: readonly string[],
 *   schemaVersion: number,
 *   rootType: 'object' | 'array' | 'object|array',
 *   versionedField: boolean,
 *   summary: string,
 *   variants: readonly string[],
 * }>>>}
 */
export const CLI_JSON_CONTRACTS = Object.freeze({
  status: Object.freeze({
    command: 'status',
    aliases: Object.freeze(['ls', 'list', 'check']),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'object',
    versionedField: true,
    summary: 'Installed harnesses, leftover artifacts, desktop apps, utilities, and ecosystem summary counts.',
    variants: Object.freeze(['default']),
  }),
  doctor: Object.freeze({
    command: 'doctor',
    aliases: Object.freeze([]),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'object',
    versionedField: true,
    summary: 'Host diagnostics, repo-only `--project` audit, `--audit-fixes` verification, `--fix` plan/outcome, or `--bug-report` bundle.',
    variants: Object.freeze(['default', 'project', 'audit-fixes', 'fix', 'bug-report']),
  }),
  discover: Object.freeze({
    command: 'discover',
    aliases: Object.freeze([]),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'object|array',
    versionedField: false,
    summary: 'Array of Discover catalog entries (`hm discover [kind] --json`) or registry refresh envelope (`hm discover --update --json`).',
    variants: Object.freeze(['list', 'update']),
  }),
  ecosystem: Object.freeze({
    command: 'ecosystem',
    aliases: Object.freeze(['eco']),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'object',
    versionedField: true,
    summary: 'Unified snapshot of configs, MCP servers, grouped MCP sync matrix, skills, LSPs, rules, and hooks.',
    variants: Object.freeze(['default']),
  }),
  mcp: Object.freeze({
    command: 'mcp',
    aliases: Object.freeze([]),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'array',
    versionedField: false,
    summary: 'Array of configured MCP server records (`hm mcp --json`) or cross-harness groups (`hm mcp --grouped --json`).',
    variants: Object.freeze(['flat', 'grouped']),
  }),
  skills: Object.freeze({
    command: 'skills',
    aliases: Object.freeze([]),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'object|array',
    versionedField: false,
    summary: 'Installed skills list (`--json`), redacted multi-copy diff (`--diff`), drift sync (`sync`), context budget (`--budget`), progressive-disclosure lint (`lint`), or large-skill action result (`remove`, `replace`, `keep`).',
    variants: Object.freeze(['list', 'diff', 'sync', 'budget', 'lint', 'remove', 'replace', 'keep']),
  }),
  lsp: Object.freeze({
    command: 'lsp',
    aliases: Object.freeze(['lsps']),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'array',
    versionedField: false,
    summary: 'Array of detected and harness-configured Language Server records.',
    variants: Object.freeze(['default']),
  }),
  rules: Object.freeze({
    command: 'rules',
    aliases: Object.freeze([]),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'object|array',
    versionedField: false,
    summary: 'Array of detected rules/instruction files (`hm rules --json`) or startup context token budget audit (`hm rules --budget --json`).',
    variants: Object.freeze(['list', 'budget']),
  }),
  hooks: Object.freeze({
    command: 'hooks',
    aliases: Object.freeze(['plugins']),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'array',
    versionedField: false,
    summary: 'Array of redacted harness hook, plugin, custom command, and agent config records.',
    variants: Object.freeze(['default']),
  }),
  shell: Object.freeze({
    command: 'shell',
    aliases: Object.freeze(['shells']),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'object',
    versionedField: true,
    summary: 'Shell profile inventory, redacted profile contents, or backup diffs.',
    variants: Object.freeze(['list', 'show', 'diff']),
  }),
  statusline: Object.freeze({
    command: 'statusline',
    aliases: Object.freeze(['statuslines']),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'object',
    versionedField: true,
    summary: 'Harness statuslines, the saved canonical definition, presets, and segments.',
    variants: Object.freeze(['list']),
  }),
  errors: Object.freeze({
    command: 'errors',
    aliases: Object.freeze([]),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'object',
    versionedField: true,
    summary: 'Redacted error journal entries, counts, and refresh status.',
    variants: Object.freeze(['list']),
  }),
  backup: Object.freeze({
    command: 'backup',
    aliases: Object.freeze(['backups']),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'object',
    versionedField: true,
    summary: 'Content-addressable local backup operation results (`list`, `create`, `show`, `diff`, `restore`, `rollback`, `pin`, `unpin`, `delete`, `prune`, `verify`, `export`, `import`).',
    variants: Object.freeze(['list', 'create', 'show', 'diff', 'restore', 'rollback', 'pin', 'unpin', 'delete', 'prune', 'verify', 'export', 'import']),
  }),
  undo: Object.freeze({
    command: 'undo',
    aliases: Object.freeze([]),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'object',
    versionedField: true,
    summary: 'Pre-op snapshot rollback result (`hm undo`, alias for `hm backup rollback`).',
    variants: Object.freeze(['rollback']),
  }),
  ps: Object.freeze({
    command: 'ps',
    aliases: Object.freeze(['ram']),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'object',
    versionedField: true,
    summary: 'Live running AI harness/desktop app processes, urgency-ordered mux panes with agentStatus, and WSL2 VM RAM telemetry.',
    variants: Object.freeze(['default']),
  }),
  wsl: Object.freeze({
    command: 'wsl',
    aliases: Object.freeze([]),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'object',
    versionedField: true,
    summary: 'WSL distribution inventory and scan status (`hm wsl --json`) or stop/shutdown action result.',
    variants: Object.freeze(['list', 'action']),
  }),
  sessions: Object.freeze({
    command: 'sessions',
    aliases: Object.freeze([]),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'array',
    versionedField: false,
    summary: 'Array of recent local AI coding sessions with resume metadata.',
    variants: Object.freeze(['default']),
  }),
  config: Object.freeze({
    command: 'config',
    aliases: Object.freeze([]),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'object',
    versionedField: true,
    summary: 'Current config (`show`), theme list (`theme list`), key update result, `reset`, or `purge` outcome.',
    variants: Object.freeze(['show', 'theme-list', 'set', 'reset', 'purge']),
  }),
  setup: Object.freeze({
    command: 'setup',
    aliases: Object.freeze(['advisor']),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'object',
    versionedField: true,
    summary: 'Guided settings advisor status (`--json`), non-interactive apply (`--apply-recommended --json`), or decision reset (`--reset --json`).',
    variants: Object.freeze(['pending', 'new', 'all', 'apply-recommended', 'reset']),
  }),
  telemetry: Object.freeze({
    command: 'telemetry',
    aliases: Object.freeze([]),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'object',
    versionedField: true,
    summary: 'Opt-in anonymous local usage metrics status (`status`), inspectable payload (`preview`), or opt-out (`off`).',
    variants: Object.freeze(['status', 'preview', 'off']),
  }),
  error: Object.freeze({
    command: 'error',
    aliases: Object.freeze([]),
    schemaVersion: JSON_SCHEMA_VERSION,
    rootType: 'object',
    versionedField: true,
    summary: 'Structured CLI error envelope emitted to stdout when a `--json` command fails.',
    variants: Object.freeze(['default']),
  }),
});

/** Canonical command names that have a `--json` contract. */
export const CLI_JSON_COMMAND_NAMES = Object.freeze(Object.keys(CLI_JSON_CONTRACTS));

/** @type {Map<string, string>} */
const COMMAND_ALIAS_MAP = new Map();
for (const [name, contract] of Object.entries(CLI_JSON_CONTRACTS)) {
  COMMAND_ALIAS_MAP.set(name, name);
  for (const alias of contract.aliases) {
    COMMAND_ALIAS_MAP.set(alias, name);
  }
}

/**
 * Resolve a CLI command name or alias to its canonical JSON contract key.
 *
 * @param {string} command
 * @returns {string | null}
 */
export function resolveCliJsonContractName(command) {
  if (typeof command !== 'string') return null;
  const key = command.trim().toLowerCase();
  if (!key) return null;
  return COMMAND_ALIAS_MAP.get(key) || null;
}

/**
 * @param {unknown} v
 * @returns {v is Record<string, any>}
 */
function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * @param {unknown} v
 * @returns {v is number}
 */
function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * @param {unknown} v
 * @returns {v is string}
 */
function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * @param {Record<string, any>} obj
 * @param {string[]} errors
 * @param {string} label
 * @param {{ required?: boolean }} [opts]
 */
function checkSchemaVersionField(obj, errors, label, { required = false } = {}) {
  if (obj.schemaVersion === undefined) {
    if (required) {
      errors.push(`${label}: missing required "schemaVersion" (expected ${JSON_SCHEMA_VERSION})`);
    }
    return;
  }
  if (obj.schemaVersion !== JSON_SCHEMA_VERSION) {
    errors.push(`${label}: "schemaVersion" must be ${JSON_SCHEMA_VERSION}, got ${JSON.stringify(obj.schemaVersion)}`);
  }
}

/**
 * @param {unknown} payload
 * @param {string[]} errors
 */
function validateStatusPayload(payload, errors) {
  if (!isPlainObject(payload)) {
    errors.push('status: payload must be a JSON object');
    return;
  }
  checkSchemaVersionField(payload, errors, 'status', { required: true });
  if (!Array.isArray(payload.harnesses)) errors.push('status: "harnesses" must be an array');
  if (!Array.isArray(payload.artifacts)) errors.push('status: "artifacts" must be an array');
  if (!Array.isArray(payload.desktopApps)) errors.push('status: "desktopApps" must be an array');
  if (!Array.isArray(payload.utilities)) errors.push('status: "utilities" must be an array');
  if (!isPlainObject(payload.ecosystemSummary)) {
    errors.push('status: "ecosystemSummary" must be an object');
  } else {
    for (const k of ['mcps', 'skills', 'lsps', 'hooks']) {
      if (!isFiniteNumber(payload.ecosystemSummary[k]) || payload.ecosystemSummary[k] < 0) {
        errors.push(`status: "ecosystemSummary.${k}" must be a non-negative number`);
      }
    }
  }
  if (Array.isArray(payload.harnesses)) {
    for (let i = 0; i < payload.harnesses.length; i++) {
      const h = payload.harnesses[i];
      if (!isPlainObject(h) || !isNonEmptyString(h.id) || typeof h.installed !== 'boolean') {
        errors.push(`status: harnesses[${i}] must be an object with string "id" and boolean "installed"`);
        break;
      }
    }
  }
}

/**
 * @param {unknown} guidance
 * @param {string[]} errors
 * @param {string} prefix
 */
function checkGuidanceProvenance(guidance, errors, prefix) {
  const res = validateGuidance(guidance);
  if (!res.ok) {
    for (const err of res.errors) errors.push(`${prefix}: ${err}`);
  }
}

/** @param {unknown} list @param {string[]} errors @param {string} label @param {string} prefix */
function checkGuidanceArray(list, errors, label, prefix) {
  if (!Array.isArray(list)) {
    errors.push(`${label} must be an array`);
    return;
  }
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    if (isPlainObject(it) && it.guidance !== undefined) checkGuidanceProvenance(it.guidance, errors, `${prefix}[${i}]`);
  }
}

/**
 * @param {unknown} payload
 * @param {string[]} errors
 */
function validateDoctorPayload(payload, errors) {
  if (!isPlainObject(payload)) {
    errors.push('doctor: payload must be a JSON object');
    return;
  }
  checkSchemaVersionField(payload, errors, 'doctor', { required: true });

  // Variant 1: `hm doctor --project --json`
  if (payload.mode === 'project') {
    if (typeof payload.cwd !== 'string') errors.push('doctor(project): "cwd" must be a string');
    if (payload.gitRoot !== null && typeof payload.gitRoot !== 'string') errors.push('doctor(project): "gitRoot" must be a string or null');
    if (typeof payload.ok !== 'boolean') errors.push('doctor(project): "ok" must be a boolean');
    if (!Number.isInteger(payload.exitCode)) errors.push('doctor(project): "exitCode" must be an integer');
    if (!isPlainObject(payload.summary)) errors.push('doctor(project): "summary" must be an object');
    checkGuidanceArray(payload.items, errors, 'doctor(project): "items"', 'doctor(project).items');
    if (!isPlainObject(payload.budget)) errors.push('doctor(project): "budget" must be an object');
    if (!isPlainObject(payload.gitignore)) errors.push('doctor(project): "gitignore" must be an object');
    if (payload.failOn !== 'error' && payload.failOn !== 'warn') errors.push('doctor(project): "failOn" must be "error" or "warn"');
    return;
  }
  // Variant 1b: `hm doctor --audit-fixes --json` (#923)
  if (payload.mode === 'audit-fixes') {
    if (typeof payload.ok !== 'boolean') errors.push('doctor(audit-fixes): "ok" must be a boolean');
    if (!isPlainObject(payload.summary)) errors.push('doctor(audit-fixes): "summary" must be an object');
    else for (const k of ['total', 'ok', 'drifted', 'superseded', 'restorable']) if (!isFiniteNumber(payload.summary[k])) errors.push(`doctor(audit-fixes): "summary.${k}" must be a number`);
    if (!Array.isArray(payload.findings)) errors.push('doctor(audit-fixes): "findings" must be an array');
    else for (let i = 0; i < payload.findings.length; i++) if (!['ok', 'drifted', 'superseded'].includes(payload.findings[i]?.status)) errors.push(`doctor(audit-fixes): "findings[${i}].status" must be ok|drifted|superseded`);
    return;
  }
  // Variant 2: `hm doctor --fix [--dry-run] --json`
  if (typeof payload.dryRun === 'boolean' && Array.isArray(payload.applied) && Array.isArray(payload.skipped)) {
    if (typeof payload.ok !== 'boolean') errors.push('doctor(fix): "ok" must be a boolean');
    if (typeof payload.safeOnly !== 'boolean') errors.push('doctor(fix): "safeOnly" must be a boolean');
    if (!isPlainObject(payload.summary)) errors.push('doctor(fix): "summary" must be an object');
    if (!Array.isArray(payload.failed)) errors.push('doctor(fix): "failed" must be an array');
    if (payload.kindFilter !== null && typeof payload.kindFilter !== 'string') errors.push('doctor(fix): "kindFilter" must be a string or null');
    if (payload.verificationSummary !== undefined && !isPlainObject(payload.verificationSummary)) errors.push('doctor(fix): "verificationSummary" must be an object');
    if (payload.failedFixes !== undefined && !Array.isArray(payload.failedFixes)) errors.push('doctor(fix): "failedFixes" must be an array');
    if (payload.failureReport !== undefined && !isPlainObject(payload.failureReport)) errors.push('doctor(fix): "failureReport" must be an object');
    return;
  }

  // Variant 3: `hm doctor --bug-report --json` (read-only draft; `diagnostics` is null without a bundle)
  if (typeof payload.title === 'string' && typeof payload.body === 'string') {
    if (typeof payload.githubUrl !== 'string') errors.push('doctor(bug-report): "githubUrl" must be a string');
    if (typeof payload.issueUrl !== 'string') errors.push('doctor(bug-report): "issueUrl" must be a string');
    if (typeof payload.contextKind !== 'string') errors.push('doctor(bug-report): "contextKind" must be a string');
    for (const key of ['bodyTruncated', 'urlTruncated', 'includeDiagnostics', 'bugReportEnabled']) {
      if (typeof payload[key] !== 'boolean') errors.push(`doctor(bug-report): "${key}" must be a boolean`);
    }
    if (payload.diagnostics !== null && !isPlainObject(payload.diagnostics)) {
      errors.push('doctor(bug-report): "diagnostics" must be an object or null');
    }
    return;
  }

  // Variant 4: default `hm doctor [--live] --json`
  if (!isPlainObject(payload.summary)) errors.push('doctor: "summary" must be an object');
  else for (const k of ['total', 'errors', 'warnings', 'info']) if (!isFiniteNumber(payload.summary[k])) errors.push(`doctor: "summary.${k}" must be a number`);
  checkGuidanceArray(payload.items, errors, 'doctor: "items"', 'doctor.items');
  if (!Array.isArray(payload.configSyntax)) errors.push('doctor: "configSyntax" must be an array');
  if (!isPlainObject(payload.pathHygiene)) errors.push('doctor: "pathHygiene" must be an object');
  if (!isPlainObject(payload.hmInstall)) errors.push('doctor: "hmInstall" must be an object');
  if (!Array.isArray(payload.toolchains)) errors.push('doctor: "toolchains" must be an array');
  if (!isPlainObject(payload.authPresence)) errors.push('doctor: "authPresence" must be an object');
  if (!Array.isArray(payload.nativeDoctorTargets)) errors.push('doctor: "nativeDoctorTargets" must be an array');
  if (payload.liveProbes !== undefined && !isPlainObject(payload.liveProbes)) errors.push('doctor: "liveProbes" must be an object when present');
}

/**
 * @param {unknown} payload
 * @param {string[]} errors
 */
function validateDiscoverPayload(payload, errors) {
  // Variant 1: `hm discover [kind] --json` (array of discover items)
  if (Array.isArray(payload)) {
    for (let i = 0; i < payload.length; i++) {
      const it = payload[i];
      if (
        !isPlainObject(it) ||
        !isNonEmptyString(it.id) ||
        typeof it.name !== 'string' ||
        !isNonEmptyString(it.discoverKind)
      ) {
        errors.push(`discover: item[${i}] must have string "id", "name", and "discoverKind"`);
        break;
      }
      if (!Array.isArray(it.worksWith)) {
        errors.push(`discover: item[${i}].worksWith must be an array`);
        break;
      }
      if (it.pairsWith !== undefined && it.pairsWith !== null && !Array.isArray(it.pairsWith)) { errors.push(`discover: item[${i}].pairsWith must be an array or null`); break; }
      if (it.platforms !== null && !Array.isArray(it.platforms)) {
        errors.push(`discover: item[${i}].platforms must be an array or null`);
        break;
      }
    }
    return;
  }

  // Variant 2: `hm discover --update --json`
  if (isPlainObject(payload)) {
    checkSchemaVersionField(payload, errors, 'discover(update)', { required: true });
    if (typeof payload.ok !== 'boolean') errors.push('discover(update): "ok" must be a boolean');
    if (typeof payload.cached !== 'boolean') errors.push('discover(update): "cached" must be a boolean');
    if (!isPlainObject(payload.status)) errors.push('discover(update): "status" must be an object');
    if (payload.diff !== null && !isPlainObject(payload.diff)) {
      errors.push('discover(update): "diff" must be an object or null');
    }
    return;
  }

  errors.push('discover: payload must be a JSON array or registry update object');
}

/**
 * @param {unknown} payload
 * @param {string[]} errors
 */
function validateEcosystemPayload(payload, errors) {
  if (!isPlainObject(payload)) {
    errors.push('ecosystem: payload must be a JSON object');
    return;
  }
  checkSchemaVersionField(payload, errors, 'ecosystem', { required: true });
  for (const key of ['configs', 'mcpServers', 'mcpGroups', 'skills', 'lsps', 'rules', 'hooks']) {
    if (!Array.isArray(payload[key])) {
      errors.push(`ecosystem: "${key}" must be an array`);
    }
  }
}

/** @param {unknown} payload @param {string[]} errors */
function validateMcpPayload(payload, errors) {
  if (!Array.isArray(payload)) {
    errors.push('mcp: payload must be a JSON array');
    return;
  }
  for (let i = 0; i < payload.length; i++) {
    const item = payload[i];
    if (!isPlainObject(item)) {
      errors.push(`mcp: item[${i}] must be an object`);
      break;
    }
    const isGrouped = typeof item.canonicalName === 'string' && Array.isArray(item.entries);
    const isFlat = typeof item.name === 'string' && typeof item.transport === 'string';
    if (!isGrouped && !isFlat) {
      errors.push(`mcp: item[${i}] must match either McpServerRecord or McpGroup shape`);
      break;
    }
  }
}

/** @param {unknown} payload @param {string[]} errors */
function validateSkillsPayload(payload, errors) {
  if (Array.isArray(payload)) {
    for (let i = 0; i < payload.length; i++) {
      const sk = payload[i];
      if (!isPlainObject(sk) || !isNonEmptyString(sk.name) || typeof sk.path !== 'string') {
        errors.push(`skills: item[${i}] must be an object with string "name" and "path"`);
        break;
      }
    }
    return;
  }
  // Variant: `hm skills remove|replace|keep|lint|--budget|sync|--diff ... --json`
  if (isPlainObject(payload)) {
    if (validateSkillSizeActionPayload(payload, errors, checkSchemaVersionField)) return;
    if (payload.mode === 'skills-lint') {
      checkSchemaVersionField(payload, errors, 'skills(lint)', { required: true });
      if (typeof payload.strict !== 'boolean') errors.push('skills(lint): "strict" must be a boolean');
      if (typeof payload.cwd !== 'string') errors.push('skills(lint): "cwd" must be a string');
      if (!isPlainObject(payload.limits) || !isPlainObject(payload.summary)) errors.push('skills(lint): "limits" and "summary" must be objects');
      if (!Array.isArray(payload.items)) errors.push('skills(lint): "items" must be an array');
      if (!Number.isInteger(payload.skillCount) || payload.skillCount < 0) errors.push('skills(lint): "skillCount" must be a non-negative integer');
      return;
    }
    if (isPlainObject(payload.thresholds) && isPlainObject(payload.totals)) {
      checkSchemaVersionField(payload, errors, 'skills(budget)', { required: true });
      if (typeof payload.truncated !== 'boolean') errors.push('skills(budget): "truncated" must be a boolean');
      if (!Array.isArray(payload.harnesses) || !Array.isArray(payload.skills)) errors.push('skills(budget): "harnesses" and "skills" must be arrays');
      return;
    }
    if (typeof payload.strategy === 'string' && Array.isArray(payload.skills)) {
      checkSchemaVersionField(payload, errors, 'skills(sync)', { required: true });
      if (payload.strategy !== 'link' && payload.strategy !== 'copy') errors.push('skills(sync): "strategy" must be "link" or "copy"');
      if (typeof payload.ok !== 'boolean' || typeof payload.dryRun !== 'boolean') errors.push('skills(sync): "ok" and "dryRun" must be booleans');
      if (payload.backupId !== null && typeof payload.backupId !== 'string') errors.push('skills(sync): "backupId" must be a string or null');
      return;
    }
    checkSchemaVersionField(payload, errors, 'skills(diff)', { required: true });
    if (typeof payload.ok !== 'boolean') errors.push('skills(diff): "ok" must be a boolean');
    if (typeof payload.skill !== 'string') errors.push('skills(diff): "skill" must be a string');
    if (typeof payload.identical !== 'boolean') errors.push('skills(diff): "identical" must be a boolean');
    if (!Array.isArray(payload.pairs)) errors.push('skills(diff): "pairs" must be an array');
    if (typeof payload.duplicateStatus !== 'string') errors.push('skills(diff): "duplicateStatus" must be a string');
    for (const key of ['differsOnlyInRedacted', 'truncated']) {
      if (typeof payload[key] !== 'boolean') errors.push(`skills(diff): "${key}" must be a boolean`);
    }
    for (const key of ['stats', 'left', 'right']) {
      if (!isPlainObject(payload[key])) errors.push(`skills(diff): "${key}" must be an object`);
    }
    if (typeof payload.unifiedDiff !== 'string') errors.push('skills(diff): "unifiedDiff" must be a string');
    return;
  }
  errors.push('skills: payload must be a JSON array, diff object, or skill action object');
}

/** @param {unknown} payload @param {string[]} errors */
function validateLspPayload(payload, errors) {
  if (!Array.isArray(payload)) {
    errors.push('lsp: payload must be a JSON array');
    return;
  }
  for (let i = 0; i < payload.length; i++) {
    const l = payload[i];
    if (!isPlainObject(l) || typeof l.name !== 'string' || typeof l.language !== 'string') {
      errors.push(`lsp: item[${i}] must be an object with string "name" and "language"`);
      break;
    }
    if (typeof l.command !== 'string' || typeof l.status !== 'string') {
      errors.push(`lsp: item[${i}] must have string "command" and "status"`);
      break;
    }
    if (typeof l.inPath !== 'boolean' || typeof l.broken !== 'boolean') {
      errors.push(`lsp: item[${i}] must have boolean "inPath" and "broken"`);
      break;
    }
  }
}

/** @param {unknown} payload @param {string[]} errors */
function validateRulesPayload(payload, errors) {
  if (Array.isArray(payload)) {
    for (let i = 0; i < payload.length; i++) {
      const r = payload[i];
      if (!isPlainObject(r) || typeof r.fileName !== 'string' || typeof r.path !== 'string') {
        errors.push(`rules: item[${i}] must be an object with string "fileName" and "path"`);
        break;
      }
    }
    return;
  }
  // Variant: `hm rules --budget --json`
  if (isPlainObject(payload)) {
    checkSchemaVersionField(payload, errors, 'rules(budget)', { required: true });
    if (!isPlainObject(payload.thresholds)) errors.push('rules(budget): "thresholds" must be an object');
    if (!isPlainObject(payload.totals)) errors.push('rules(budget): "totals" must be an object');
    if (!Array.isArray(payload.harnesses)) errors.push('rules(budget): "harnesses" must be an array');
    if (!Array.isArray(payload.duplicateParagraphs)) errors.push('rules(budget): "duplicateParagraphs" must be an array');
    if (!Array.isArray(payload.deprecatedRules)) errors.push('rules(budget): "deprecatedRules" must be an array');
    return;
  }
  errors.push('rules: payload must be a JSON array or budget object');
}

/** @param {unknown} payload @param {string[]} errors */
function validateHooksPayload(payload, errors) {
  if (!Array.isArray(payload)) {
    errors.push('hooks: payload must be a JSON array');
    return;
  }
  for (let i = 0; i < payload.length; i++) {
    const h = payload[i];
    if (!isPlainObject(h) || typeof h.name !== 'string' || typeof h.harness !== 'string') {
      errors.push(`hooks: item[${i}] must be an object with string "name" and "harness"`);
      break;
    }
  }
}

/** @param {unknown} payload @param {string[]} errors */
function validateBackupPayload(payload, errors) {
  validateBackupPayloadImpl(payload, errors, JSON_SCHEMA_VERSION);
}

/** @param {unknown} payload @param {string[]} errors */
function validateUndoPayload(payload, errors) {
  validateUndoPayloadImpl(payload, errors, JSON_SCHEMA_VERSION);
}

/**
 * @param {unknown} payload
 * @param {string[]} errors
 */
function validatePsPayload(payload, errors) {
  if (!isPlainObject(payload)) {
    errors.push('ps: payload must be a JSON object');
    return;
  }
  checkSchemaVersionField(payload, errors, 'ps', { required: true });
  if (typeof payload.available !== 'boolean') errors.push('ps: "available" must be a boolean');
  if (!isPlainObject(payload.wslVm)) {
    errors.push('ps: "wslVm" must be an object');
  } else {
    if (typeof payload.wslVm.running !== 'boolean') errors.push('ps: "wslVm.running" must be a boolean');
    if (!isFiniteNumber(payload.wslVm.ramBytes)) errors.push('ps: "wslVm.ramBytes" must be a number');
  }
  if (!isFiniteNumber(payload.totalAiRamBytes) || payload.totalAiRamBytes < 0) {
    errors.push('ps: "totalAiRamBytes" must be a non-negative number');
  }
  if (!Array.isArray(payload.activeProcesses)) {
    errors.push('ps: "activeProcesses" must be an array');
  } else {
    for (let i = 0; i < payload.activeProcesses.length; i++) {
      const proc = payload.activeProcesses[i];
      if (isPlainObject(proc) && proc.muxPanes !== undefined) {
        if (!Array.isArray(proc.muxPanes)) {
          errors.push(`ps: activeProcesses[${i}].muxPanes must be an array`);
        } else {
          for (let j = 0; j < proc.muxPanes.length; j++) {
            const mp = proc.muxPanes[j];
            if (!isPlainObject(mp)) {
              errors.push(`ps: activeProcesses[${i}].muxPanes[${j}] must be an object`);
              continue;
            }
            if (!Object.prototype.hasOwnProperty.call(mp, 'agentStatus')) {
              errors.push(`ps: activeProcesses[${i}].muxPanes[${j}] must include "agentStatus" (object or null)`);
            } else {
              validateAgentStatusContract(mp.agentStatus, errors, `ps: activeProcesses[${i}].muxPanes[${j}].agentStatus`);
            }
          }
        }
      }
    }
  }
  if (payload.mux !== undefined) {
    if (!isPlainObject(payload.mux)) {
      errors.push('ps: "mux" must be an object when present');
    } else {
      if (payload.mux.backend !== null && typeof payload.mux.backend !== 'string') {
        errors.push('ps: "mux.backend" must be a string or null');
      }
      if (!Array.isArray(payload.mux.backends)) {
        errors.push('ps: "mux.backends" must be an array');
      }
      if (!Array.isArray(payload.mux.panes)) {
        errors.push('ps: "mux.panes" must be an array');
      } else {
        for (let i = 0; i < payload.mux.panes.length; i++) {
          const pane = payload.mux.panes[i];
          if (!isPlainObject(pane)) {
            errors.push(`ps: mux.panes[${i}] must be an object`);
            continue;
          }
          if (!Object.prototype.hasOwnProperty.call(pane, 'agentStatus')) {
            errors.push(`ps: mux.panes[${i}] must include "agentStatus" (object or null)`);
          } else {
            validateAgentStatusContract(pane.agentStatus, errors, `ps: mux.panes[${i}].agentStatus`);
          }
        }
      }
    }
  }
}

/**
 * @param {unknown} payload
 * @param {string[]} errors
 */
function validateWslPayload(payload, errors) {
  if (!isPlainObject(payload)) {
    errors.push('wsl: payload must be a JSON object');
    return;
  }
  checkSchemaVersionField(payload, errors, 'wsl', { required: true });

  // Variant 1: `hm wsl --shutdown` / `--stop` action or dry-run result
  if (typeof payload.ok === 'boolean' && (payload.action !== undefined || payload.distro !== undefined || payload.dryRun !== undefined)) {
    if (payload.action !== 'shutdown' && payload.action !== 'stop') {
      errors.push('wsl(action): "action" must be "shutdown" or "stop"');
    }
    if (payload.action === 'stop' && typeof payload.distro !== 'string') {
      errors.push('wsl(action): "distro" must be a string when "action" is "stop"');
    }
    return;
  }

  // Variant 2: default `hm wsl [--scan] --json`
  if (typeof payload.available !== 'boolean') errors.push('wsl: "available" must be a boolean');
  if (payload.error !== null && typeof payload.error !== 'string') {
    errors.push('wsl: "error" must be a string or null');
  }
  if (!Array.isArray(payload.distros)) errors.push('wsl: "distros" must be an array');
}

/**
 * @param {unknown} payload
 * @param {string[]} errors
 */
function validateSessionsPayload(payload, errors) {
  if (!Array.isArray(payload)) {
    errors.push('sessions: payload must be a JSON array');
    return;
  }
  for (let i = 0; i < payload.length; i++) {
    const s = payload[i];
    if (!isPlainObject(s) || typeof s.harnessId !== 'string' || typeof s.harnessName !== 'string') {
      errors.push(`sessions: item[${i}] must be an object with string "harnessId" and "harnessName"`);
      break;
    }
    if (typeof s.title !== 'string') {
      errors.push(`sessions: item[${i}] "title" must be a string`);
      break;
    }
    if (typeof s.mtimeMs !== 'number' || !Number.isFinite(s.mtimeMs)) {
      errors.push(`sessions: item[${i}] "mtimeMs" must be a finite number`);
      break;
    }
    if (typeof s.resumeLabel !== 'string') {
      errors.push(`sessions: item[${i}] "resumeLabel" must be a string`);
      break;
    }
  }
}

/**
 * @param {unknown} payload
 * @param {string[]} errors
 */
function validateConfigPayload(payload, errors) {
  if (!isPlainObject(payload)) {
    errors.push('config: payload must be a JSON object');
    return;
  }
  // Variant 1: `hm config [show] --json` or `hm config reset --yes --json`
  if (typeof payload.path === 'string' && isPlainObject(payload.config)) {
    checkSchemaVersionField(payload, errors, 'config', { required: true });
    if (payload.ok !== undefined && typeof payload.ok !== 'boolean') {
      errors.push('config: "ok" must be a boolean when present');
    }
    return;
  }

  // Variant 2: `hm config theme list --json`
  if (typeof payload.activeTheme === 'string' && Array.isArray(payload.themes)) {
    checkSchemaVersionField(payload, errors, 'config(theme list)', { required: true });
    if (typeof payload.themesDir !== 'string') errors.push('config(theme list): "themesDir" must be a string');
    if (!Array.isArray(payload.warnings)) errors.push('config(theme list): "warnings" must be an array');
    return;
  }

  // Variant 3: `hm config purge --yes --json`
  if (Array.isArray(payload.removed) && Array.isArray(payload.errors)) {
    checkSchemaVersionField(payload, errors, 'config(purge)', { required: true });
    if (typeof payload.ok !== 'boolean') errors.push('config(purge): "ok" must be a boolean');
    if (!Array.isArray(payload.missing)) errors.push('config(purge): "missing" must be an array');
    if (!Array.isArray(payload.unlinkedSymlinks)) {
      errors.push('config(purge): "unlinkedSymlinks" must be an array');
    }
    return;
  }

  // Variant 4: `hm config <key> <value> --json` setter result (unversioned: no `schemaVersion` promised)
  if (typeof payload.ok === 'boolean' && typeof payload.key === 'string' && typeof payload.path === 'string') {
    checkSchemaVersionField(payload, errors, 'config(setter)', { required: false });
    return;
  }

  checkSchemaVersionField(payload, errors, 'config', { required: false });
  errors.push('config: payload does not match any known config subcommand contract');
}

/**
 * @param {unknown} payload
 * @param {string[]} errors
 */
function validateErrorPayload(payload, errors) {
  if (!isPlainObject(payload)) {
    errors.push('error: payload must be a JSON object');
    return;
  }
  checkSchemaVersionField(payload, errors, 'error', { required: true });
  if (payload.ok !== false) errors.push('error: "ok" must be false');
  if (!isNonEmptyString(payload.error)) errors.push('error: "error" must be a non-empty string');
  if (payload.code !== undefined && payload.code !== null && typeof payload.code !== 'string') {
    errors.push('error: "code" must be a string when present');
  }
  if (payload.hint !== undefined && payload.hint !== null && typeof payload.hint !== 'string') {
    errors.push('error: "hint" must be a string when present');
  }
}

/** @param {unknown} payload @param {string[]} errors @param {string} command */
function checkVersionedObject(payload, errors, command) {
  if (!isPlainObject(payload)) {
    errors.push(`${command}: payload must be a JSON object`);
    return null;
  }
  checkSchemaVersionField(payload, errors, command, { required: true });
  return payload;
}

/** @param {unknown} payload @param {string[]} errors */
function validateShellPayload(payload, errors) {
  const obj = checkVersionedObject(payload, errors, 'shell');
  if (!obj) return;
  if ('profiles' in obj) {
    if (!Array.isArray(obj.profiles)) errors.push('shell: "profiles" must be an array');
  } else if ('diffs' in obj) {
    if (!Array.isArray(obj.diffs)) errors.push('shell: "diffs" must be an array');
  } else {
    if (!isPlainObject(obj.profile)) errors.push('shell(show): "profile" must be an object');
    if (obj.redacted !== true) errors.push('shell(show): "redacted" must be true');
    if (typeof obj.truncated !== 'boolean') errors.push('shell(show): "truncated" must be a boolean');
    if (typeof obj.content !== 'string') errors.push('shell(show): "content" must be a string');
  }
}

/** @param {unknown} payload @param {string[]} errors */
function validateStatuslinePayload(payload, errors) {
  const obj = checkVersionedObject(payload, errors, 'statusline');
  if (!obj) return;
  if (!Array.isArray(obj.statuslines)) errors.push('statusline: "statuslines" must be an array');
  if (!isPlainObject(obj.canonical)) errors.push('statusline: "canonical" must be an object');
  if (!isPlainObject(obj.presets)) errors.push('statusline: "presets" must be an object');
  if (!Array.isArray(obj.segments)) errors.push('statusline: "segments" must be an array');
}

/** @param {unknown} payload @param {string[]} errors */
function validateErrorsPayload(payload, errors) {
  const obj = checkVersionedObject(payload, errors, 'errors');
  if (!obj) return;
  if (!isNonEmptyString(obj.path)) errors.push('errors: "path" must be a non-empty string');
  if (typeof obj.enabled !== 'boolean') errors.push('errors: "enabled" must be a boolean');
  for (const key of ['total', 'shown', 'unfiled']) {
    if (!Number.isInteger(obj[key]) || obj[key] < 0) errors.push(`errors: "${key}" must be a non-negative integer`);
  }
  if (!isPlainObject(obj.refresh)) errors.push('errors: "refresh" must be an object');
  if (!Array.isArray(obj.entries)) errors.push('errors: "entries" must be an array');
}

/** @param {unknown} payload @param {string[]} errors */
function validateSetupPayload(payload, errors) {
  const obj = checkVersionedObject(payload, errors, 'setup');
  if (!obj) return;
  if (obj.command !== 'setup') errors.push('setup: "command" must be "setup"');
  if (!isNonEmptyString(obj.mode)) errors.push('setup: "mode" must be a non-empty string');
  if (typeof obj.dryRun !== 'boolean') errors.push('setup: "dryRun" must be a boolean');
  if (typeof obj.ok !== 'boolean') errors.push('setup: "ok" must be a boolean');
  if (obj.mode === 'apply-recommended') {
    if (!Array.isArray(obj.applied)) errors.push('setup(apply-recommended): "applied" must be an array');
    if (!Array.isArray(obj.changes)) errors.push('setup(apply-recommended): "changes" must be an array');
    if (obj.harnessChanges !== undefined && !Array.isArray(obj.harnessChanges)) errors.push('setup(apply-recommended): "harnessChanges" must be an array');
    if (obj.deferredExternal !== undefined && !Array.isArray(obj.deferredExternal)) errors.push('setup(apply-recommended): "deferredExternal" must be an array');
  } else if (obj.mode === 'reset') {
    if (!Number.isInteger(obj.clearedCount) || obj.clearedCount < 0) errors.push('setup(reset): "clearedCount" must be a non-negative integer');
  } else {
    if (!isPlainObject(obj.summary)) errors.push('setup: "summary" must be an object');
    checkGuidanceArray(obj.recommendations, errors, 'setup: "recommendations"', 'setup.recommendations');
    if (!isPlainObject(obj.decisions)) errors.push('setup: "decisions" must be an object');
    if (obj.detectedHarnesses !== undefined && !Array.isArray(obj.detectedHarnesses)) errors.push('setup: "detectedHarnesses" must be an array');
  }
}

/** @param {unknown} payload @param {string[]} errors */
function validateTelemetryCliPayload(payload, errors) {
  validateTelemetryCliPayloadImpl(payload, errors, JSON_SCHEMA_VERSION);
}

/** @type {Record<string, (payload: unknown, errors: string[]) => void>} */
const VALIDATORS = {
  status: validateStatusPayload,
  doctor: validateDoctorPayload,
  discover: validateDiscoverPayload,
  ecosystem: validateEcosystemPayload,
  mcp: validateMcpPayload,
  skills: validateSkillsPayload,
  lsp: validateLspPayload,
  rules: validateRulesPayload,
  hooks: validateHooksPayload,
  shell: validateShellPayload,
  statusline: validateStatuslinePayload,
  errors: validateErrorsPayload,
  backup: validateBackupPayload,
  undo: validateUndoPayload,
  ps: validatePsPayload,
  wsl: validateWslPayload,
  sessions: validateSessionsPayload,
  config: validateConfigPayload,
  setup: validateSetupPayload,
  telemetry: validateTelemetryCliPayload,
  error: validateErrorPayload,
};

/**
 * Validate a parsed CLI `--json` payload against its versioned schema contract.
 *
 * @param {string} command - CLI subcommand name (e.g. `'status'`, `'doctor'`, `'backup'`, `'error'`) or alias.
 * @param {unknown} payload - Parsed JSON value emitted by the CLI command.
 * @returns {{ ok: boolean, command: string, schemaVersion: number, errors: string[] }}
 */
export function validateCliJsonPayload(command, payload) {
  const canonical = resolveCliJsonContractName(command);
  if (!canonical) {
    return {
      ok: false,
      command: String(command ?? ''),
      schemaVersion: JSON_SCHEMA_VERSION,
      errors: [`Unknown CLI JSON contract command "${String(command ?? '')}"`],
    };
  }
  const errors = [];
  VALIDATORS[canonical](payload, errors);
  return {
    ok: errors.length === 0,
    command: canonical,
    schemaVersion: JSON_SCHEMA_VERSION,
    errors,
  };
}

/**
 * Validate a programmatic ESM API response envelope (`{ ok, schemaVersion, data | error }`).
 *
 * @param {unknown} envelope
 * @returns {{ ok: boolean, schemaVersion: number, errors: string[] }}
 */
export function validateApiEnvelope(envelope) {
  const errors = [];
  if (!isPlainObject(envelope)) {
    return { ok: false, schemaVersion: JSON_SCHEMA_VERSION, errors: ['envelope: must be a plain object'] };
  }
  checkSchemaVersionField(envelope, errors, 'envelope', { required: true });
  if (typeof envelope.ok !== 'boolean') {
    errors.push('envelope: "ok" must be a boolean');
  } else if (envelope.ok === true) {
    if (!Object.prototype.hasOwnProperty.call(envelope, 'data')) {
      errors.push('envelope: success response must include "data"');
    }
    if (envelope.error !== undefined) {
      errors.push('envelope: success response must not include "error"');
    }
  } else {
    if (Object.prototype.hasOwnProperty.call(envelope, 'data')) {
      errors.push('envelope: error response must not include "data"');
    }
    if (!isPlainObject(envelope.error)) {
      errors.push('envelope: error response must include "error" object');
    } else {
      if (!isNonEmptyString(envelope.error.code)) {
        errors.push('envelope: "error.code" must be a non-empty string');
      }
      if (!isNonEmptyString(envelope.error.message)) {
        errors.push('envelope: "error.message" must be a non-empty string');
      }
      if (envelope.error.details !== undefined && !isPlainObject(envelope.error.details)) {
        errors.push('envelope: "error.details" must be an object when present');
      }
    }
  }
  return { ok: errors.length === 0, schemaVersion: JSON_SCHEMA_VERSION, errors };
}

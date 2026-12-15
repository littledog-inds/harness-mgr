// Redacted troubleshooting context builders, Doctor sibling collectors, and preview formatters (#1026).

import os from 'node:os';
import path from 'node:path';
import { isPathInsideDir, realpathSafe } from './fs-safe.js';
import { redactSensitiveOutput } from './redaction.js';
import {
  buildRedactedDoctorHandoffPrompt,
  buildTier3RemediationSteps,
  isShellSafeSkillName,
  redactDoctorHomePath,
  redactDoctorText,
} from './doctor-tier3.js';

export const TROUBLESHOOT_CONTEXT_SCHEMA = 'hm-troubleshoot-context-v1';
export const TROUBLESHOOT_MAX_MODAL_LINES = 400;
export const TROUBLESHOOT_CONTEXT_MAX_BYTES = 512 * 1024;

const CTRL_STRIP_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const GENERIC_SCOPES = new Set(['host', 'workspace', 'project', 'general', 'global', 'all', 'unknown']);
const ALWAYS_WORKSPACE_DOCTOR_KINDS = new Set([
  'gitignore-leak',
  'instruction-shadowing',
  'project-manifest-invalid',
  'project-harness-missing',
  'project-harness-version',
  'project-mcp-missing',
  'project-instruction-missing',
]);

/**
 * Return `true` when a Doctor kind/ruleId or primary key is inherently workspace-scoped
 * (even when its finding path points to an ancestor directory or has no path).
 *
 * @param {string | null | undefined} kind
 * @param {string | null | undefined} [primaryKey]
 * @returns {boolean}
 */
export function isAlwaysWorkspaceDoctorKind(kind, primaryKey = null) {
  const normKind = typeof kind === 'string' && kind.trim() ? kind.trim().toLowerCase() : '';
  const normKey = typeof primaryKey === 'string' && primaryKey.trim() ? primaryKey.trim().toLowerCase() : '';
  if (normKind) {
    return ALWAYS_WORKSPACE_DOCTOR_KINDS.has(normKind) || normKind.startsWith('project-');
  }
  return (
    normKey.startsWith('gitignore-leak:') ||
    normKey.startsWith('instruction-shadowing:') ||
    normKey.startsWith('project-')
  );
}

const DISALLOWED_SCHEMA_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const CWD_INPUT_SCHEMA = Object.freeze({
  type: 'string',
  minLength: 1,
  maxLength: 1024,
  description: 'Optional local project/workspace directory path (remote/UNC/WSL network paths are rejected).',
});

export const TROUBLESHOOT_REPORT_INPUT_SCHEMAS = Object.freeze({
  recheck: Object.freeze({
    type: 'object',
    additionalProperties: false,
    properties: Object.freeze({
      kind: Object.freeze({
        type: 'string',
        minLength: 1,
        maxLength: 120,
        description: 'Optional Doctor diagnostic kind / ruleId to filter (defaults to the session primary finding kind).',
      }),
      harness: Object.freeze({
        type: 'string',
        minLength: 1,
        maxLength: 120,
        description: 'Optional harness id to filter (defaults to the session primary harness when applicable).',
      }),
      cwd: CWD_INPUT_SCHEMA,
      notifyTui: Object.freeze({
        type: 'boolean',
        description: 'Notify the live hm TUI via the session outbox to refresh Doctor (default true).',
      }),
    }),
  }),
  'bug-draft': Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: Object.freeze(['title', 'summary']),
    properties: Object.freeze({
      title: Object.freeze({ type: 'string', minLength: 3, maxLength: 160, description: 'Short descriptive bug title.' }),
      summary: Object.freeze({ type: 'string', minLength: 3, maxLength: 4000, description: 'Redacted problem summary.' }),
      reproSteps: Object.freeze({
        type: 'array',
        maxItems: 20,
        items: Object.freeze({ type: 'string', maxLength: 400 }),
        description: 'Optional ordered reproduction steps.',
      }),
      rootCause: Object.freeze({ type: 'string', maxLength: 2000, description: 'Optional diagnosed root cause.' }),
      expectedBehavior: Object.freeze({ type: 'string', maxLength: 1000, description: 'Optional expected behavior.' }),
      actualBehavior: Object.freeze({ type: 'string', maxLength: 1000, description: 'Optional observed behavior.' }),
      ruleId: Object.freeze({ type: 'string', maxLength: 120, description: 'Optional Doctor rule/kind id.' }),
      harness: Object.freeze({ type: 'string', maxLength: 120, description: 'Optional harness id.' }),
    }),
  }),
  'fix-report': Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: Object.freeze(['summary']),
    properties: Object.freeze({
      summary: Object.freeze({ type: 'string', minLength: 3, maxLength: 2000, description: 'Concise summary of the fix applied.' }),
      rootCause: Object.freeze({ type: 'string', maxLength: 2000, description: 'Optional root cause that triggered the finding.' }),
      stepsTaken: Object.freeze({
        type: 'array',
        maxItems: 20,
        items: Object.freeze({ type: 'string', maxLength: 400 }),
        description: 'Optional concrete fix steps performed.',
      }),
      ruleImprovement: Object.freeze({
        type: 'string',
        maxLength: 2000,
        description: 'Optional suggestion to improve hm Doctor detection, guidance, or auto-fixers.',
      }),
      ruleId: Object.freeze({ type: 'string', maxLength: 120, description: 'Optional Doctor rule/kind id.' }),
      harness: Object.freeze({ type: 'string', maxLength: 120, description: 'Optional harness id.' }),
      recheck: Object.freeze({
        type: 'boolean',
        description: 'Run a targeted Doctor recheck immediately to verify Resolved vs Still detected (default true).',
      }),
      cwd: CWD_INPUT_SCHEMA,
    }),
  }),
});

function validateInputValue(value, schema, fieldPath) {
  if (!schema || typeof schema !== 'object') return { ok: true };
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, error: `${fieldPath} must be a JSON object` };
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return { ok: false, error: `${fieldPath} must be a plain JSON object` };
    }
    const props = schema.properties || {};
    for (const reqKey of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(value, reqKey) || value[reqKey] === undefined) {
        return { ok: false, error: `Missing required property "${reqKey}" at ${fieldPath}` };
      }
    }
    for (const key of Object.keys(value)) {
      if (DISALLOWED_SCHEMA_KEYS.has(key)) {
        return { ok: false, error: `Disallowed property name "${key}" at ${fieldPath}` };
      }
      if (!Object.prototype.hasOwnProperty.call(props, key)) {
        if (schema.additionalProperties === false) {
          return { ok: false, error: `Unknown property "${key}" at ${fieldPath}` };
        }
        continue;
      }
      if (value[key] === undefined) continue;
      const child = validateInputValue(value[key], props[key], `${fieldPath}.${key}`);
      if (!child.ok) return child;
    }
    return { ok: true };
  }
  if (schema.type === 'boolean') {
    return typeof value === 'boolean' ? { ok: true } : { ok: false, error: `${fieldPath} must be a boolean` };
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') return { ok: false, error: `${fieldPath} must be a string` };
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      return { ok: false, error: `${fieldPath} must have length >= ${schema.minLength}` };
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      return { ok: false, error: `${fieldPath} must have length <= ${schema.maxLength}` };
    }
    return { ok: true };
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return { ok: false, error: `${fieldPath} must be an array` };
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      return { ok: false, error: `${fieldPath} must have at most ${schema.maxItems} items` };
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const itemRes = validateInputValue(value[i], schema.items, `${fieldPath}[${i}]`);
        if (!itemRes.ok) return itemRes;
      }
    }
    return { ok: true };
  }
  return { ok: true };
}

/**
 * Validate a raw troubleshooting report payload against the shared MCP/CLI input schema
 * (enforcing types, string lengths, array item limits, and `additionalProperties: false`).
 *
 * @param {'recheck' | 'bug-draft' | 'fix-report'} type
 * @param {unknown} payload
 * @param {{ allowCwd?: boolean, allowMcpOnlyProps?: boolean }} [opts]
 * @returns {{ ok: boolean, error?: string }}
 */
export function validateTroubleshootReportInput(type, payload, { allowCwd = true, allowMcpOnlyProps = true } = {}) {
  const baseSchema = Object.prototype.hasOwnProperty.call(TROUBLESHOOT_REPORT_INPUT_SCHEMAS, type)
    ? TROUBLESHOOT_REPORT_INPUT_SCHEMAS[type]
    : null;
  if (!baseSchema) {
    return { ok: false, error: `Unsupported troubleshoot report type "${String(type)}".` };
  }
  if (allowCwd && allowMcpOnlyProps) {
    return validateInputValue(payload, baseSchema, 'payload');
  }
  /** @type {Record<string, any>} */
  const filteredProps = { ...baseSchema.properties };
  if (!allowCwd) delete filteredProps.cwd;
  if (!allowMcpOnlyProps) {
    delete filteredProps.notifyTui;
    delete filteredProps.recheck;
  }
  return validateInputValue(payload, { ...baseSchema, properties: filteredProps }, 'payload');
}

const WORKSPACE_RECHECK_SKILL_KINDS = new Set([
  'skill-budget',
  'skill-eager-load',
  'skill-broken-reference',
]);

/**
 * Return `true` when Doctor's detector for this kind/subtype only runs when `cwd` is non-null
 * (so a zero-match host-only recheck with `targetCwd: null` must remain Unverified).
 *
 * @param {string | null | undefined} kind
 * @param {string | null | undefined} [primaryKey]
 * @returns {boolean}
 */
export function requiresWorkspaceCwdForRecheck(kind, primaryKey = null) {
  if (isAlwaysWorkspaceDoctorKind(kind, primaryKey)) return true;
  const normKind = typeof kind === 'string' && kind.trim() ? kind.trim().toLowerCase() : '';
  const normKey = typeof primaryKey === 'string' && primaryKey.trim() ? primaryKey.trim().toLowerCase() : '';
  const baseKind = normKind.includes(':') ? normKind.slice(0, normKind.indexOf(':')) : normKind;
  if (baseKind && WORKSPACE_RECHECK_SKILL_KINDS.has(baseKind)) {
    return true;
  }
  if (
    !normKind &&
    (normKey.startsWith('skill-budget:') ||
      normKey.startsWith('skill-eager-load:') ||
      normKey.startsWith('skill-broken-reference:'))
  ) {
    return true;
  }
  if (
    normKind === 'instruction-size:startup-budget' ||
    normKind === 'instruction-size:manifest-limit' ||
    normKind === 'instruction-hygiene:duplicate-paragraph' ||
    normKind === 'instruction-hygiene:deprecated-cursorrules'
  ) {
    return true;
  }
  if (
    (normKind === 'instruction-size' || !normKind) &&
    (normKey.startsWith('instruction-size:startup-budget:') || normKey.startsWith('instruction-size:manifest-'))
  ) {
    return true;
  }
  if (
    (normKind === 'instruction-hygiene' || !normKind) &&
    (normKey.startsWith('instruction-hygiene:duplicate-paragraph:') ||
      normKey.startsWith('instruction-hygiene:deprecated-cursorrules:'))
  ) {
    return true;
  }
  return false;
}

function escapeRegExpLiteral(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build regex maskers for an origin workspace path (covering resolved, realpath, forward/backslash,
 * and home-redacted `~/...` spellings) so private workspace names never leak into session artifacts.
 *
 * @param {string | null | undefined} originCwd
 * @param {string} [homeDir]
 * @returns {RegExp[]}
 */
export function buildOriginWorkspaceMaskers(originCwd, homeDir) {
  if (typeof originCwd !== 'string' || !originCwd.trim()) return [];
  const trimmed = originCwd.trim();
  const raw = path.resolve(trimmed);
  const stripNonRoot = (/** @type {string | null | undefined} */ cand) => {
    const s = cand ? cand.replace(/[\\/]+$/, '') : '';
    const winRoot = cand ? path.win32.parse(cand).root.replace(/[\\/]+$/, '') : '';
    return !s || s === '~' || /^[A-Za-z]:$/.test(s) || (!!winRoot && s === winRoot) ? '' : s;
  };
  const variants = new Set();
  const addVariants = (/** @type {string} */ cand) => {
    const s = stripNonRoot(cand);
    if (!s) return;
    variants.add(s);
    variants.add(s.replace(/\\/g, '/'));
    if (s.includes('/')) variants.add(s.replace(/\//g, '\\'));
  };
  const cands = path.posix.isAbsolute(trimmed) || path.win32.isAbsolute(trimmed) ? [trimmed, raw, realpathSafe(raw)] : [raw, realpathSafe(raw)];
  for (const cand of cands) {
    const s = stripNonRoot(cand);
    if (!s) continue;
    addVariants(s);
    const homeRedacted = redactDoctorHomePath(cand, { homeDir });
    if (homeRedacted && homeRedacted !== cand && (homeRedacted.startsWith('~/') || homeRedacted.startsWith('~\\'))) addVariants(homeRedacted);
    const sentinel = '/__hm_ws__';
    const homeExact = redactDoctorHomePath(`${s}${sentinel}`, { homeDir });
    const exactPrefix = homeExact && homeExact.endsWith(sentinel) ? homeExact.slice(0, -sentinel.length) : '';
    if (exactPrefix.startsWith('~/') || exactPrefix.startsWith('~\\')) addVariants(exactPrefix);
  }
  const flags = process.platform === 'win32' ? 'gi' : 'g';
  return [...variants].sort((a, b) => b.length - a.length).map((v) => new RegExp(escapeRegExpLiteral(v), flags));
}

function maskOriginWorkspaceText(text, maskers) {
  if (typeof text !== 'string' || !text || !Array.isArray(maskers) || maskers.length === 0) return text;
  let out = text;
  for (const re of maskers) {
    out = out.replace(re, '<workspace>');
  }
  return out;
}

/**
 * Clean and redact a string, capping length and removing control characters.
 *
 * @param {unknown} raw
 * @param {{ homeDir?: string, maxLen?: number, singleLine?: boolean, originMaskers?: RegExp[] }} [opts]
 * @returns {string}
 * @feature secret-redaction
 * @boundary Redacts credentials, tokens, and home paths from troubleshooting session context, outbox payloads, and field-fix records before disk write or display.
 */
export function sanitizeSessionText(raw, { homeDir, maxLen = 4000, singleLine = false, originMaskers } = {}) {
  if (typeof raw !== 'string') return '';
  const preMasked = originMaskers?.length ? maskOriginWorkspaceText(raw, originMaskers) : raw;
  let text = redactSensitiveOutput(preMasked, { homeDir }).replace(CTRL_STRIP_RE, '');
  if (originMaskers?.length) text = maskOriginWorkspaceText(text, originMaskers);
  if (singleLine) {
    text = text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  } else {
    text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  }
  if (text.length > maxLen) {
    return text.slice(0, maxLen).trimEnd();
  }
  return text;
}

/**
 * Extract the canonical rule/kind id from a Doctor item.
 *
 * @param {any} item
 * @returns {string | null}
 */
export function extractDoctorItemRuleId(item) {
  const raw = item?.ruleId || item?.kind || null;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

/**
 * Extract a normalized lowercase harness identifier from a Doctor item (excluding generic scope labels).
 *
 * @param {any} item
 * @returns {string | null}
 */
export function extractDoctorItemHarnessId(item) {
  const candidates = [
    item?.harness?.id,
    typeof item?.harness === 'string' ? item.harness : null,
    item?.harnessId,
    item?.harnessName,
    item?.scope,
  ];
  for (const cand of candidates) {
    if (typeof cand !== 'string') continue;
    const norm = cand.trim().toLowerCase();
    if (norm && !GENERIC_SCOPES.has(norm)) return norm;
  }
  return null;
}

/**
 * Collect sibling Doctor findings that share the same ruleId/kind OR the same harness as `primaryItem`.
 *
 * @param {any} primaryItem
 * @param {readonly any[] | null | undefined} allItems
 * @param {{ maxSiblings?: number }} [opts]
 * @returns {any[]}
 */
export function collectSiblingDoctorFindings(primaryItem, allItems, { maxSiblings = Infinity } = {}) {
  if (!primaryItem || !Array.isArray(allItems) || allItems.length === 0) return [];
  const limit = Number.isFinite(maxSiblings) && maxSiblings > 0 ? Math.floor(maxSiblings) : Infinity;
  const primaryRule = extractDoctorItemRuleId(primaryItem);
  const primaryHarness = extractDoctorItemHarnessId(primaryItem);
  const primaryKey = primaryItem?.key ?? null;
  const siblings = [];
  for (const cand of allItems) {
    if (!cand || cand === primaryItem) continue;
    if (primaryKey !== null && cand.key === primaryKey) continue;
    const candRule = extractDoctorItemRuleId(cand);
    const candHarness = extractDoctorItemHarnessId(cand);
    const sameRule = Boolean(primaryRule && candRule && candRule === primaryRule);
    const sameHarness = Boolean(primaryHarness && candHarness && candHarness === primaryHarness);
    if (sameRule || sameHarness) {
      siblings.push(cand);
      if (siblings.length >= limit) break;
    }
  }
  return siblings;
}

function isStrictNonHomeAncestorDir(candidateDir, childDir, resolvedHomeDirs) {
  if (!candidateDir || !childDir) return false;
  if (candidateDir === childDir) return false;
  if (candidateDir === path.parse(candidateDir).root) return false;
  if (resolvedHomeDirs.has(candidateDir)) return false;
  // Never treat hidden global config directories directly under home (e.g. ~/.claude, ~/.codex, ~/.config)
  // as workspace ancestors when hm is launched inside a subdirectory like ~/.claude/skills/my-skill.
  if (resolvedHomeDirs.has(path.dirname(candidateDir)) && path.basename(candidateDir).startsWith('.')) {
    return false;
  }
  return isPathInsideDir(childDir, candidateDir);
}

/**
 * Determine whether a Doctor item is workspace-scoped (`'workspace'`) or host-scoped (`'host'`).
 * Preserves workspace scan provenance for explicit workspace tags, descendant files, and
 * ancestor-chain workspace files (e.g. `repo/AGENTS.md` when hm runs in `repo/packages/app`).
 *
 * @param {any} item
 * @param {string | null | undefined} [originCwd]
 * @param {{ homeDir?: string }} [opts]
 * @returns {'host' | 'workspace'}
 */
export function inferDoctorTriggerScope(item, originCwd = null, opts = {}) {
  if (!item || typeof item !== 'object') return 'host';
  const scopeStr = typeof item.scope === 'string' ? item.scope.trim().toLowerCase() : '';
  if (scopeStr === 'workspace' || scopeStr === 'project' || item.isWorkspace === true || item.workspace === true) {
    return 'workspace';
  }
  const kind = extractDoctorItemRuleId(item) || (typeof item.kind === 'string' ? item.kind : null);
  const key = typeof item.key === 'string' ? item.key : null;
  if (isAlwaysWorkspaceDoctorKind(kind, key)) {
    return 'workspace';
  }
  const rawPath = item.path || item.file || item.configPath || null;
  if (typeof rawPath === 'string' && rawPath.trim() && typeof originCwd === 'string' && originCwd.trim()) {
    const rawHome = typeof opts?.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : os.homedir();
    const resolvedHomeDirs = new Set();
    if (rawHome) {
      const lexHome = path.resolve(rawHome);
      resolvedHomeDirs.add(lexHome);
      const realHome = realpathSafe(lexHome);
      if (realHome) resolvedHomeDirs.add(realHome);
    }

    const lexicalCwd = path.resolve(originCwd);
    const lexicalTarget = path.resolve(rawPath);
    if (isPathInsideDir(lexicalTarget, lexicalCwd)) {
      return 'workspace';
    }
    const lexicalTargetDir = path.dirname(lexicalTarget);
    if (isStrictNonHomeAncestorDir(lexicalTargetDir, lexicalCwd, resolvedHomeDirs)) {
      return 'workspace';
    }
    const resolvedCwd = realpathSafe(lexicalCwd) || lexicalCwd;
    const realParent = realpathSafe(lexicalTargetDir);
    const resolvedTarget =
      realpathSafe(lexicalTarget) ||
      (realParent ? path.join(realParent, path.basename(lexicalTarget)) : lexicalTarget);
    if (isPathInsideDir(resolvedTarget, resolvedCwd)) {
      return 'workspace';
    }
    const resolvedTargetDir = realParent || path.dirname(resolvedTarget);
    if (isStrictNonHomeAncestorDir(resolvedTargetDir, resolvedCwd, resolvedHomeDirs)) {
      return 'workspace';
    }
  }
  return 'host';
}

/**
 * Project one Doctor finding into a strictly redacted JSON-safe summary.
 *
 * @param {any} item
 * @param {{ homeDir?: string, originMaskers?: RegExp[] }} [opts]
 * @returns {Record<string, any>}
 */
function projectRedactedDoctorItem(item, { homeDir, originMaskers } = {}) {
  const kind = sanitizeSessionText(item?.kind || 'unknown', { homeDir, maxLen: 120, singleLine: true, originMaskers }) || 'unknown';
  const ruleId = sanitizeSessionText(item?.ruleId || kind, { homeDir, maxLen: 120, singleLine: true, originMaskers }) || kind;
  const severity = sanitizeSessionText(String(item?.severity || 'warn').toLowerCase(), { homeDir, maxLen: 32, singleLine: true }) || 'warn';
  const fixTier = sanitizeSessionText(item?.fixTier || 'manual-guided', { homeDir, maxLen: 64, singleLine: true }) || 'manual-guided';
  const harness = extractDoctorItemHarnessId(item) || null;
  const rawPath = item?.path || item?.file || item?.configPath || null;
  const safePath = typeof rawPath === 'string' && rawPath.trim()
    ? maskOriginWorkspaceText(redactDoctorHomePath(maskOriginWorkspaceText(rawPath, originMaskers), { homeDir }), originMaskers)
    : null;
  const isHookKind = kind.startsWith('hook-');
  const isStatuslineKind = kind.startsWith('statusline-');
  const unsafeSkillName =
    Boolean(item?.skill && typeof item.skill === 'object') && !isShellSafeSkillName(item.skill.name);
  const title = unsafeSkillName
    ? `${kind} (skill name omitted: it has characters that are unsafe in a shell command)`
    : maskOriginWorkspaceText(redactDoctorText(maskOriginWorkspaceText(String(item?.title || kind), originMaskers), { homeDir }), originMaskers).replace(/[\r\n\t]+/g, ' ').trim();
  const subtitle = item?.subtitle
    ? maskOriginWorkspaceText(redactDoctorText(maskOriginWorkspaceText(String(item.subtitle), originMaskers), { homeDir }), originMaskers).replace(/[\r\n\t]+/g, ' ').trim()
    : null;
  const detail = item?.detail && !unsafeSkillName && !isHookKind && !isStatuslineKind
    ? maskOriginWorkspaceText(redactDoctorText(maskOriginWorkspaceText(String(item.detail), originMaskers), { homeDir }), originMaskers).replace(/[\r\n\t]+/g, ' ').trim()
    : null;
  const steps = buildTier3RemediationSteps(item, { homeDir, fixTier }).map((s) =>
    maskOriginWorkspaceText(redactDoctorText(maskOriginWorkspaceText(String(s), originMaskers), { homeDir }), originMaskers)
  );
  return {
    key: unsafeSkillName
      ? `${kind}:[unsafe-skill-name]`
      : typeof item?.key === 'string'
        ? sanitizeSessionText(item.key, { homeDir, maxLen: 160, singleLine: true, originMaskers })
        : null,
    kind,
    ruleId,
    severity,
    fixTier,
    harness,
    title,
    subtitle,
    detail,
    path: safePath,
    line: Number.isInteger(item?.line) ? item.line : null,
    column: Number.isInteger(item?.column) ? item.column : null,
    steps,
  };
}

function chooseSafeFence(text) {
  let longest = 0;
  let cur = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '`') {
      cur++;
      if (cur > longest) longest = cur;
    } else {
      cur = 0;
    }
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

/**
 * Build the compact (<= 70 lines) AGENTS.md / CLAUDE.md instructions for the scratch workspace.
 *
 * @param {{ allowWrite?: boolean, trigger?: string, triggerScope?: string }} [opts]
 * @returns {string}
 */
export function buildTroubleshootWorkspaceInstructions({ allowWrite = true, trigger = 'doctor-item', triggerScope = 'host' } = {}) {
  const writeNote = allowWrite
    ? 'Write tools (`hm_backup_create`, `hm_doctor_fix`) are enabled via `hm_troubleshoot` MCP.'
    : 'Read-only MCP mode: inspect and guide fixes without mutating via `hm_doctor_fix`.';
  return [
    '# Harness Manager (`hm`) Troubleshooting Sandbox',
    '',
    'This directory is an isolated temporary scratch workspace created by `hm`.',
    "It is NOT the user's project repository.",
    '',
    '## Start Here',
    '- Read `context.md` (and `context.json`, schema `hm-troubleshoot-context-v1`) for full redacted diagnostics.',
    `- Trigger: \`${trigger}\` (scope: \`${triggerScope}\`). ${writeNote}`,
    '- Never scan or treat this scratch directory as a user workspace.',
    '',
    '## Available `hm` MCP Tools (`hm_troubleshoot`)',
    '- `hm_session_context` — read the full redacted session context and sibling findings.',
    '- `hm_doctor_recheck` — re-run targeted Doctor checks after a fix and notify the live `hm` TUI.',
    "- `hm_session_draft_bug` — queue a redacted bug draft for the user to review in `hm`'s Preview modal.",
    '- `hm_session_report_fix` — verify the fix, log a redacted field-fix record, and open the Field Fix / Rule Improvement preview modal.',
    '- Standard `hm` diagnostic tools (`hm_doctor`, `hm_status`, `hm_ecosystem`, `hm_skills`, `hm_mcp_list`, `hm_hooks`, `hm_lsp_list`, `hm_backups_list`, `hm_backup_diff`, `hm_ps`, `hm_wsl_status`).',
    '',
    '## Non-MCP CLI Fallback',
    'If MCP tools are unavailable in this harness, pipe JSON to:',
    '- `hm troubleshoot-report recheck --json-stdin`',
    '- `hm troubleshoot-report bug --json-stdin`',
    '- `hm troubleshoot-report fix --json-stdin`',
    '',
    '## Safety & Return-Loop Rules',
    '- NEVER print, echo, copy, or request raw secrets, API keys, Bearer tokens, JWTs, or private keys.',
    '- NEVER run `gh issue create`, `hm bug-report --gh`, or `hm bug-report --open` directly.',
    '- Always submit bug drafts via `hm_session_draft_bug` (or `hm troubleshoot-report bug --json-stdin`) so the user reviews every word in `hm` before anything leaves their machine.',
    '- When you resolve an issue, call `hm_doctor_recheck` and `hm_session_report_fix` so `hm` verifies the fix and records anonymized rule-improvement feedback.',
    '',
  ].join('\n');
}

/**
 * Build redacted context JSON and Markdown for a troubleshooting session.
 * Bounds the shared `contextObj` to `TROUBLESHOOT_CONTEXT_MAX_BYTES` first, then renders
 * `context.md` from that bounded context and enforces the same UTF-8 byte budget on Markdown.
 *
 * @param {Record<string, any>} opts
 * @returns {{ contextObj: Record<string, any>, contextJson: string, contextMd: string, primaryMeta: Record<string, any> }}
 */
export function buildSessionContextArtifacts(opts) {
  const { contextObj, renderMarkdown, primaryMeta } = buildRawSessionContextArtifacts(opts);
  const boundedJson = fitContextJsonToByteCap(contextObj, TROUBLESHOOT_CONTEXT_MAX_BYTES);
  const boundedMd = fitContextMarkdownToByteCap(renderMarkdown(contextObj), TROUBLESHOOT_CONTEXT_MAX_BYTES);
  return { contextObj, contextJson: boundedJson, contextMd: boundedMd, primaryMeta };
}

/**
 * Truncate UTF-8 string to fit within `maxBytes` without splitting surrogate pairs.
 *
 * @param {string} str
 * @param {number} maxBytes
 * @returns {string}
 */
function truncateUtf8Bytes(str, maxBytes) {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(str.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0 && str.charCodeAt(lo - 1) >= 0xd800 && str.charCodeAt(lo - 1) <= 0xdbff) lo--;
  return str.slice(0, lo);
}

/**
 * Keep rendered `context.md` strictly within `maxBytes` (accounting for trailing newline).
 *
 * @param {string} md
 * @param {number} [maxBytes]
 * @returns {string}
 */
function fitContextMarkdownToByteCap(md, maxBytes = TROUBLESHOOT_CONTEXT_MAX_BYTES) {
  const budget = Math.max(256, maxBytes - 1);
  if (Buffer.byteLength(md, 'utf8') <= budget) return md;
  const suffix = '\n... [truncated]';
  const body = truncateUtf8Bytes(md, Math.max(0, budget - Buffer.byteLength(suffix, 'utf8')));
  return `${body}${suffix}`;
}

/**
 * Ensure serialized `context.json` stays within `maxBytes` (512 KiB) so `readTroubleshootSessionContext`
 * never fails on wide/multi-byte modal output. Mutates `contextObj` to mark truncation when trimmed.
 *
 * @param {Record<string, any>} contextObj
 * @param {number} [maxBytes]
 * @returns {string}
 */
export function fitContextJsonToByteCap(contextObj, maxBytes = TROUBLESHOOT_CONTEXT_MAX_BYTES) {
  const serialize = () => `${JSON.stringify(contextObj, null, 2)}\n`;
  let json = serialize();
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) return json;

  if (Array.isArray(contextObj?.primary?.lines)) {
    contextObj.primary.truncatedHead = true;
    contextObj.truncated = true;
    while (contextObj.primary.lines.length > 1 && Buffer.byteLength(json, 'utf8') > maxBytes) {
      const drop = Math.max(1, Math.floor(contextObj.primary.lines.length / 4));
      contextObj.primary.lines.splice(0, drop);
      json = serialize();
    }
    if (Buffer.byteLength(json, 'utf8') > maxBytes && contextObj.primary.lines.length === 1) {
      const fullLine = String(contextObj.primary.lines[0]);
      const suffix = '… [truncated]';
      let lo = 0;
      let hi = fullLine.length;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        contextObj.primary.lines[0] = `${fullLine.slice(0, mid)}${suffix}`;
        if (Buffer.byteLength(serialize(), 'utf8') <= maxBytes) lo = mid;
        else hi = mid - 1;
      }
      if (lo > 0 && fullLine.charCodeAt(lo - 1) >= 0xd800 && fullLine.charCodeAt(lo - 1) <= 0xdbff) lo--;
      contextObj.primary.lines[0] = `${fullLine.slice(0, lo)}${suffix}`;
      json = serialize();
      if (Buffer.byteLength(json, 'utf8') > maxBytes) {
        contextObj.primary.lines = [];
        json = serialize();
      }
    }
  }
  if (Array.isArray(contextObj?.siblings) && Buffer.byteLength(json, 'utf8') > maxBytes) {
    contextObj.truncated = true;
    const allSiblings = contextObj.siblings;
    let lo = 0;
    let hi = allSiblings.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      contextObj.siblings = allSiblings.slice(0, mid);
      if (Buffer.byteLength(serialize(), 'utf8') <= maxBytes) lo = mid;
      else hi = mid - 1;
    }
    contextObj.siblings = allSiblings.slice(0, lo);
    json = serialize();
  }
  if (Buffer.byteLength(json, 'utf8') > maxBytes && contextObj?.primary && typeof contextObj.primary === 'object') {
    contextObj.truncated = true;
    for (const field of ['detail', 'subtitle', 'title']) {
      if (typeof contextObj.primary[field] === 'string' && Buffer.byteLength(json, 'utf8') > maxBytes) {
        contextObj.primary[field] = truncateUtf8Bytes(contextObj.primary[field], 1024);
        json = serialize();
      }
    }
  }
  return json;
}

function redactBoundedModalLines(rawLines, { homeDir, originMaskers, truncatedHead = false }) {
  const physical = rawLines
    .map((l) => String(l ?? ''))
    .join('\n')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  while (physical.length > 0 && physical[physical.length - 1] === '') physical.pop();
  const totalLines = physical.length;
  if (totalLines === 0) {
    return { lines: [], totalLines: 0, truncatedHead: Boolean(truncatedHead), truncated: false };
  }

  // Redact BEFORE applying the 400-line cutoff so multiline secrets (e.g. JSON arrays, YAML blocks,
  // PEM blocks) that start before line N-400 are scrubbed with full key/header context intact.
  // If raw output exceeds 512 Ki chars, omit it fail-closed because slicing the head before
  // structural secret filtering could discard an opening `"password": [` while retaining array values.
  const maxRedactChars = TROUBLESHOOT_CONTEXT_MAX_BYTES;
  const fullText = physical.join('\n');
  const preMasked = originMaskers?.length ? maskOriginWorkspaceText(fullText, originMaskers) : fullText;
  if (preMasked.length > maxRedactChars) {
    return {
      lines: ['[... oversized output omitted (> 512 KiB): safe structural secret redaction cannot be guaranteed ...]'],
      totalLines,
      truncatedHead: true,
      truncated: true,
    };
  }
  const redactedText = redactSensitiveOutput(preMasked, {
    homeDir,
    truncatedHead: Boolean(truncatedHead),
    maxInputChars: maxRedactChars,
  });
  const finalMasked = originMaskers?.length ? maskOriginWorkspaceText(redactedText, originMaskers) : redactedText;
  const redactedLines = finalMasked.replace(/\r\n?/g, '\n').split('\n');
  while (redactedLines.length > 0 && redactedLines[redactedLines.length - 1] === '') redactedLines.pop();

  const exceededLineCap = redactedLines.length > TROUBLESHOOT_MAX_MODAL_LINES;
  const capped = exceededLineCap ? redactedLines.slice(-TROUBLESHOOT_MAX_MODAL_LINES) : redactedLines;
  return {
    lines: capped,
    totalLines: Math.max(totalLines, redactedLines.length),
    truncatedHead: Boolean(truncatedHead) || exceededLineCap,
    truncated: false,
  };
}

function buildRawSessionContextArtifacts(opts) {
  const homeDir = opts.homeDir;
  const originMaskers = buildOriginWorkspaceMaskers(opts.redactCwd || opts.originCwd, homeDir);
  const trigger = opts.trigger === 'run-modal' || opts.trigger === 'text-modal' ? opts.trigger : 'doctor-item';
  const triggerScope = opts.triggerScope === 'workspace' ? 'workspace' : 'host';
  const envInfo = {
    appVersion: sanitizeSessionText(String(opts.appVersion || 'unknown'), { homeDir, maxLen: 48, singleLine: true }),
    platform: String(opts.platform || process.platform),
    arch: String(opts.arch || process.arch),
    nodeVersion: String(opts.nodeVersion || process.version),
  };

  if (trigger === 'doctor-item' && opts.item && typeof opts.item === 'object') {
    const primary = projectRedactedDoctorItem(opts.item, { homeDir, originMaskers });
    const rawSiblings = Array.isArray(opts.siblingItems)
      ? opts.siblingItems
      : collectSiblingDoctorFindings(opts.item, opts.allDoctorItems);
    const contextObj = {
      schema: TROUBLESHOOT_CONTEXT_SCHEMA,
      sessionId: opts.sessionId,
      createdAt: opts.createdAtIso,
      trigger,
      triggerScope,
      allowWrite: Boolean(opts.allowWrite),
      environment: envInfo,
      primary,
      siblings: [],
    };
    // Project siblings incrementally so huge inventories stop as soon as the 512 KiB context byte cap is reached.
    let usedBytes = Buffer.byteLength(`${JSON.stringify(contextObj, null, 2)}\n`, 'utf8') + 32;
    for (const rawSibling of rawSiblings) {
      const projected = projectRedactedDoctorItem(rawSibling, { homeDir, originMaskers });
      const entryLines = JSON.stringify(projected, null, 2).split('\n').length;
      const entryBytes = Buffer.byteLength(JSON.stringify(projected, null, 2), 'utf8') + entryLines * 4 + 4;
      if (usedBytes + entryBytes > TROUBLESHOOT_CONTEXT_MAX_BYTES) {
        contextObj.truncated = true;
        break;
      }
      contextObj.siblings.push(projected);
      usedBytes += entryBytes;
    }
    const primaryForPrompt = primary.kind.startsWith('statusline-')
      ? { ...opts.item, detail: undefined }
      : opts.item;
    const primaryMd = buildRedactedDoctorHandoffPrompt(primaryForPrompt, {
      homeDir,
      fixTier: opts.item.fixTier || primary.fixTier,
      appVersion: envInfo.appVersion,
      platform: envInfo.platform,
      arch: envInfo.arch,
      nodeVersion: envInfo.nodeVersion,
    });
    const renderMarkdown = (boundedCtx) => {
      const mdParts = [primaryMd];
      const keptSiblings = Array.isArray(boundedCtx?.siblings) ? boundedCtx.siblings : [];
      if (keptSiblings.length > 0) {
        mdParts.push('', `## Sibling Findings (${keptSiblings.length})`, '');
        for (const s of keptSiblings) {
          const loc = s.path ? ` (${s.path}${s.line ? `:${s.line}` : ''})` : '';
          const hStr = s.harness ? ` [${s.harness}]` : '';
          mdParts.push(`- **${s.severity.toUpperCase()}** \`${s.ruleId}\`${hStr}: ${s.title}${loc}`);
          if (s.subtitle) mdParts.push(`  - Context: ${s.subtitle}`);
          if (s.detail) mdParts.push(`  - Detail: ${s.detail}`);
        }
      }
      const rawMd = maskOriginWorkspaceText(mdParts.join('\n'), originMaskers);
      return maskOriginWorkspaceText(
        redactSensitiveOutput(rawMd, { homeDir, maxInputChars: TROUBLESHOOT_CONTEXT_MAX_BYTES }),
        originMaskers
      );
    };
    return {
      contextObj,
      renderMarkdown,
      primaryMeta: {
        primaryKind: primary.kind,
        primaryRuleId: primary.ruleId,
        primaryHarness: primary.harness,
        primaryKey: primary.key,
      },
    };
  }

  const rawLines = Array.isArray(opts.lines)
    ? opts.lines.map((l) => String(l ?? ''))
    : typeof opts.bundle === 'string' && opts.bundle
      ? opts.bundle.split(/\r?\n/)
      : [];
  const modalOut = redactBoundedModalLines(rawLines, {
    homeDir,
    originMaskers,
    truncatedHead: Boolean(opts.truncatedHead),
  });
  const cleanTitle =
    sanitizeSessionText(opts.title || 'Harness Manager Output', { homeDir, maxLen: 200, singleLine: true, originMaskers }) ||
    'Harness Manager Output';
  const cleanCmd = opts.commandLabel
    ? sanitizeSessionText(opts.commandLabel, { homeDir, maxLen: 300, singleLine: true, originMaskers })
    : null;
  const cleanSignal = opts.signal
    ? sanitizeSessionText(String(opts.signal), { homeDir, maxLen: 32, singleLine: true, originMaskers })
    : null;

  const renderMarkdown = (boundedCtx) => {
    const keptLines = Array.isArray(boundedCtx?.primary?.lines) ? boundedCtx.primary.lines : [];
    const totalCount = Number.isInteger(boundedCtx?.primary?.totalLines) ? boundedCtx.primary.totalLines : keptLines.length;
    const outputBody = keptLines.length > 0 ? keptLines.join('\n') : '(no output captured)';
    const fence = chooseSafeFence(outputBody);
    const heading = boundedCtx?.primary?.truncatedHead || totalCount > keptLines.length
      ? `### Output (last ${keptLines.length} of ${totalCount} lines)`
      : `### Output (${keptLines.length} ${keptLines.length === 1 ? 'line' : 'lines'})`;
    const mdLines = [
      '# Harness Manager (`hm`) Troubleshooting Context',
      '',
      `- **Trigger:** \`${trigger}\``,
      `- **Title:** ${boundedCtx?.primary?.title || cleanTitle}`,
      ...(cleanCmd ? [`- **Command:** \`${cleanCmd.replace(/`/g, "'")}\``] : []),
      ...(Number.isInteger(opts.exitCode) ? [`- **Exit Code:** ${opts.exitCode}`] : []),
      ...(cleanSignal ? [`- **Signal:** ${cleanSignal}`] : []),
      `- **Environment:** hm v${envInfo.appVersion} | ${envInfo.platform} (${envInfo.arch}) | Node ${envInfo.nodeVersion}`,
      '',
      heading,
      `${fence}text`,
      outputBody,
      fence,
    ];
    return mdLines.join('\n');
  };

  return {
    contextObj: {
      schema: TROUBLESHOOT_CONTEXT_SCHEMA,
      sessionId: opts.sessionId,
      createdAt: opts.createdAtIso,
      trigger,
      triggerScope,
      allowWrite: Boolean(opts.allowWrite),
      environment: envInfo,
      ...(modalOut.truncated ? { truncated: true } : {}),
      primary: {
        title: cleanTitle,
        commandLabel: cleanCmd,
        ok: typeof opts.ok === 'boolean' ? opts.ok : null,
        cancelled: Boolean(opts.cancelled),
        exitCode: Number.isInteger(opts.exitCode) ? opts.exitCode : null,
        signal: cleanSignal,
        truncatedHead: modalOut.truncatedHead,
        totalLines: modalOut.totalLines,
        lines: modalOut.lines,
      },
      siblings: [],
    },
    renderMarkdown,
    primaryMeta: { primaryKind: null, primaryRuleId: null, primaryHarness: null, primaryKey: null },
  };
}

/**
 * Format a redacted bug-draft event into Markdown body sections for `hm`'s Bug Report Preview modal.
 *
 * @param {Record<string, any>} event
 * @param {{ homeDir?: string }} [opts]
 * @returns {{ title: string, sections: string[] }}
 */
export function formatTroubleshootBugDraftPreview(event, { homeDir } = {}) {
  const title = sanitizeSessionText(event?.title || 'Bug report from troubleshooting session', {
    homeDir,
    maxLen: 140,
    singleLine: true,
  });
  const sections = ['### Description', sanitizeSessionText(event?.summary || '(no summary provided)', { homeDir, maxLen: 4000 })];
  if (event?.ruleId || event?.harness) {
    sections.push('', '### Diagnostic Context');
    if (event.ruleId) sections.push(`- **Rule / Kind:** \`${sanitizeSessionText(event.ruleId, { homeDir, maxLen: 120, singleLine: true })}\``);
    if (event.harness) sections.push(`- **Harness:** \`${sanitizeSessionText(event.harness, { homeDir, maxLen: 120, singleLine: true })}\``);
  }
  if (event?.rootCause) {
    sections.push('', '### Root Cause', sanitizeSessionText(event.rootCause, { homeDir, maxLen: 2000 }));
  }
  if (Array.isArray(event?.reproSteps) && event.reproSteps.length > 0) {
    sections.push('', '### Reproduction Steps');
    event.reproSteps.forEach((step, idx) => {
      sections.push(`${idx + 1}. ${sanitizeSessionText(step, { homeDir, maxLen: 400, singleLine: true })}`);
    });
  }
  if (event?.expectedBehavior || event?.actualBehavior) {
    sections.push('', '### Expected vs. Actual');
    if (event.expectedBehavior) sections.push(`- **Expected:** ${sanitizeSessionText(event.expectedBehavior, { homeDir, maxLen: 1000 })}`);
    if (event.actualBehavior) sections.push(`- **Actual:** ${sanitizeSessionText(event.actualBehavior, { homeDir, maxLen: 1000 })}`);
  }
  return { title, sections };
}

/**
 * Format a redacted fix-report event into Markdown body sections for the `"Field Fix / Rule Improvement"` preview modal.
 *
 * @param {Record<string, any>} event
 * @param {{ homeDir?: string }} [opts]
 * @returns {{ title: string, statusLabel: string, sections: string[] }}
 */
export function formatFieldFixPreview(event, { homeDir } = {}) {
  const statusLabel =
    event?.verifiedStatus === 'resolved'
      ? 'Resolved'
      : event?.verifiedStatus === 'still-detected'
        ? 'Still detected'
        : 'Unverified';
  const ruleTag = event?.ruleId ? ` (${sanitizeSessionText(event.ruleId, { homeDir, maxLen: 80, singleLine: true })})` : '';
  const title = sanitizeSessionText(`Field Fix / Rule Improvement${ruleTag}: ${event?.summary || 'Doctor fix report'}`, {
    homeDir,
    maxLen: 140,
    singleLine: true,
  });
  const sections = [
    '### Verification Status',
    `- **Doctor Recheck:** ${statusLabel}${Number.isInteger(event?.remainingCount) ? ` (${event.remainingCount} matching finding(s) remaining)` : ''}`,
    ...(event?.ruleId ? [`- **Rule / Kind:** \`${sanitizeSessionText(event.ruleId, { homeDir, maxLen: 120, singleLine: true })}\``] : []),
    ...(event?.harness ? [`- **Harness:** \`${sanitizeSessionText(event.harness, { homeDir, maxLen: 120, singleLine: true })}\``] : []),
    '',
    '### Fix Summary',
    sanitizeSessionText(event?.summary || '(no summary provided)', { homeDir, maxLen: 2000 }),
  ];
  if (event?.rootCause) {
    sections.push('', '### Root Cause', sanitizeSessionText(event.rootCause, { homeDir, maxLen: 2000 }));
  }
  if (Array.isArray(event?.stepsTaken) && event.stepsTaken.length > 0) {
    sections.push('', '### Steps Taken');
    event.stepsTaken.forEach((step, idx) => {
      sections.push(`${idx + 1}. ${sanitizeSessionText(step, { homeDir, maxLen: 400, singleLine: true })}`);
    });
  }
  if (event?.ruleImprovement) {
    sections.push('', '### Suggested Rule / Doctor Improvement', sanitizeSessionText(event.ruleImprovement, { homeDir, maxLen: 2000 }));
  }
  return { title, statusLabel, sections };
}

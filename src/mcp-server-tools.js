// Focused `hm mcp-server` tools (Issue #405): bounded read-only list tools, the read-only backup
// diff and WSL status tools, and the opt-in `--allow-write` tools.
// Zero runtime dependencies; Node.js >= 20 ESM.

import { contains, counts, filterServers, flag, textFilter } from './mcp-diagnostics.js';
import { explainDoctorRule } from './mcp-doctor-explain.js';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIRM_KINDS } from './mcp-confirmation.js';
import { handleConfirmedFix } from './mcp-confirmed-fix.js';
import { handleMcpBackupDiff, handleMcpBackupLog } from './mcp-backup-tools.js';
export { MCP_TOOL_OUTPUT_SCHEMAS } from './mcp-tool-schemas.js';

export const DEFAULT_LIST_LIMIT = 100;
export const MAX_LIST_LIMIT = 500;
const DEFAULT_DIFF_MAX_LINES = 400;
const MAX_DIFF_MAX_LINES = 2000;
export const MAX_DIFF_FILES = 100;
const MAX_DIFF_LINE_CHARS = 2000;
const MAX_TEXT_FIELD_CHARS = 300;
const MAX_FIX_RECORDS = 200;

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const LIMIT_PROPERTY = Object.freeze({
  type: 'integer',
  minimum: 1,
  maximum: MAX_LIST_LIMIT,
  description: `Maximum number of records to return (default: ${DEFAULT_LIST_LIMIT}).`,
});

const CWD_PROPERTY = Object.freeze({
  type: 'string',
  minLength: 1,
  maxLength: 1024,
  description: 'Optional local workspace directory for workspace-scoped detection.',
});

/**
 * Tier 1 (`safe-auto`) Doctor fix kinds that `hm_doctor_fix` may apply. `repair` is Tier 1 in the
 * CLI but reinstalls a harness through a package manager (network, installer scripts), so the MCP
 * server never runs it.
 */
const MCP_TIER1_FIX_KINDS = Object.freeze([
  'auth-perms',
  'hook-crlf',
  'path-hygiene',
  'stale-lock',
  'artifact',
  'path',
  'not-in-path',
  'lsp-off-path',
  'cache-bloat',
]);
const MCP_TIER1_FIX_KIND_SET = new Set(MCP_TIER1_FIX_KINDS);
/**
 * The skill drift fix (#584) runs separately, and only when the caller names it with
 * `kind`: `skill-override` relinks drifted skill copies that are identical to, or strictly older
 * than, the canonical copy. Copies that may hold local edits stay untouched.
 */
const SKILL_OVERRIDE_KIND = 'skill-override';
const CONFIRM_WITH_DIFF_TIER = 'confirm-with-diff';
const MCP_DOCTOR_PLAN_KINDS = Object.freeze([...MCP_TIER1_FIX_KINDS, SKILL_OVERRIDE_KIND]);
export const MCP_DOCTOR_FIX_KINDS = Object.freeze([...MCP_DOCTOR_PLAN_KINDS, ...CONFIRM_KINDS]);
const MCP_DOCTOR_PLAN_KIND_SET = new Set(MCP_DOCTOR_PLAN_KINDS);
const MAX_FIX_DIFF_CHARS = 4000;
const SAFE_AUTO_TIER = 'safe-auto';
/** `hm_backup_create` snapshots are prunable (#644); `manual` ones are kept until a user prunes them. */
export const MCP_BACKUP_TRIGGER = 'auto:mcp-backup';

/** Read-only tools added by Issue #405 (advertised with or without `--allow-write`). */
export const MCP_EXTRA_READ_TOOL_DEFINITIONS = Object.freeze([
  Object.freeze({
    name: 'hm_skills',
    title: 'Harness Manager Skills',
    description:
      'List installed agent skills with scopes, versions, and duplicate/override state (strictly read-only, secret-redacted, bounded).',
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        duplicatesOnly: flag, overridesOnly: flag, scope: textFilter,
        query: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: 'Case-insensitive substring filter on the skill id or name.',
        },
        limit: LIMIT_PROPERTY,
        cwd: CWD_PROPERTY,
      },
      additionalProperties: false,
    }),
    annotations: READ_ONLY_ANNOTATIONS,
  }),
  Object.freeze({
    name: 'hm_mcp_list',
    title: 'Harness Manager MCP Servers',
    description:
      'List configured MCP servers per harness, or cross-harness sync groups; remote endpoints keep only their origin (strictly read-only, secret-redacted, bounded).',
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        name: textFilter, harness: textFilter, brokenOnly: flag, missingOnly: flag,
        grouped: {
          type: 'boolean',
          description: 'Return cross-harness sync groups instead of per-harness server entries (default: false).',
        },
        limit: LIMIT_PROPERTY,
        cwd: CWD_PROPERTY,
      },
      additionalProperties: false,
    }),
    annotations: READ_ONLY_ANNOTATIONS,
  }),
  Object.freeze({
    name: 'hm_lsp_list',
    title: 'Harness Manager Language Servers',
    description:
      'List detected Language Servers (LSPs) with PATH and config state; no LSP binary is executed (strictly read-only, secret-redacted, bounded).',
    inputSchema: Object.freeze({
      type: 'object',
      properties: { limit: LIMIT_PROPERTY, cwd: CWD_PROPERTY },
      additionalProperties: false,
    }),
    annotations: READ_ONLY_ANNOTATIONS,
  }),
  Object.freeze({
    name: 'hm_hooks',
    title: 'Harness Manager Hooks',
    description:
      'List configured harness hooks and plugins; a command keeps only its executable name and a URL only its origin (strictly read-only, secret-redacted, bounded).',
    inputSchema: Object.freeze({
      type: 'object',
      properties: { limit: LIMIT_PROPERTY, cwd: CWD_PROPERTY },
      additionalProperties: false,
    }),
    annotations: READ_ONLY_ANNOTATIONS,
  }),
  Object.freeze({
    name: 'hm_backup_diff',
    title: 'Harness Manager Backup Diff',
    description:
      'Show a secret-redacted unified diff between a backup snapshot and either live files (`against: "live"`, default) or another snapshot (`against: "<id>"` or `"prev"`); takes no store lock and migrates nothing (strictly read-only, bounded).',
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        id: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Snapshot id from `hm_backups_list`.',
        },
        against: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Comparison target: `"live"` (default), `"prev"` (previous snapshot), or another snapshot id/ref.',
        },
        path: {
          type: 'string',
          minLength: 1,
          maxLength: 1024,
          description: 'Optional file path (or unique path suffix / `$PROFILE`) inside the snapshot to diff.',
        },
        maxLines: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_DIFF_MAX_LINES,
          description: `Maximum diff lines across all files (default: ${DEFAULT_DIFF_MAX_LINES}).`,
        },
      },
      required: ['id'],
      additionalProperties: false,
    }),
    annotations: READ_ONLY_ANNOTATIONS,
  }),
  Object.freeze({
    name: 'hm_backup_log',
    title: 'Harness Manager Backup Log',
    description:
      'Show a `git log --stat`-style backup snapshot timeline with per-snapshot change counts, or distinct revision history for a specific file path (including shell startup profiles like `~/.zshrc` or `$PROFILE`); takes no store lock and migrates nothing (strictly read-only, bounded).',
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        path: {
          type: 'string',
          minLength: 1,
          maxLength: 1024,
          description: 'Optional file path, unique suffix, or `$PROFILE` to return distinct per-file revision history.',
        },
        harness: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Optional harness filter (e.g. `claude`, `codex`, `gemini`, `opencode`, `cursor`, `hermes`, or `shell`).',
        },
        trigger: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Optional trigger filter (`manual`, `auto`, `pre-op`, `pre-restore`, or exact trigger name).',
        },
        limit: LIMIT_PROPERTY,
      },
      additionalProperties: false,
    }),
    annotations: READ_ONLY_ANNOTATIONS,
  }),
  Object.freeze({
    name: 'hm_wsl_status',
    title: 'Harness Manager WSL Status',
    description:
      'List WSL distros with their state and the last cached harness scan; never starts a stopped distro and never probes inside one (strictly read-only, secret-redacted).',
    inputSchema: Object.freeze({
      type: 'object',
      properties: {},
      additionalProperties: false,
    }),
    annotations: READ_ONLY_ANNOTATIONS,
  }),
  Object.freeze({
    name: 'hm_doctor_plan', title: 'Preview Doctor fixes',
    description: 'Preview eligible fixes and redacted diffs without applying changes or taking backups.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      kind: { type: 'string', enum: [...MCP_DOCTOR_PLAN_KINDS] }, cwd: CWD_PROPERTY,
    } },
    annotations: READ_ONLY_ANNOTATIONS,
  }),
  Object.freeze({
    name: 'hm_doctor_explain', title: 'Explain a Doctor rule',
    description: 'Look up rule guidance, severity, fix tier, remediation and verification without a host scan.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['kind'],
      properties: { kind: textFilter, subrule: textFilter } },
    annotations: READ_ONLY_ANNOTATIONS,
  }),
  Object.freeze({
    name: 'hm_mcp_health', title: 'Audit MCP registrations',
    description: 'Check local registrations, missing commands and stale paths without starting any servers.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    annotations: READ_ONLY_ANNOTATIONS,
  }),
]);

/** Write tools: registered and advertised ONLY when the server runs with `--allow-write`. */
export const MCP_WRITE_TOOL_DEFINITIONS = Object.freeze([
  Object.freeze({
    name: 'hm_backup_create',
    title: 'Harness Manager Backup Create',
    description:
      'Create a backup snapshot of harness configs and skills in the local backup store (write tool; needs `hm mcp-server --allow-write`). Retention may prune the oldest snapshots.',
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        note: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: 'Optional one-line note stored with the snapshot.',
        },
      },
      additionalProperties: false,
    }),
    annotations: Object.freeze({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    }),
  }),
  Object.freeze({
    name: 'hm_doctor_fix',
    title: 'Harness Manager Doctor Fix (Tier 1, skill drift, confirmed config edits)',
    description:
      'Apply Tier 1 `safe-auto` Doctor fixes. Each fix that changes file content backs up those files first and does not run if that backup fails (write tool; needs `hm mcp-server --allow-write`). With `kind: "skill-override"` it instead resolves skill version drift: it relinks only copies that are identical to, or strictly older than, the canonical copy, and returns a redacted diff in dry-run mode. Named Tier 2 config edits require MCP v2 form confirmation after a redacted diff. Tier 3 findings are never changed.',
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        dryRun: {
          type: 'boolean',
          description: 'Plan only: return the fixes that would run, change nothing, take no backup (default: false).',
        },
        kind: {
          type: 'string',
          enum: [...MCP_DOCTOR_FIX_KINDS],
          description:
            'Restrict the run to one diagnostic kind. Tier 2 fixes run only when named here.',
        },
        cwd: CWD_PROPERTY,
      },
      additionalProperties: false,
    }),
    annotations: Object.freeze({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    }),
  }),
]);

/** @type {readonly string[]} */
export const MCP_WRITE_TOOL_NAMES = Object.freeze(MCP_WRITE_TOOL_DEFINITIONS.map((t) => t.name));

const SKILL_SCALAR_KEYS = [
  'id',
  'name',
  'description',
  'version',
  'installedVersion',
  'lockSource',
  'author',
  'source',
  'path',
  'dir',
  'duplicateStatus',
  'duplicate',
  'isIdenticalDuplicate',
  'isOverride',
  'symlinkShared',
  'physicalCopyCount',
  'symlinkCount',
  'danglingCount',
  'hasDanglingSymlink',
  'versionMismatch',
];
const WSL_HARNESS_SCALAR_KEYS = ['id', 'name', 'installed', 'installedVersion', 'version', 'latestVersion', 'status', 'source'];
const FIX_RECORD_SCALAR_KEYS = [
  'key',
  'kind',
  'fixTier',
  'title',
  'status',
  'summary',
  'message',
  'reason',
  'error',
  'targetPath',
  'backupId',
  'freedBytes',
  'estimatedBytes',
];

/**
 * @param {unknown} val
 * @returns {unknown}
 */
function capText(val) {
  return typeof val === 'string' && val.length > MAX_TEXT_FIELD_CHARS ? `${val.slice(0, MAX_TEXT_FIELD_CHARS)}…` : val;
}

/**
 * Copy allowlisted JSON scalars; long strings are capped.
 *
 * @param {any} rec
 * @param {readonly string[]} keys
 * @returns {Record<string, any>}
 */
function pickScalars(rec, keys) {
  /** @type {Record<string, any>} */
  const out = {};
  if (!rec || typeof rec !== 'object') return out;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(rec, key)) continue;
    const val = rec[key];
    if (val === null || typeof val === 'boolean') out[key] = val;
    else if (typeof val === 'string') out[key] = capText(val);
    else if (typeof val === 'number' && Number.isFinite(val)) out[key] = val;
  }
  return out;
}

/**
 * @param {any} skill
 * @returns {Record<string, any>}
 */
export function projectSkillRecord(skill) {
  const out = pickScalars(skill, SKILL_SCALAR_KEYS);
  if (Array.isArray(skill?.scopes)) out.scopes = skill.scopes.filter((s) => typeof s === 'string');
  if (Array.isArray(skill?.paths)) out.paths = skill.paths.filter((p) => typeof p === 'string').slice(0, 20);
  return out;
}

/**
 * Bound a record list: `limit` defaults to `DEFAULT_LIST_LIMIT` and never exceeds `MAX_LIST_LIMIT`.
 *
 * @param {any[]} all
 * @param {unknown} rawLimit
 * @returns {{ totalCount: number, returnedCount: number, truncated: boolean, items: any[] }}
 */
export function boundList(all, rawLimit) {
  const list = Array.isArray(all) ? all : [];
  const limit =
    typeof rawLimit === 'number' && Number.isInteger(rawLimit) && rawLimit > 0
      ? Math.min(rawLimit, MAX_LIST_LIMIT)
      : DEFAULT_LIST_LIMIT;
  const items = list.slice(0, limit);
  return { totalCount: list.length, returnedCount: items.length, truncated: items.length < list.length, items };
}

/**
 * Bound a backup diff result: identical files are counted but not listed, the total line count
 * and the file count are capped, and each line is capped in length.
 *
 * @param {any} res A successful `diffBackupSnapshotAsync` result.
 * @param {number} maxLines
 * @returns {Record<string, any>}
 */
export function projectBackupDiff(res, maxLines) {
  const all = Array.isArray(res?.files) ? res.files : [];
  const changed = all.filter((f) => f?.status !== 'identical');
  let budget = maxLines;
  let truncated = changed.length > MAX_DIFF_FILES;
  const files = changed.slice(0, MAX_DIFF_FILES).map((f) => {
    const src = Array.isArray(f?.unifiedLines) ? f.unifiedLines.filter((l) => typeof l === 'string') : [];
    const lines = src.slice(0, Math.max(0, budget)).map((l) => (l.length > MAX_DIFF_LINE_CHARS ? `${l.slice(0, MAX_DIFF_LINE_CHARS)}…` : l));
    budget -= lines.length;
    const linesTruncated = lines.length < src.length;
    if (linesTruncated) truncated = true;
    return {
      path: typeof f?.path === 'string' ? f.path : null,
      kind: typeof f?.kind === 'string' ? f.kind : null,
      status: typeof f?.status === 'string' ? f.status : null,
      ...(typeof f?.error === 'string' ? { error: f.error } : {}),
      ...(f?.differsOnlyInRedacted === true ? { differsOnlyInRedacted: true } : {}),
      ...(f?.stats && typeof f.stats === 'object'
        ? { stats: pickScalars(f.stats, ['added', 'removed', 'modified', 'unchanged']) }
        : {}),
      totalLines: src.length,
      linesTruncated,
      lines,
    };
  });
  const hasErrors = all.some((f) => f?.status === 'error');
  return {
    ok: !hasErrors,
    hasErrors,
    snapshotId: typeof res?.snapshotId === 'string' ? res.snapshotId : null,
    totalFiles: all.length,
    identicalFiles: all.length - changed.length,
    changedFiles: changed.length,
    returnedFiles: files.length,
    truncated,
    files,
  };
}

/**
 * Absolute `wsl.exe` under the Windows system directory, or `null`. The server never resolves
 * `wsl.exe` from PATH (a workspace could supply its own).
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | null}
 */
export function resolveTrustedWslExe(env = process.env) {
  const sysRoot = String(env.SystemRoot || env.WINDIR || 'C:\\Windows').trim();
  if (!sysRoot || !path.win32.isAbsolute(sysRoot)) return null;
  for (const sub of ['System32', 'Sysnative']) {
    const candidate = path.win32.join(sysRoot, sub, 'wsl.exe');
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* System32/Sysnative candidate absent; try next */ }
  }
  return null;
}

/**
 * @param {any} rec A Doctor fix plan or outcome.
 * @param {Record<string, any>} [extra]
 * @returns {Record<string, any>}
 */
function projectFixRecord(rec, extra = {}) {
  return { ...pickScalars(rec, FIX_RECORD_SCALAR_KEYS), ...extra };
}

const SKILL_REVIEW_REASON =
  'A copy that would be replaced is equal, unversioned or newer than the canonical copy and may hold local edits; review it with `hm skills sync <name> --dry-run` in a terminal.';

/**
 * Plan every `skill-override` finding (#584). Pinned skills never reach here: Doctor drops them.
 *
 * @param {any} fixersMod
 * @param {any} diagnostics
 * @param {string} cwd
 */
async function planSkillOverrideFixes(fixersMod, diagnostics, cwd) {
  /** @type {any[]} */
  const skill = [];
  /** @type {any[]} */
  const skipped = [];
  /** @type {any[]} */
  const failed = [];
  for (const item of Array.isArray(diagnostics?.items) ? diagnostics.items : []) {
    if (item?.kind !== SKILL_OVERRIDE_KIND) continue;
    /** @type {any} */
    let plan;
    try {
      plan = await fixersMod.planDoctorFix(item, { cwd, strategy: 'link' });
    } catch (err) {
      plan = { kind: item.kind, key: item.key, title: item.title, status: 'failed', error: err?.message || String(err) };
    }
    const rec = { kind: SKILL_OVERRIDE_KIND, key: item.key, title: item.title, fixTier: CONFIRM_WITH_DIFF_TIER, ...plan };
    if (rec.status === 'failed') failed.push(rec);
    else if (rec.status === 'planned' || rec.needsSource) skill.push(rec);
    else skipped.push({ ...rec, status: 'skipped' });
  }
  return { skill, tier1: [], tier2: [], skipped, failed };
}

/**
 * Unattended over MCP only when every replaced copy is identical or strictly older (#583 gate).
 *
 * @param {any} plan
 */
function isSafeSkillOverridePlan(plan) {
  if (plan?.kind !== SKILL_OVERRIDE_KIND || plan.status !== 'planned' || plan.needsConfirmation) return false;
  if (plan.fixTier !== CONFIRM_WITH_DIFF_TIER) return false;
  const targets = Array.isArray(plan.targets) ? plan.targets : [];
  return targets.length > 0 && targets.every((t) => t?.identical || (t?.olderVersion && !t?.newerVersion));
}

/**
 * Structured extras for a `skill-override` record: scopes and versions, plus the redacted diff.
 * Raw paths stay out; the diff already shows home as `~`.
 *
 * @param {any} rec
 * @returns {Record<string, any>}
 */
function fixPreviewExtra(rec) {
  if (rec?.kind !== SKILL_OVERRIDE_KIND) {
    // Show semantic changes only. Never include raw file content, scripts or PATH values.
    if (rec?.kind === 'hook-crlf' && Number.isInteger(rec.crlfCount)) {
      return { diffText: `- CRLF × ${rec.crlfCount}\n+ LF × ${rec.crlfCount}` };
    }
    if (rec?.kind === 'auth-perms' && /^[0-7]{3,4}$/.test(rec.fromMode)) {
      return { diffText: `- mode ${rec.fromMode}\n+ mode 600` };
    }
    return {};
  }
  const scalar = (/** @type {any} */ v) => (typeof v === 'string' ? capText(v) : null);
  const diff = typeof rec.diffText === 'string' ? rec.diffText : '';
  return {
    skillName: scalar(rec.skillName),
    canonical: rec.canonical ? { scopeId: scalar(rec.canonical.scopeId), version: scalar(rec.canonical.version) } : null,
    targets: (Array.isArray(rec.targets) ? rec.targets : []).slice(0, MAX_FIX_RECORDS).map((/** @type {any} */ t) => ({
      scopeId: scalar(t?.scopeId),
      version: scalar(t?.version),
      identical: Boolean(t?.identical),
      olderVersion: Boolean(t?.olderVersion),
    })),
    diffText: diff.length > MAX_FIX_DIFF_CHARS ? `${diff.slice(0, MAX_FIX_DIFF_CHARS)}…` : diff,
  };
}

/**
 * @param {AbortSignal | null | undefined} signal
 */
export function throwIfCancelled(signal) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Cancelled by client');
  }
}

/** @param {Parameters<typeof createExtendedToolHandlers>[0]} ctx @param {Record<string, any>} args @param {AbortSignal | null | undefined} signal @param {boolean} dryRun */
async function prepareFixes(ctx, args, signal, dryRun) {
  throwIfCancelled(signal);
  const kindFilter = typeof args.kind === 'string' ? args.kind : null;
  if (kindFilter && !MCP_DOCTOR_PLAN_KIND_SET.has(kindFilter)) {
    throw new Error(`Option "kind" must be one of: ${MCP_DOCTOR_PLAN_KINDS.join(', ')}.`);
  }
  const { diagnostics, targetCwd } = await ctx.runHostDiagnostics({ cwd: args.cwd }, signal);
  const [fixersMod, doctorMod] = await Promise.all([
    ctx.loadSiblingModule('doctorFixers'),
    ctx.loadSiblingModule('doctor'),
  ]);
  const isTrustedStaleLockPath =
    typeof doctorMod?.isTrustedStaleLockPath === 'function' ? doctorMod.isTrustedStaleLockPath : undefined;
  const skillMode = kindFilter === SKILL_OVERRIDE_KIND;
  const bundle = skillMode
    ? await planSkillOverrideFixes(fixersMod, diagnostics, targetCwd)
    : await fixersMod.planDoctorFixes(diagnostics, {
        safeOnly: true,
        ...(kindFilter ? { kindFilter } : {}),
        cwd: targetCwd,
        dryRun,
        isTrustedStaleLockPath,
      });
  throwIfCancelled(signal);

  /** @type {any[]} */
  const eligible = [];
  /** @type {Record<string, any>[]} */
  const skipped = (Array.isArray(bundle?.skipped) ? bundle.skipped : []).map((p) =>
    p?.kind === SKILL_OVERRIDE_KIND && !skillMode
      ? projectFixRecord(p, { reason: 'Pass kind "skill-override" to resolve skill drift over MCP.' })
      : projectFixRecord(p, fixPreviewExtra(p))
  );
  /** @type {Record<string, any>[]} */
  const failed = (Array.isArray(bundle?.failed) ? bundle.failed : []).map((p) => projectFixRecord(p, fixPreviewExtra(p)));
  // Never trust the bucket alone: every plan is re-checked against the tier and the kind allowlist.
  for (const plan of Array.isArray(bundle?.skill) ? bundle.skill : []) {
    if (isSafeSkillOverridePlan(plan)) {
      eligible.push(plan);
    } else {
      skipped.push(projectFixRecord(plan, { ...fixPreviewExtra(plan), status: 'skipped', reason: SKILL_REVIEW_REASON }));
    }
  }
  for (const plan of Array.isArray(bundle?.tier1) ? bundle.tier1 : []) {
    if (plan?.status === 'planned' && plan.fixTier === SAFE_AUTO_TIER && MCP_TIER1_FIX_KIND_SET.has(plan.kind)) {
      eligible.push(plan);
    } else {
      skipped.push(
        projectFixRecord(plan, {
          status: 'skipped',
          reason:
            plan?.kind === 'repair'
              ? 'A repair reinstalls through a package manager; run `hm doctor --fix` in a terminal.'
              : 'Not an MCP-eligible Tier 1 safe-auto fix.',
        })
      );
    }
  }
  for (const plan of Array.isArray(bundle?.tier2) ? bundle.tier2 : []) {
    skipped.push(projectFixRecord(plan, { status: 'skipped', reason: 'Tier 2 fixes require an explicitly named eligible kind.' }));
  }

  const finish = (/** @type {Record<string, any>} */ body) => ({
    mode: dryRun ? 'dry-run' : 'apply',
    cwd: targetCwd,
    ...body,
    skipped: skipped.slice(0, MAX_FIX_RECORDS),
    failed: failed.slice(0, MAX_FIX_RECORDS),
    summary: {
      planned: eligible.length,
      applied: Array.isArray(body.applied) ? body.applied.length : 0,
      skipped: skipped.length,
      failed: failed.length,
    },
  });

  const preview = () => {
    const planned = eligible.slice(0, MAX_FIX_RECORDS).map(p => projectFixRecord(p, fixPreviewExtra(p)));
    return { ...finish({
      ok: failed.length === 0,
      backupId: null,
      applied: [],
    }), planned };
  };
  return { eligible, skipped, failed, fixersMod, targetCwd, isTrustedStaleLockPath, preview, finish };
}

/**
 * Handlers for the Issue #405 tools. The write handlers are returned here but only registered by
 * `createMcpServer({ allowWrite: true })`.
 *
 * @param {{
 *   loadSiblingModule: (key: any) => Promise<any>,
 *   loadConfigReadOnly: () => Record<string, any>,
 *   loadReadOnlyRegistry: (cfg: Record<string, any>) => Promise<any>,
 *   resolveValidatedLocalCwd: (rawCwd: string | undefined) => Promise<string>,
 *   resolveReadOnlyBackupDir: (backupMod: any) => Promise<string | null>,
 *   runHostDiagnostics: (args: Record<string, any>, signal: AbortSignal | null | undefined) => Promise<{ diagnostics: any, targetCwd: string }>,
 *   projectHookRecord: (hook: any) => any,
 *   stripMcpEndpointPaths: (value: any) => any,
 *   homeDir?: string,
 *   isWin?: boolean,
 *   resolveWslExe?: () => string | null,
 * }} ctx
 * @returns {Record<string, (args: Record<string, any>, ctx: import('./mcp-server-protocol.js').ToolContext) => Promise<any>>}
 */
export function createExtendedToolHandlers(ctx) {
  const isWin = typeof ctx.isWin === 'boolean' ? ctx.isWin : process.platform === 'win32';
  const resolveWslExe = typeof ctx.resolveWslExe === 'function' ? ctx.resolveWslExe : () => resolveTrustedWslExe();

  /**
   * @param {Record<string, any>} args
   * @param {AbortSignal | null | undefined} signal
   * @returns {Promise<any>}
   */
  const scanEcosystemReadOnly = async (args, signal) => {
    const cwd = await ctx.resolveValidatedLocalCwd(args.cwd);
    const ecosystemMod = await ctx.loadSiblingModule('ecosystem');
    const registry = await ctx.loadReadOnlyRegistry(ctx.loadConfigReadOnly());
    return ecosystemMod.scanEcosystemAsync({ cwd, registry, skipCacheWrite: true, signal });
  };

  // Write tools run one at a time: a backup and a fix run never interleave on the store or on configs.
  /** @type {Promise<unknown>} */
  let writeChain = Promise.resolve();
  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  const runExclusiveWrite = (fn) => {
    const next = writeChain.then(fn, fn);
    writeChain = next.catch(() => {});
    return next;
  };

  return {
    async hm_doctor_plan(args, { signal }) {
      const { preview } = await prepareFixes(ctx, args, signal, true);
      const result = preview();
      const total = result.summary.planned + result.summary.skipped + result.summary.failed;
      return { ...result, ...counts(total, total, result.planned.length + result.skipped.length + result.failed.length) };
    },

    async hm_doctor_explain(args) {
      return explainDoctorRule(args.kind, args.subrule);
    },

    async hm_mcp_health(_, { signal }) {
      const { auditMcpRegistrations } = await ctx.loadSiblingModule('registrationHealth');
      throwIfCancelled(signal);
      return auditMcpRegistrations();
    },

    async hm_skills(args, { signal }) {
      const eco = await scanEcosystemReadOnly(args, signal);
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
      const skills = Array.isArray(eco?.skills) ? eco.skills : [];
      const queried = skills.filter(s => contains(query, s.id, s.name));
      const all = queried.filter(s =>
        (!args.scope || args.scope === s.scope || s.scopes?.includes(args.scope)) &&
        (!args.duplicatesOnly || s.duplicate || s.isIdenticalDuplicate || s.duplicateStatus === 'identical') &&
        (!args.overridesOnly || s.isOverride || s.duplicateStatus === 'override'));
      const { items } = boundList(all, args.limit);
      return { query: query || null, ...counts(queried.length, all.length, items.length), skills: items.map(projectSkillRecord) };
    },

    async hm_mcp_list(args, { signal }) {
      const eco = await scanEcosystemReadOnly(args, signal);
      const grouped = args.grouped === true;
      const { total, matches } = filterServers(eco, args);
      const { items } = boundList(matches, args.limit);
      return { grouped, ...counts(total, matches.length, items.length),
        [grouped ? 'mcpGroups' : 'mcpServers']: ctx.stripMcpEndpointPaths(items) };
    },

    async hm_lsp_list(args, { signal }) {
      const eco = await scanEcosystemReadOnly(args, signal);
      const { items, ...counts } = boundList(eco?.lsps, args.limit);
      return { ...counts, lsps: items };
    },

    async hm_hooks(args, { signal }) {
      const eco = await scanEcosystemReadOnly(args, signal);
      const { items, ...counts } = boundList(eco?.hooks, args.limit);
      return { ...counts, hooks: items.map(ctx.projectHookRecord) };
    },

    hm_backup_diff(args, callCtx) {
      return handleMcpBackupDiff(ctx, args, callCtx, {
        projectBackupDiff,
        defaultMaxLines: DEFAULT_DIFF_MAX_LINES,
        maxDiffLines: MAX_DIFF_MAX_LINES,
      });
    },

    hm_backup_log(args, callCtx) {
      return handleMcpBackupLog(ctx, args, callCtx);
    },

    async hm_wsl_status(_args, { signal, progress }) {
      progress?.(0, 'Checking WSL availability');
      const unavailable = (reason, platform = 'win32') => {
        progress?.(2, 'WSL unavailable');
        return { available: false, platform, reason, distros: [] };
      };
      if (!isWin) return unavailable('WSL exists only on Windows hosts.', process.platform);
      const wslExe = resolveWslExe();
      if (!wslExe) return unavailable('wsl.exe was not found in the Windows system directory.');
      progress?.(1, 'Listing WSL distributions');
      const wslMod = await ctx.loadSiblingModule('wsl');
      // `wsl.exe --list --verbose` reports state without starting a stopped distro.
      const info = await wslMod.listWslDistros({ signal, wslExe });
      throwIfCancelled(signal);
      if (!info?.available) {
        return unavailable(typeof info?.error === 'string' && info.error ? capText(info.error) : 'WSL is unavailable.');
      }
      const cache = wslMod.loadWslCache() || {};
      const distros = (Array.isArray(info.distros) ? info.distros : []).slice(0, MAX_LIST_LIMIT).map((d) => {
        const name = typeof d?.name === 'string' ? d.name : '';
        const entry = Object.prototype.hasOwnProperty.call(cache, name) ? cache[name] : null;
        const harnesses = Array.isArray(entry?.harnesses) ? entry.harnesses : [];
        return {
          name,
          state: typeof d?.state === 'string' ? d.state : null,
          running: typeof d?.state === 'string' && /^running$/i.test(d.state.trim()),
          version: d?.version ?? null,
          isDefault: Boolean(d?.isDefault),
          // From `wsl-cache.json` only: this tool never runs a probe inside a distro.
          cachedScan: entry
            ? {
                scannedAt: Number.isFinite(entry.scannedAt) ? new Date(entry.scannedAt).toISOString() : null,
                harnessCount: harnesses.length,
                installedCount: harnesses.filter((h) => h?.installed).length,
                harnesses: harnesses.slice(0, DEFAULT_LIST_LIMIT).map((h) => pickScalars(h, WSL_HARNESS_SCALAR_KEYS)),
                lspCount: Array.isArray(entry.lsps) ? entry.lsps.length : 0,
              }
            : null,
        };
      });
      progress?.(2, 'WSL scan complete');
      return { available: true, platform: 'win32', reason: null, distros };
    },

    hm_backup_create(args, { signal }) {
      return runExclusiveWrite(async () => {
        throwIfCancelled(signal);
        const backupMod = await ctx.loadSiblingModule('backup');
        const note = typeof args.note === 'string' && args.note.trim() ? args.note.trim() : 'Created by hm mcp-server';
        // A dedicated `auto:` trigger: agent-made snapshots fall under retention instead of piling up as manual ones.
        const res = await backupMod.createBackupSnapshotAsync({ trigger: MCP_BACKUP_TRIGGER, note, signal });
        if (!res?.ok || !res.snapshot?.id) {
          throw new Error(res?.error || 'Failed to create a backup snapshot.');
        }
        const snap = res.snapshot;
        return {
          ok: true,
          id: snap.id,
          createdAt: snap.createdAt ?? null,
          trigger: snap.trigger ?? null,
          note: snap.note ?? '',
          entryCount: Array.isArray(snap.entries) ? snap.entries.length : 0,
          skippedCount: Array.isArray(snap.skipped) ? snap.skipped.length : 0,
          storeDir: res.storeDir || null,
          deduplicatedCount: Number(res.deduplicatedCount || 0),
          newBlobCount: Number(res.newBlobCount || 0),
          totalRawBytes: Number(res.totalRawBytes || 0),
          ...(res.retentionWarning ? { retentionWarning: String(res.retentionWarning) } : {}),
        };
      });
    },

    hm_doctor_fix(args, { signal, confirmation }) {
      return runExclusiveWrite(async () => {
        if (CONFIRM_KINDS.includes(args.kind)) {
          throwIfCancelled(signal);
          return handleConfirmedFix(ctx, args, signal, confirmation);
        }
        const dryRun = args.dryRun === true;
        const { eligible, skipped, failed, fixersMod, targetCwd, isTrustedStaleLockPath, preview, finish } =
          await prepareFixes(ctx, args, signal, dryRun);
        if (dryRun || eligible.length === 0) return preview();

        // One backup per fix (#644): every eligible fixer that changes file content snapshots exactly
        // those files and changes nothing when that backup fails (`requireBackup` makes the PATH fix
        // strict too). A whole-store snapshot here would only double the work. `auth-perms` changes
        // modes only and `cache-bloat` removes caches that backups exclude, so neither needs one.
        /** @type {Record<string, any>[]} */
        const applied = [];
        for (const plan of eligible) {
          if (signal?.aborted) {
            skipped.push(projectFixRecord(plan, { status: 'skipped', reason: 'Cancelled before this fix started.' }));
            continue;
          }
          /** @type {any} */
          let res;
          try {
            res = await fixersMod.applyDoctorFix(plan, { cwd: targetCwd, signal, onLine: () => {}, isTrustedStaleLockPath, requireBackup: true });
          } catch (err) {
            res = { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
          }
          const rec = projectFixRecord({ ...plan, ...res }, fixPreviewExtra({ ...plan, ...res }));
          if (res?.status === 'applied') applied.push(rec);
          else if (res?.status === 'skipped' || res?.status === 'noop') skipped.push(rec);
          else failed.push({ ...rec, status: 'failed' });
        }
        const backupId = applied.find((r) => typeof r.backupId === 'string' && r.backupId)?.backupId ?? null;
        return finish({ ok: failed.length === 0, backupId, applied: applied.slice(0, MAX_FIX_RECORDS) });
      });
    },
  };
}

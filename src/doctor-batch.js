// Grouped Doctor batch sweeps (`hm doctor --all`), group classification, and single-#259-backup batch fix orchestration (#687).
// Zero runtime dependencies; shell: false everywhere.

import path from 'node:path';
import { getBatchNativeDoctorTargets, runDoctorDiagnostics, attachLiveProbeResults } from './doctor/diagnostics.js';
import {
  FIX_TIERS,
  createDoctorFixBatches,
  getItemFixTier,
  isFixableWinTomlBackslashItem,
  isItemAutoFixable,
} from './doctor/fixers/index.js';
import {
  BACKUP_MOD_URL,
  collectBatchKeepSnapshotIds,
  loadLazyMod,
  mergeExtraAllowedRoots,
} from './doctor/fixers/shared.js';
import { isProtectedBackupAuthPath } from './backup-path-rules.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { lstatSafe } from './fs-safe.js';
import { normalizeFsPath } from './platform.js';
import { redactSensitiveOutput } from './redaction.js';

/**
 * Canonical Doctor fix groups shared by CLI (`--fix --batch --group <...>`) and TUI (`g`).
 * @type {readonly Readonly<{ id: 'tier1' | 'mcp' | 'skills' | 'path' | 'hooks' | 'lsp' | 'all', label: string, description: string }>[]}
 */
export const DOCTOR_FIX_GROUPS = Object.freeze([
  Object.freeze({ id: 'tier1', label: 'Tier 1 Safe', description: 'Deterministic safe auto-fixes ([auto])' }),
  Object.freeze({ id: 'mcp', label: 'MCP', description: 'MCP server configs & Windows MCP quoting fixes' }),
  Object.freeze({ id: 'skills', label: 'Skills', description: 'Skill duplicates, drift overrides, budgets & references' }),
  Object.freeze({ id: 'path', label: 'PATH', description: 'Off-PATH binaries, PATH hygiene & shadowed hm installs' }),
  Object.freeze({ id: 'hooks', label: 'Hooks', description: 'Hook CRLF line endings, hygiene & duplicates' }),
  Object.freeze({ id: 'lsp', label: 'LSP', description: 'Broken, unwired & off-PATH language servers' }),
  Object.freeze({ id: 'all', label: 'All Fixable', description: 'All fixable Tier 1 and Tier 2 Doctor findings' }),
]);

export const DOCTOR_GROUP_IDS = Object.freeze(DOCTOR_FIX_GROUPS.map((g) => g.id));
const DOCTOR_GROUP_SET = new Set(DOCTOR_GROUP_IDS);

const GROUP_KIND_SETS = Object.freeze({
  mcp: new Set([
    'mcp-hm-launcher-stale',
    'mcp-broken',
    'mcp-live-error',
    'mcp-live-timeout',
    'mcp-context-cost',
    'mcp-windows',
    'mcp-live-skipped',
    'project-mcp-missing',
  ]),
  skills: new Set([
    'skill-duplicate',
    'skill-override',
    'skill-overlap',
    'skill-size',
    'skill-budget',
    'skill-eager-load',
    'skill-broken-reference',
  ]),
  path: new Set(['path', 'not-in-path', 'path-not-persisted', 'lsp-off-path', 'path-hygiene', 'path-pending-restart', 'hm-shadowed']),
  hooks: new Set(['hook-broken', 'hook-crlf', 'hook-hygiene', 'hook-duplicate', 'statusline-broken']),
  lsp: new Set(['lsp-broken', 'lsp-unwired', 'lsp-off-path']),
});

const GROUP_ALIASES = Object.freeze({
  tier1: 'tier1',
  'tier-1': 'tier1',
  safe: 'tier1',
  'safe-auto': 'tier1',
  mcp: 'mcp',
  mcps: 'mcp',
  skill: 'skills',
  skills: 'skills',
  path: 'path',
  hook: 'hooks',
  hooks: 'hooks',
  lsp: 'lsp',
  lsps: 'lsp',
  all: 'all',
});

/**
 * Normalize a CLI/TUI Doctor group identifier to its canonical id, or `null` if invalid.
 *
 * @param {unknown} raw
 * @returns {'tier1' | 'mcp' | 'skills' | 'path' | 'hooks' | 'lsp' | 'all' | null}
 */
export function normalizeDoctorGroup(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  const resolved = Object.prototype.hasOwnProperty.call(GROUP_ALIASES, key) ? GROUP_ALIASES[key] : null;
  return resolved && DOCTOR_GROUP_SET.has(resolved) ? resolved : null;
}

/**
 * Return true when a Doctor diagnostic item belongs to the given canonical group.
 *
 * @param {any} item
 * @param {string} groupId
 * @param {{ platform?: string, fixableOnly?: boolean }} [opts]
 * @returns {boolean}
 */
export function itemMatchesDoctorGroup(item, groupId, opts = {}) {
  if (!item || typeof item !== 'object') return false;
  const norm = normalizeDoctorGroup(groupId);
  if (!norm) return false;
  const fixable = isItemAutoFixable(item, opts) || isFixableWinTomlBackslashItem(item);
  if (opts.fixableOnly && !fixable) return false;
  if (norm === 'all') return opts.fixableOnly ? fixable : true;
  if (norm === 'tier1') {
    const tier = item.fixTier || getItemFixTier(item, opts);
    return tier === FIX_TIERS.SAFE_AUTO && fixable;
  }
  if (norm === 'mcp' && isFixableWinTomlBackslashItem(item)) return true;
  const set = GROUP_KIND_SETS[norm];
  return Boolean(set && set.has(item.kind));
}

/**
 * Filter Doctor diagnostic items by canonical group id.
 *
 * @param {any[]} items
 * @param {string} groupId
 * @param {{ platform?: string, fixableOnly?: boolean }} [opts]
 * @returns {any[]}
 */
export function filterDoctorItemsByGroup(items, groupId, opts = {}) {
  return (Array.isArray(items) ? items : []).filter((it) => itemMatchesDoctorGroup(it, groupId, opts));
}

/**
 * Group Doctor items by tier, severity, category group, and kind for reports and offline bundles.
 *
 * @param {any[]} items
 * @param {{ platform?: string }} [opts]
 */
export function groupDoctorItemsForSummary(items, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  /** @type {Record<string, number>} */
  const bySeverity = { error: 0, warn: 0, info: 0 };
  /** @type {Record<string, number>} */
  const byTier = { 'safe-auto': 0, 'confirm-with-diff': 0, 'manual-guided': 0 };
  /** @type {Record<string, number>} */
  const byGroup = { mcp: 0, skills: 0, path: 0, hooks: 0, lsp: 0, other: 0 };
  /** @type {Record<string, number>} */
  const byKind = {};

  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    const sev = it.severity === 'error' ? 'error' : it.severity === 'warn' ? 'warn' : 'info';
    bySeverity[sev]++;
    const tier = it.fixTier || getItemFixTier(it, opts);
    if (tier === FIX_TIERS.SAFE_AUTO || tier === FIX_TIERS.CONFIRM_WITH_DIFF || tier === FIX_TIERS.MANUAL_GUIDED) {
      byTier[tier]++;
    }
    const kind = String(it.kind || 'unknown');
    byKind[kind] = (byKind[kind] || 0) + 1;
    let matchedGroup = false;
    for (const g of ['mcp', 'skills', 'hooks', 'lsp', 'path']) {
      if (itemMatchesDoctorGroup(it, g, opts)) {
        byGroup[g]++;
        matchedGroup = true;
        break;
      }
    }
    if (!matchedGroup) byGroup.other++;
  }
  return { total: list.length, bySeverity, byTier, byGroup, byKind };
}

const NO_BATCH_BACKUP_KINDS = new Set([
  'auth-perms',
  'cache-bloat',
  'artifact',
  'state-bloat',
  'hm-shadowed',
  'path-hygiene',
  // Harness repair/dedupe and PATH profile mutators already use dedicated batch-deduped backup gates
  // (`batches.repair`, `batches.duplicate`, `batches.path`) with `withDiscoveryFailures` (`.missed`
  // checks) and `withLinkTargetsAsync` (symlinked dotfiles/configs); leave them on those guards.
  'repair',
  'duplicate',
  'path',
  'not-in-path',
  'lsp-off-path',
]);

function addExistingLocalPath(targetSet, candidate, { filesOnly = false } = {}) {
  if (typeof candidate !== 'string' || !candidate.trim() || candidate.includes('\0')) return;
  const trimmed = candidate.trim();
  if (isRemoteOrWslUncPath(trimmed)) return;
  const abs = path.resolve(trimmed);
  if (isProtectedBackupAuthPath(abs)) return;
  const st = lstatSafe(abs);
  if (!st) return;
  if (filesOnly && !st.isFile()) return;
  const norm = normalizeFsPath(abs);
  if (!targetSet.has(norm)) {
    targetSet.set(norm, abs);
  }
}

/**
 * Collect every existing regular-file filesystem target across all planned Doctor fixes in a batch
 * so ONE `#259` pre-mutation backup covers all of them without bypassing harness/profile backup guards.
 *
 * @param {any[]} plans
 * @param {Record<string, any>} [opts]
 * @returns {Promise<{ targetPaths: string[], extraAllowedRoots: string[] }>}
 */
export async function collectBatchBackupTargets(plans = [], opts = {}) {
  /** @type {Map<string, string>} */
  const targets = new Map();
  /** @type {Set<string>} */
  const extraRoots = new Set();
  const addFile = (candidate) => addExistingLocalPath(targets, candidate, { filesOnly: true });

  for (const plan of Array.isArray(plans) ? plans : []) {
    if (!plan || typeof plan !== 'object' || plan.status !== 'planned') continue;
    if (NO_BATCH_BACKUP_KINDS.has(plan.kind)) continue;

    if (typeof plan.targetPath === 'string') addFile(plan.targetPath);
    if (typeof plan.lockPath === 'string') addFile(plan.lockPath);
    if (typeof plan.sourcePath === 'string') addFile(plan.sourcePath);
    if (typeof plan.anchorDir === 'string' && plan.anchorDir.trim()) extraRoots.add(path.resolve(plan.anchorDir));
    if (Array.isArray(plan.extraAllowedRoots)) {
      for (const r of plan.extraAllowedRoots) {
        if (typeof r === 'string' && r.trim()) extraRoots.add(path.resolve(r));
      }
    }
    if (Array.isArray(plan.files)) {
      for (const f of plan.files) {
        if (typeof f === 'string') addFile(f);
        else if (typeof f?.path === 'string') addFile(f.path);
      }
    }
    if (Array.isArray(plan.paths)) {
      for (const p of plan.paths) addFile(p);
    }
    if (Array.isArray(plan.deletePaths)) {
      for (const p of plan.deletePaths) addFile(p);
    }
    if (Array.isArray(plan.removePaths)) {
      for (const p of plan.removePaths) addFile(p);
    }
    if (Array.isArray(plan.edits)) {
      for (const ed of plan.edits) addFile(ed?.path);
    }
    if (Array.isArray(plan.targets)) {
      for (const t of plan.targets) {
        if (typeof t === 'string') addFile(t);
        else if (typeof t?.path === 'string') addFile(t.path);
        else if (typeof t?.configPath === 'string') addFile(t.configPath);
      }
    }
  }

  // Only allow cwd as an extra root when at least one target is actually inside cwd.
  const absCwd = opts.cwd ? path.resolve(opts.cwd) : null;
  const normCwd = absCwd ? normalizeFsPath(absCwd) : null;
  const hasTargetUnderCwd = Boolean(
    normCwd && [...targets.keys()].some((k) => k === normCwd || k.startsWith(normCwd + path.sep))
  );
  const mergedRoots = mergeExtraAllowedRoots(
    opts.extraAllowedRoots,
    ...extraRoots,
    ...(hasTargetUnderCwd && absCwd ? [absCwd] : [])
  );
  return {
    targetPaths: [...targets.values()],
    extraAllowedRoots: mergedRoots,
  };
}

/**
 * Create a single `#259` pre-mutation backup covering an entire Doctor fix batch and wire it into
 * `batches` so every fixer in the batch reuses that one snapshot ID instead of creating N snapshots.
 *
 * @param {any[]} plans
 * @param {Record<string, any>} [opts]
 * @returns {Promise<{ ok: boolean, backupId: string | null, targetCount: number, batches: any, error: string | null }>}
 * @feature backup-store
 * @boundary Creates one consolidated pre-mutation backup snapshot covering every file target of a grouped Doctor fix batch before any fix mutates disk, aborting fail-closed if the backup fails.
 */
export async function createSingleBackupDoctorBatch(plans = [], opts = {}) {
  const batches = createDoctorFixBatches(plans);
  const { targetPaths, extraAllowedRoots } = await collectBatchBackupTargets(plans, opts);

  if (targetPaths.length === 0) {
    return { ok: true, backupId: null, targetCount: 0, batches, error: null };
  }

  const actionName = opts.group ? `doctor-fix-batch-${opts.group}` : 'doctor-fix-batch';
  const note = opts.note || `Pre-mutation backup for Doctor batch fix (${opts.group || 'selected'}, ${plans.length} fix(es))`;
  const keepSnapshotIds = collectBatchKeepSnapshotIds({ ...opts, batches });

  let createFn = typeof opts.createBackup === 'function' ? opts.createBackup : null;
  if (!createFn) {
    const backupMod = await loadLazyMod('backup', BACKUP_MOD_URL);
    createFn = backupMod.createPreMutationBackupAsync;
  }

  const batchProjectRoot =
    (typeof opts.projectRoot === 'string' && opts.projectRoot.trim()) ||
    plans.find((p) => typeof p?.projectRoot === 'string' && p.projectRoot.trim())?.projectRoot ||
    null;

  try {
    const res = await Promise.resolve(
      createFn(actionName, targetPaths, {
        note,
        ...(opts.configDir ? { configDir: opts.configDir } : {}),
        ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
        ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
        ...(batchProjectRoot ? { projectRoot: batchProjectRoot } : {}),
        ...(extraAllowedRoots.length > 0 ? { extraAllowedRoots } : {}),
        ...(keepSnapshotIds.length > 0 ? { keepSnapshotIds } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      })
    );
    if (!res?.ok) {
      return {
        ok: false,
        backupId: null,
        targetCount: targetPaths.length,
        batches,
        error: res?.error || 'Pre-mutation batch backup failed',
      };
    }
    const backupId = res.snapshot?.id ? String(res.snapshot.id) : null;
    if (!backupId) {
      return {
        ok: false,
        backupId: null,
        targetCount: targetPaths.length,
        batches,
        error: res?.error || 'Pre-mutation batch backup did not return a snapshot ID',
      };
    }

    const skipped = Array.isArray(res.snapshot?.skipped) ? res.snapshot.skipped : [];
    const FALLBACK_SKIP_REASONS = new Set(['outside-root', 'binary', 'exceeds-size-cap']);
    const fatalSkipped = skipped.filter((s) => !FALLBACK_SKIP_REASONS.has(s?.reason));
    if (fatalSkipped.length > 0) {
      return {
        ok: false,
        backupId,
        targetCount: targetPaths.length,
        batches,
        error: `Pre-mutation batch backup skipped ${fatalSkipped.length} asset(s) (incomplete backup)`,
      };
    }
    const fallbackSkippedPaths = new Set(
      skipped
        .filter((s) => typeof s?.path === 'string')
        .map((s) => normalizeFsPath(path.resolve(s.path)))
    );

    const capturedPaths = new Set();
    if (!Array.isArray(res.snapshot?.entries)) {
      return {
        ok: false,
        backupId,
        targetCount: targetPaths.length,
        batches,
        error: 'Pre-mutation batch backup returned no snapshot entries',
      };
    }
    for (const e of res.snapshot.entries) {
      if (typeof e?.path === 'string') {
        const norm = normalizeFsPath(path.resolve(e.path));
        if (!fallbackSkippedPaths.has(norm)) capturedPaths.add(norm);
      }
    }
    for (const tp of targetPaths) {
      const abs = path.resolve(tp);
      const norm = normalizeFsPath(abs);
      if (fallbackSkippedPaths.has(norm)) continue;
      const lst = lstatSafe(abs);
      if (lst?.isDirectory()) {
        const hasAnyUnder = [...capturedPaths].some((cp) => cp === norm || cp.startsWith(norm + path.sep));
        if (!hasAnyUnder) {
          return {
            ok: false,
            backupId,
            targetCount: targetPaths.length,
            batches,
            error: `Pre-mutation batch backup did not capture directory ${abs}`,
          };
        }
      } else if (!capturedPaths.has(norm)) {
        return {
          ok: false,
          backupId,
          targetCount: targetPaths.length,
          batches,
          error: `Pre-mutation batch backup did not capture file ${abs}`,
        };
      }
    }

    batches.keepSnapshotIds.add(backupId);
    batches.sharedBatchBackup = {
      ok: true,
      backupId,
      snapshot: res.snapshot,
      capturedPaths,
    };

    return { ok: true, backupId, targetCount: targetPaths.length, batches, error: null };
  } catch (err) {
    return {
      ok: false,
      backupId: null,
      targetCount: targetPaths.length,
      batches,
      error: err?.message || String(err),
    };
  }
}

const MAX_NATIVE_DOCTOR_LINES = 80;
const MAX_NATIVE_LINE_CHARS = 240;

/**
 * Run detected native harness doctors sequentially, capturing strictly redacted bounded output.
 *
 * @param {any[]} harnesses
 * @param {{ runNativeDoctor: Function, signal?: AbortSignal | null, homeDir?: string, onProgress?: (msg: string) => void }} opts
 * @returns {Promise<Array<{ id: string, name: string, command: string, ok: boolean, skipped: boolean, exitCode: number | null, lines: string[], truncated: boolean }>>}
 */
export async function runCapturedNativeDoctors(harnesses = [], opts) {
  const targets = getBatchNativeDoctorTargets(harnesses);
  const results = [];
  for (const target of targets) {
    if (opts.signal?.aborted) break;
    opts.onProgress?.(`Running native doctor: ${target.name} (${target.doctorAction.label})...`);
    const lines = [];
    let truncated = false;
    try {
      const res = await opts.runNativeDoctor(
        { ...target.harness, doctorAction: target.doctorAction },
        (line) => {
          const clean = redactSensitiveOutput(String(line ?? ''), opts.homeDir).slice(0, MAX_NATIVE_LINE_CHARS);
          if (lines.length < MAX_NATIVE_DOCTOR_LINES) {
            lines.push(clean);
          } else {
            truncated = true;
          }
        },
        { signal: opts.signal }
      );
      results.push({
        id: target.id,
        name: target.name,
        command: target.doctorAction.label,
        ok: Boolean(res?.ok),
        skipped: Boolean(res?.skipped),
        exitCode: Number.isInteger(res?.code) ? res.code : res?.ok ? 0 : 1,
        lines,
        truncated,
      });
    } catch (err) {
      results.push({
        id: target.id,
        name: target.name,
        command: target.doctorAction.label,
        ok: false,
        skipped: false,
        exitCode: 1,
        lines: [redactSensitiveOutput(err?.message || String(err), opts.homeDir).slice(0, MAX_NATIVE_LINE_CHARS)],
        truncated: false,
      });
    }
  }
  return results;
}

/**
 * Unified batch Doctor sweep (`hm doctor --all`): runs standard diagnostics, `--live` probes,
 * detected native harness doctors, and the repo-only project audit in one consolidated pass.
 *
 * @param {Record<string, any>} opts
 */
export async function runDoctorAllSweep(opts = {}) {
  const {
    harnesses = [],
    artifacts = [],
    ecosystem = null,
    desktopInfo = null,
    detectDesktopApps = false,
    utilities = [],
    nodeRuntime = null,
    keepLatestOldBackup = true,
    cwd = process.cwd(),
    homeDir,
    allowWorkspaceMcp = false,
    signal = null,
    appVersion = null,
    debugLog = null,
    skipLiveProbes = false,
    skipNativeDoctors = false,
    skipProjectAudit = false,
    onProgress = null,
  } = opts;

  onProgress?.('Running standard Doctor diagnostics...');
  const diagnostics =
    opts.diagnostics ||
    runDoctorDiagnostics({
      harnesses,
      artifacts,
      ecosystem,
      desktopInfo,
      detectDesktopApps,
      utilities,
      keepLatestOldBackup,
      cwd,
      ...(homeDir ? { homeDir } : {}),
      nodeRuntime,
    });

  // 1. Live probes (`--live`)
  let liveProbes = diagnostics.liveProbes || null;
  if (!skipLiveProbes && !liveProbes?.enabled) {
    onProgress?.('Running live MCP and auth health probes...');
    const runLive =
      typeof opts.runDoctorLiveProbes === 'function'
        ? opts.runDoctorLiveProbes
        : (await import('./live-probes.js')).runDoctorLiveProbes;
    liveProbes = await runLive({
      harnesses,
      ecosystem,
      cwd,
      allowWorkspaceMcp,
      signal,
      appVersion,
      debugLog,
    });
    attachLiveProbeResults(diagnostics, liveProbes);
  }

  // 2. Detected native harness doctors
  let nativeDoctors = [];
  if (!skipNativeDoctors) {
    const runNative =
      typeof opts.runNativeDoctor === 'function'
        ? opts.runNativeDoctor
        : (await import('./updater.js')).runNativeDoctor;
    nativeDoctors = await runCapturedNativeDoctors(harnesses, {
      runNativeDoctor: runNative,
      signal,
      homeDir,
      onProgress,
    });
  }

  // 3. Project audit (`hm doctor --project`)
  let projectAudit = null;
  if (!skipProjectAudit) {
    onProgress?.('Running repository project audit...');
    const runProj =
      typeof opts.runProjectDoctorAudit === 'function'
        ? opts.runProjectDoctorAudit
        : (await import('./project-audit.js')).runProjectDoctorAudit;
    try {
      projectAudit = await runProj({
        cwd,
        format: 'json',
        ci: false,
        failOn: opts.strict ? 'warn' : 'error',
        signal,
      });
    } catch (err) {
      projectAudit = {
        cwd,
        items: [],
        summary: { total: 0, errors: 0, warnings: 0, info: 0 },
        error: redactSensitiveOutput(err?.message || String(err), homeDir),
      };
    }
  }

  // Consolidate unique project-audit items not already present in diagnostics.items
  const existingKeys = new Set((diagnostics.items || []).map((it) => it?.key).filter(Boolean));
  const extraProjectItems = (projectAudit?.items || []).filter((it) => it && (!it.key || !existingKeys.has(it.key)));
  const allItems = [...(diagnostics.items || []), ...extraProjectItems];
  const grouped = groupDoctorItemsForSummary(allItems);

  const nativePassed = nativeDoctors.filter((n) => n.ok).length;
  const nativeFailed = nativeDoctors.filter((n) => !n.ok && !n.skipped).length;

  const consolidatedSummary = {
    ...diagnostics.summary,
    total: allItems.length,
    errors: grouped.bySeverity.error,
    warnings: grouped.bySeverity.warn,
    info: grouped.bySeverity.info,
    byKind: grouped.byKind,
    byTier: grouped.byTier,
    byGroup: grouped.byGroup,
    liveProbesEnabled: Boolean(liveProbes?.enabled),
    nativeDoctorsRun: nativeDoctors.length,
    nativeDoctorsPassed: nativePassed,
    nativeDoctorsFailed: nativeFailed,
    projectAuditFindings: Array.isArray(projectAudit?.items) ? projectAudit.items.length : 0,
    projectAuditErrors: Number(projectAudit?.summary?.errors || 0),
    projectAuditWarnings: Number(projectAudit?.summary?.warnings || 0),
  };

  return {
    diagnostics: { ...diagnostics, items: allItems, summary: consolidatedSummary },
    grouped,
    liveProbes: liveProbes || null,
    nativeDoctors,
    projectAudit,
    summary: consolidatedSummary,
  };
}

// Structured Doctor fix ledger helpers (#923):
// Resolves canonical ruleId, ruleVersion, fixAction, bounded single-FD SHA-256 digests,
// and appends secret-redacted fix records to `<configDir>/activity.jsonl`.

import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { appendActivity, rollbackMetadata } from '../activity-log.js';
import { getAppVersion } from '../app-version.js';
import { resolveDoctorSubruleId } from '../doctor-guidance.js';
import { isProtectedBackupAuthPath } from '../backup-path-rules.js';
import { isPathInsideDir } from '../fs-safe.js';
import { isRemoteOrWslUncPathLocal, verifyNoSymlinkSegments } from './helpers.js';

const MAX_HASH_BYTES = 2 * 1024 * 1024; // 2 MiB bounded hash ceiling
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

/**
 * Current canonical rule versions for Doctor fixers.
 * Increment a rule's version whenever its fix semantics change (e.g. #906, #911-#921)
 * so `hm doctor --audit-fixes` can detect fixes applied under older rule versions.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const DOCTOR_RULE_VERSIONS = Object.freeze({
  'auth-perms': '2',
  'hook-crlf': '1',
  'path-hygiene': '2',
  'stale-lock': '1',
  artifact: '2',
  path: '2',
  'not-in-path': '2',
  'path-not-persisted': '1',
  'lsp-off-path': '2',
  'cache-bloat': '2',
  repair: '2',
  'mcp-hm-launcher-stale': '1',
  'mcp-windows': '2',
  'config-syntax:toml-win-backslash': '2',
  'config-syntax:json': '1',
  'config-syntax': '1',
  'hook-hygiene': '2',
  'hook-hygiene:missing-timeout-claude': '2',
  'hook-hygiene:missing-timeout': '2',
  'hook-duplicate': '1',
  'gitignore-leak': '1',
  'instruction-hygiene': '1',
  'instruction-hygiene:duplicate-paragraph': '1',
  'instruction-hygiene:dangling-symlink': '2',
  'instruction-shadowing': '1',
  'project-instruction-missing': '1',
  'project-mcp-missing': '1',
  'project-harness-missing': '1',
  'skill-duplicate': '2',
  'skill-override': '1',
  'skill-budget': '1',
  'skill-eager-load': '1',
  'state-bloat': '1',
  'lsp-broken': '1',
  'lsp-unwired': '2',
  toolchain: '1',
  duplicate: '1',
  'hm-shadowed': '1',
  'npm-allow-scripts': '1',
  'node-eol': '1',
  'node-outdated': '1',
  arch: '1',
  'arch-mismatch': '1',
});

/**
 * Look up the current version string for a Doctor rule or sub-rule ID.
 *
 * @param {string | null | undefined} ruleId
 * @returns {string}
 */
export function getDoctorRuleVersion(ruleId) {
  if (typeof ruleId !== 'string' || !ruleId.trim()) return '1';
  const trimmed = ruleId.trim();
  if (Object.hasOwn(DOCTOR_RULE_VERSIONS, trimmed)) return DOCTOR_RULE_VERSIONS[trimmed];
  const baseKind = trimmed.split(':')[0];
  if (baseKind && Object.hasOwn(DOCTOR_RULE_VERSIONS, baseKind)) return DOCTOR_RULE_VERSIONS[baseKind];
  return '1';
}

/**
 * Resolve the canonical rule/sub-rule ID for a planned or applied Doctor fix.
 *
 * @param {Record<string, any> | null | undefined} plan
 * @param {Record<string, any> | null | undefined} [result]
 * @returns {string}
 */
export function resolveDoctorFixRuleId(plan, result = null) {
  if (typeof result?.ruleId === 'string' && result.ruleId.trim()) return result.ruleId.trim();
  if (typeof plan?.ruleId === 'string' && plan.ruleId.trim()) return plan.ruleId.trim();
  const item = plan?.item || result?.item || null;
  if (item && typeof item === 'object') {
    const subrule = resolveDoctorSubruleId(item);
    if (subrule) return subrule;
  }
  const kind = String(result?.kind || plan?.kind || item?.kind || 'doctor').trim();
  return kind || 'doctor';
}

/**
 * Resolve a stable, descriptive fix action slug for a planned or applied Doctor fix.
 *
 * @param {Record<string, any> | null | undefined} plan
 * @param {Record<string, any> | null | undefined} [result]
 * @returns {string}
 */
export function resolveDoctorFixAction(plan, result = null) {
  if (typeof result?.fixAction === 'string' && result.fixAction.trim()) return result.fixAction.trim();
  if (typeof plan?.fixAction === 'string' && plan.fixAction.trim()) return plan.fixAction.trim();
  if (typeof plan?.operation === 'string' && plan.operation.trim()) return plan.operation.trim();

  const kind = String(result?.kind || plan?.kind || '').trim();
  const summary = String(result?.message || plan?.summary || '').toLowerCase();

  switch (kind) {
    case 'auth-perms':
      return 'chmod-0600';
    case 'hook-crlf':
      return 'strip-crlf';
    case 'path-hygiene':
      return 'clean-path-hygiene';
    case 'stale-lock':
      return 'remove-stale-lock';
    case 'artifact':
      return 'clean-artifact';
    case 'path':
    case 'not-in-path':
    case 'path-not-persisted':
    case 'lsp-off-path':
      return 'add-to-path';
    case 'cache-bloat':
      return 'prune-cache';
    case 'state-bloat':
      return 'prune-state';
    case 'repair':
      return 'repair-harness';
    case 'mcp-windows':
      return summary.includes('backslash') || plan?.item?.winTomlBackslash
        ? 'escape-toml-backslash'
        : 'wrap-cmd-c';
    case 'config-syntax':
      return summary.includes('backslash') || plan?.item?.winTomlBackslash
        ? 'escape-toml-backslash'
        : 'remove-trailing-comma';
    case 'hook-hygiene':
      return 'set-hook-timeout';
    case 'hook-duplicate':
      return 'dedupe-hook';
    case 'gitignore-leak':
      return 'append-gitignore';
    case 'instruction-hygiene':
      return plan?.item?.danglingInstructionLink ? 'unlink-dangling-instruction' : 'dedupe-paragraph';
    case 'instruction-shadowing':
      return 'add-instruction-import';
    case 'project-instruction-missing':
      return 'generate-instruction';
    case 'project-mcp-missing':
      return 'copy-project-mcp';
    case 'project-harness-missing':
      return 'install-project-harness';
    case 'skill-duplicate':
      return 'dedupe-skill';
    case 'skill-override':
      return 'resolve-skill-override';
    case 'skill-budget':
      return 'split-skill';
    case 'skill-eager-load':
      return 'lazy-load-rule';
    case 'lsp-broken':
      return 'install-lsp';
    case 'lsp-unwired':
      return 'wire-lsp';
    case 'toolchain':
      return 'install-toolchain';
    case 'duplicate':
      return 'remove-duplicate-harness';
    case 'hm-shadowed':
      return 'remove-shadowed-hm';
    case 'npm-allow-scripts':
      return 'approve-npm-scripts';
    case 'node-eol':
    case 'node-outdated':
      return 'upgrade-node';
    case 'arch':
    case 'arch-mismatch':
      return 'reinstall-arch';
    default:
      return kind ? `doctor-fix-${kind}` : 'doctor-fix';
  }
}

/**
 * Verify that no ancestor directory between `anchorDir` (when `targetPath` is inside it)
 * and `targetPath` is a symlink, and that neither the lexical nor real resolved path points
 * to a protected credential/auth file.
 *
 * @param {string} resolved
 * @param {{ anchorDir?: string | null, fsOps?: typeof fs }} [opts]
 * @returns {boolean}
 */
export function isSafeNonAuthTargetPath(resolved, opts = {}) {
  if (typeof resolved !== 'string' || !resolved || isProtectedBackupAuthPath(resolved)) return false;
  const fsOps = opts.fsOps || fs;
  const parentDir = path.dirname(resolved);
  if (opts.anchorDir) {
    const anchor = path.resolve(opts.anchorDir);
    if (!isPathInsideDir(resolved, anchor)) return false;
    const relParent = path.relative(anchor, parentDir);
    if (relParent === '..' || relParent.startsWith(`..${path.sep}`) || path.isAbsolute(relParent)) return false;
    let cur = anchor;
    try {
      const anchorLst = fsOps.lstatSync(cur);
      if (anchorLst.isSymbolicLink() || !anchorLst.isDirectory()) return false;
      for (const seg of relParent ? relParent.split(path.sep).filter(Boolean) : []) {
        cur = path.join(cur, seg);
        const st = fsOps.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) return false;
      }
    } catch {
      return false;
    }
  } else if (fsOps === fs) {
    if (!verifyNoSymlinkSegments(parentDir)) return false;
  }
  try {
    if (typeof fsOps.realpathSync === 'function') {
      const realParent = fsOps.realpathSync(parentDir);
      const realTarget = path.join(realParent, path.basename(resolved));
      if (isProtectedBackupAuthPath(realTarget)) return false;
      if (opts.anchorDir) {
        const realAnchor = fsOps.realpathSync(path.resolve(opts.anchorDir));
        if (!isPathInsideDir(realTarget, realAnchor)) return false;
      }
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * Compute a bounded SHA-256 hex digest of a regular local file on a single `O_NOFOLLOW` descriptor.
 * Returns `null` for missing files, directories, symlinks, symlinked ancestors, protected auth files,
 * UNC/WSL paths, or files above `maxBytes`.
 *
 * @param {string | null | undefined} filePath
 * @param {{ maxBytes?: number, fsOps?: typeof fs, anchorDir?: string | null }} [opts]
 * @returns {string | null}
 */
export function computeFileSha256Safe(filePath, opts = {}) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return null;
  const trimmed = filePath.trim();
  if (isRemoteOrWslUncPathLocal(trimmed)) return null;
  const resolved = path.resolve(trimmed);
  const fsOps = opts.fsOps || fs;
  if (typeof fsOps.openSync !== 'function' || typeof fsOps.fstatSync !== 'function' || typeof fsOps.readSync !== 'function') {
    return null;
  }
  if (!isSafeNonAuthTargetPath(resolved, { anchorDir: opts.anchorDir, fsOps })) return null;
  const maxBytes =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : MAX_HASH_BYTES;

  const C = fsOps.constants || fs.constants;
  const noFollow = typeof C.O_NOFOLLOW === 'number' ? C.O_NOFOLLOW : 0;
  const nonBlock = typeof C.O_NONBLOCK === 'number' ? C.O_NONBLOCK : 0;
  const flags = (C.O_RDONLY ?? 0) | noFollow | nonBlock;
  let fd;
  try {
    fd = fsOps.openSync(resolved, flags);
    const st = fsOps.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    if (!noFollow) {
      const lst = fsOps.lstatSync(resolved);
      if (lst.isSymbolicLink() || !lst.isFile()) return null;
    }
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, st.size)));
    let total = 0;
    while (true) {
      const n = fsOps.readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return null;
      hash.update(n === chunk.length ? chunk : chunk.subarray(0, n));
    }
    return hash.digest('hex');
  } catch {
    // Missing, symlinked, or unreadable target simply has no file digest.
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fsOps.closeSync(fd);
      } catch {
        // Ignore close failure after read completion.
      }
    }
  }
}

function normalizeDigest(raw) {
  return typeof raw === 'string' && SHA256_HEX_RE.test(raw.trim()) ? raw.trim().toLowerCase() : null;
}

/**
 * Build the structured ledger payload for a single applied Doctor fix.
 *
 * @param {Record<string, any>} plan
 * @param {Record<string, any>} result
 * @param {{ beforeSha256?: string | null, afterSha256?: string | null, source?: 'cli' | 'tui', hmVersion?: string, durationMs?: number }} [opts]
 * @returns {Record<string, unknown>}
 */
export function buildDoctorFixLedgerEntry(plan, result, opts = {}) {
  const ruleId = resolveDoctorFixRuleId(plan, result);
  const ruleVersion = getDoctorRuleVersion(ruleId);
  const fixAction = resolveDoctorFixAction(plan, result);
  const targetPath =
    (typeof result?.targetPath === 'string' && result.targetPath.trim()) ||
    (typeof plan?.targetPath === 'string' && plan.targetPath.trim()) ||
    (typeof plan?.item?.path === 'string' && plan.item.path.trim()) ||
    null;
  const backupId =
    (typeof result?.backupId === 'string' && result.backupId.trim()) ||
    (typeof plan?.backupId === 'string' && plan.backupId.trim()) ||
    null;
  const beforeSha256 = normalizeDigest(opts.beforeSha256 ?? result?.beforeSha256 ?? plan?.beforeSha256);
  const afterSha256 = normalizeDigest(opts.afterSha256 ?? result?.afterSha256);
  const hmVersion = typeof opts.hmVersion === 'string' && opts.hmVersion.trim() ? opts.hmVersion.trim() : getAppVersion();
  const source = opts.source === 'tui' ? 'tui' : 'cli';
  const verificationStatus =
    (typeof result?.verification?.verificationStatus === 'string' && result.verification.verificationStatus.trim()) ||
    (typeof result?.verificationStatus === 'string' && result.verificationStatus.trim()) ||
    null;
  const verificationDetail =
    (typeof result?.verification?.verificationDetail === 'string' && result.verification.verificationDetail.trim()) ||
    (typeof result?.verificationDetail === 'string' && result.verificationDetail.trim()) ||
    null;
  const verificationFailed =
    (result?.verification && result.verification.ok === false) || verificationStatus === 'verification-failed';
  const outcome = !result?.ok ? 'failed' : verificationFailed ? 'warn' : 'ok';
  const summary =
    (typeof result?.message === 'string' && result.message.trim()) ||
    (typeof plan?.summary === 'string' && plan.summary.trim()) ||
    `Applied Doctor fix (${ruleId})`;

  return {
    source,
    action: 'repair',
    targets: [ruleId],
    outcome,
    durationMs: Number.isFinite(opts.durationMs) ? Math.max(0, Math.round(opts.durationMs)) : 0,
    summary,
    command: `hm doctor --fix ${plan?.kind || ruleId}`,
    ruleId,
    ruleVersion,
    fixAction,
    ...(targetPath ? { targetPath } : {}),
    ...(backupId ? { backupId } : {}),
    ...rollbackMetadata(result),
    ...(beforeSha256 ? { beforeSha256 } : {}),
    ...(afterSha256 ? { afterSha256 } : {}),
    ...(hmVersion ? { hmVersion } : {}),
    ...(verificationStatus ? { verificationStatus } : {}),
    ...(verificationDetail ? { verificationDetail } : {}),
    ...(result?.error ? { error: String(result.error) } : {}),
  };
}

/**
 * Append a structured, secret-redacted Doctor fix record to `activity.jsonl`.
 * Never throws; honors `activityLogEnabled` and test-runner isolation.
 *
 * @param {Record<string, any>} plan
 * @param {Record<string, any>} result
 * @param {{ configDir?: string, homeDir?: string, enabled?: boolean, config?: Record<string, unknown> | null, now?: number, source?: 'cli' | 'tui', hmVersion?: string, beforeSha256?: string | null, afterSha256?: string | null, durationMs?: number, platform?: string }} [opts]
 */
export function recordDoctorFixActivity(plan, result, opts = {}) {
  const payload = buildDoctorFixLedgerEntry(plan, result, opts);
  return appendActivity(payload, {
    ...(opts.configDir ? { configDir: opts.configDir } : {}),
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(typeof opts.enabled === 'boolean' ? { enabled: opts.enabled } : {}),
    ...(opts.config !== undefined ? { config: opts.config } : {}),
    ...(Number.isFinite(opts.now) ? { now: opts.now } : {}),
    ...(opts.platform ? { platform: opts.platform } : {}),
  });
}

/**
 * Record an enriched Doctor fix result (including combinedRules fan-out) into `activity.jsonl`.
 *
 * @param {Record<string, any>} plan
 * @param {Record<string, any>} enriched
 * @param {{ configDir?: string, homeDir?: string, enabled?: boolean, config?: Record<string, unknown> | null, now?: number, source?: 'cli' | 'tui', hmVersion?: string, beforeSha256?: string | null, afterSha256?: string | null, durationMs?: number, platform?: string }} [opts]
 */
export function recordDoctorFixResultActivity(plan, enriched, opts = {}) {
  const combinedRules = Array.isArray(plan?.combinedRules) && plan.combinedRules.length > 1 ? plan.combinedRules : null;
  if (combinedRules) {
    for (const cr of combinedRules) {
      const subPlan = { ...plan, kind: cr.kind, key: cr.key, ruleId: cr.ruleId };
      const subRes = {
        ...enriched,
        kind: cr.kind,
        key: cr.key,
        ruleId: cr.ruleId,
        ruleVersion: getDoctorRuleVersion(cr.ruleId),
        fixAction: resolveDoctorFixAction(subPlan, { kind: cr.kind }),
      };
      recordDoctorFixActivity(subPlan, subRes, opts);
    }
    return;
  }
  recordDoctorFixActivity(plan, enriched, opts);
}

/**
 * Project a Doctor fix apply result into the stable JSON outcome record emitted by `hm doctor --fix --json`.
 *
 * @param {Record<string, any>} r
 * @param {(item: any) => string} getItemFixTier
 * @returns {Record<string, any>}
 */
export function projectDoctorFixOutcomeRecord(r, getItemFixTier) {
  return {
    key: r.key ?? null,
    kind: r.kind ?? null,
    fixTier: r.fixTier ?? getItemFixTier(r),
    title: r.title ?? null,
    status: r.status ?? null,
    ok: Boolean(r.ok),
    ...(r.targetPath ? { targetPath: r.targetPath } : {}),
    ...(r.message ? { message: r.message } : {}),
    ...(r.backupId ? { backupId: r.backupId } : {}),
    ...rollbackMetadata(r),
    ...(r.ruleId ? { ruleId: r.ruleId, ruleVersion: r.ruleVersion ?? null, fixAction: r.fixAction ?? null } : {}),
    ...(r.beforeSha256 ? { beforeSha256: r.beforeSha256 } : {}),
    ...(r.afterSha256 ? { afterSha256: r.afterSha256 } : {}),
    ...(r.verification ? { verification: r.verification } : {}),
    ...(r.verificationStatus || r.verification?.verificationStatus
      ? { verificationStatus: r.verificationStatus || r.verification.verificationStatus }
      : {}),
    ...(r.verificationDetail || r.verification?.verificationDetail
      ? { verificationDetail: r.verificationDetail || r.verification.verificationDetail }
      : {}),
    ...(r.backupPath ? { backupPath: r.backupPath } : {}),
    ...(r.manifestPath ? { manifestPath: r.manifestPath } : {}),
    ...(Number.isFinite(r.freedBytes) && r.freedBytes > 0 ? { freedBytes: r.freedBytes } : {}),
    ...(Number.isFinite(r.removedCount) ? { removedCount: r.removedCount } : {}),
    ...(r.warnings?.length ? { warnings: r.warnings } : {}),
    ...(r.error ? { error: r.error } : {}),
    ...(r.kind === 'hm-shadowed'
      ? {
          kept: r.kept ?? null,
          removed:
            r.status === 'skipped' || r.status === 'noop'
              ? []
              : Array.isArray(r.removed)
                ? r.removed
                : [],
          skipped: Array.isArray(r.skipped) ? r.skipped : [],
          ...(r.partial && Array.isArray(r.leftoverDirs) && r.leftoverDirs.length > 0
            ? { partial: true, leftoverDirs: r.leftoverDirs }
            : {}),
          dryRun: false,
          configPreserved: true,
        }
      : {}),
  };
}

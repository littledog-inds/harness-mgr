// Detected AI harness settings advisor evaluation, diff preview, and backup-first atomic apply (#895).

import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { getCodexHome, normalizeFsPath } from './platform.js';
import { getHarnessById } from './catalog.js';
import { readFileHash, sleepSyncMs, writeFileAtomic } from './fs-safe.js';
import { assertAtomicDestination, checkAtomicAlias, lockWriteTarget } from './atomic-stage.js';
import { runTrustedPowerShell } from './remote/win-security.js';
import { appendActivity, redactActivityText } from './activity-log.js';
import { isProtectedBackupAuthPath } from './backup-path-rules.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { normalizeConfig, normalizeAdvisorDecisions, normalizeAdvisorVersion } from './config.js';
import { compareSemver } from './versions.js';
import { resolveAdvisorGuidance } from './advisor-guidance.js';
import {
  buildRedactedConfigDiffPreview,
  readHarnessConfigSafe,
  scrubAdvisorSecretText,
  sha256Text,
} from './advisor-patchers.js';
import {
  HARNESS_ADVISOR_CATALOG,
  formatAdvisorDisplayPath,
  formatHarnessScalarLabel,
  resolveAdvisorHomeDir,
  resolveAdvisorPlatform,
  resolveAdvisorXdgConfigHome,
} from './advisor-harness-catalog.js';

export { HARNESS_ADVISOR_CATALOG };

/**
 * @typedef {import('./advisor-harness-catalog.js').HarnessApplyMode} HarnessApplyMode
 * @typedef {import('./advisor-harness-catalog.js').HarnessAdviseInstructions} HarnessAdviseInstructions
 * @typedef {import('./advisor-harness-catalog.js').HarnessAdvisorRecommendation} HarnessAdvisorRecommendation
 * @typedef {{
 *   kind: 'harness',
 *   id: string,
 *   harnessId: string,
 *   harnessName: string,
 *   introducedIn: string,
 *   category: 'safety' | 'workflow' | 'ui' | 'privacy',
 *   title: string,
 *   why: string,
 *   guidance?: Readonly<import('./guidance-schema.js').GuidanceProvenance>,
 *   settingLabel: string,
 *   configKey: string,
 *   configPath: string,
 *   displayPath: string,
 *   configFormat: 'json' | 'toml' | 'yaml' | 'advise-only',
 *   declaredApplyMode: HarnessApplyMode,
 *   applyMode: HarnessApplyMode,
 *   fallbackReason: string | null,
 *   currentValue: unknown,
 *   recommendedValue: unknown,
 *   currentLabel: string,
 *   recommendedLabel: string,
 *   diffPreview: { identical: boolean, stats: { added: number, removed: number, modified: number }, lines: string[], text: string, truncated: boolean } | null,
 *   beforeSha256: string | null,
 *   currentValueSha256: string,
 *   adviseInstructions: HarnessAdviseInstructions,
 *   previousDecision: import('./types.js').AdvisorDecisionRecord | null,
 *   newlyDetectedHarness: boolean,
 * }} PendingHarnessRecommendation
 */

/**
 * Return the active harness advisor catalog (default `HARNESS_ADVISOR_CATALOG`, or test override).
 * @param {readonly HarnessAdvisorRecommendation[] | null | undefined} [customCatalog]
 * @returns {readonly HarnessAdvisorRecommendation[]}
 */
export function getHarnessAdvisorCatalog(customCatalog = null) {
  if (Array.isArray(customCatalog)) return customCatalog;
  return HARNESS_ADVISOR_CATALOG;
}

/**
 * Return the distinct catalog harness IDs that have advisor recommendations.
 * @param {readonly HarnessAdvisorRecommendation[] | null | undefined} [customCatalog]
 * @returns {string[]}
 */
export function getAdvisorHarnessIds(customCatalog = null) {
  const catalog = getHarnessAdvisorCatalog(customCatalog);
  return [...new Set(catalog.map((r) => String(r?.harnessId || '').trim().toLowerCase()).filter(Boolean))];
}

/**
 * Normalize flexible detected-harness input (`HarnessItem[]`, `string[]`, or `Set<string>`)
 * into a sorted list of lowercase detected catalog harness IDs.
 *
 * @param {unknown} detectedHarnesses
 * @returns {string[]}
 */
export function extractDetectedHarnessIds(detectedHarnesses) {
  if (!detectedHarnesses) return [];
  const rawList =
    detectedHarnesses instanceof Set
      ? [...detectedHarnesses]
      : Array.isArray(detectedHarnesses)
        ? detectedHarnesses
        : [];
  const out = new Set();
  for (const entry of rawList) {
    if (typeof entry === 'string') {
      const id = entry.trim().toLowerCase();
      if (id) out.add(id);
    } else if (entry && typeof entry === 'object') {
      const obj = /** @type {Record<string, any>} */ (entry);
      if (obj.installed === false || obj.ignored === true) continue;
      if (obj.installed === true || obj.detected === true) {
        const id = typeof obj.id === 'string' ? obj.id.trim().toLowerCase() : '';
        if (id) out.add(id);
      }
    }
  }
  return [...out].sort();
}

function resolveRecommendationConfigPath(rec, pathCtx) {
  const raw = typeof rec.configPath === 'function' ? rec.configPath(pathCtx) : String(rec.configPath || '');
  if (isRemoteOrWslUncPath(raw)) return raw;
  return path.resolve(raw);
}

function sanitizeDetectedValue(value) {
  if (value === undefined || value === null) return value;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return scrubAdvisorSecretText(value);
  return '[redacted-object]';
}

function stableSerializeValue(value, seen = new Set(), depth = 0) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'object') {
    if (depth >= 32) return '"[max-depth]"';
    if (seen.has(value)) return '"[circular]"';
    seen.add(value);
    const out = Array.isArray(value)
      ? `[${value.map((item) => stableSerializeValue(item, seen, depth + 1)).join(',')}]`
      : `{${Object.keys(value)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${stableSerializeValue(/** @type {Record<string, unknown>} */ (value)[k], seen, depth + 1)}`)
          .join(',')}}`;
    seen.delete(value);
    return out;
  }
  return JSON.stringify(String(value));
}

function fingerprintDetectedValue(value) {
  return sha256Text(stableSerializeValue(value));
}

function isPathWithinRootNative(targetPath, rootDir) {
  const absTarget = path.resolve(targetPath);
  const absRoot = path.resolve(rootDir);
  const rel = path.relative(normalizeFsPath(absRoot), normalizeFsPath(absTarget));
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

function findContainingStandardBackupRoot(targetPath, { homeDir, env, platform }) {
  if (!targetPath || isRemoteOrWslUncPath(targetPath)) return null;
  const isRootDir = (p) => {
    const abs = path.resolve(p);
    return normalizeFsPath(abs) === normalizeFsPath(path.parse(abs).root);
  };
  const candidates = [homeDir, getCodexHome(homeDir, env), resolveAdvisorXdgConfigHome(homeDir, env, platform)];
  if (platform === 'win32') {
    if (typeof env?.APPDATA === 'string' && env.APPDATA.trim()) candidates.push(env.APPDATA.trim());
    if (typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()) candidates.push(env.LOCALAPPDATA.trim());
  }
  for (const root of candidates) {
    if (!root || isRemoteOrWslUncPath(root) || isRootDir(root)) continue;
    if (isPathWithinRootNative(targetPath, root)) return path.resolve(root);
  }
  return null;
}

function scrubAdviseInstructions(raw, format) {
  const snippet = scrubAdvisorSecretText(raw?.snippet || '', { format });
  const command = raw?.command ? scrubAdvisorSecretText(String(raw.command), {}) : null;
  const docsUrl = typeof raw?.docsUrl === 'string' && raw.docsUrl.trim() ? raw.docsUrl.trim() : null;
  return { snippet, command, docsUrl };
}

/**
 * Evaluate a single harness recommendation against the live filesystem config (read-only).
 * Automatically falls back to `advise-only` when the config file is missing, symlinked,
 * unparseable, uses an unsupported format, or fails schema/patch verification.
 *
 * @param {HarnessAdvisorRecommendation} rec
 * @param {{
 *   homeDir?: string,
 *   env?: Record<string, any>,
 *   platform?: string,
 *   previousDecision?: import('./types.js').AdvisorDecisionRecord | null,
 *   newlyDetectedHarness?: boolean,
 * }} [ctx]
 * @returns {PendingHarnessRecommendation | null}
 */
export function evaluateHarnessRecommendation(rec, ctx = {}) {
  if (!rec || typeof rec.id !== 'string' || typeof rec.harnessId !== 'string') return null;
  const env = ctx.env || process.env;
  const homeDir = resolveAdvisorHomeDir(ctx, env);
  const platform = resolveAdvisorPlatform(env, ctx.platform);
  const targetPath = resolveRecommendationConfigPath(rec, { homeDir, env, platform });
  const displayPath = formatAdvisorDisplayPath(targetPath, homeDir);
  const containingRoot = findContainingStandardBackupRoot(targetPath, { homeDir, env, platform });
  const fileRead = readHarnessConfigSafe(targetPath, { containingRoot });

  let detected;
  if (fileRead.status === 'protected') {
    detected = {
      applicable: true,
      currentValue: undefined,
      currentLabel: 'protected file',
      recommendedLabel: formatHarnessScalarLabel(rec.recommendedValue),
      canAutoApply: false,
      fallbackReason: fileRead.reason,
    };
  } else {
    try {
      detected = rec.detectCurrent(fileRead.status === 'ok' ? fileRead.content : null, {
        homeDir,
        env,
        configPath: targetPath,
        fileStatus: fileRead.status,
        fileReadReason: fileRead.reason,
      });
    } catch {
      detected = {
        applicable: true,
        currentValue: undefined,
        currentLabel: 'unparseable',
        recommendedLabel: formatHarnessScalarLabel(rec.recommendedValue),
        canAutoApply: false,
        fallbackReason: 'Could not inspect config file safely; apply manually',
      };
    }
  }
  if (!detected || !detected.applicable) return null;

  const catalogMeta = getHarnessById(rec.harnessId);
  const harnessName = rec.harnessName || catalogMeta?.name || rec.harnessId;
  const format = rec.configFormat === 'advise-only' ? null : rec.configFormat;

  /** @type {HarnessApplyMode} */
  let effectiveMode = rec.applyMode === 'auto-apply' ? 'auto-apply' : 'advise-only';
  let fallbackReason = detected.fallbackReason || null;
  let diffPreview = null;

  if (effectiveMode === 'auto-apply') {
    if (fileRead.status !== 'ok' || typeof fileRead.content !== 'string') {
      effectiveMode = 'advise-only';
      fallbackReason = fileRead.reason || fallbackReason || 'Target config file is not safely patchable';
    } else if (fileRead.readOnly) {
      effectiveMode = 'advise-only';
      fallbackReason = 'Config file is read-only; apply manually to preserve file permissions';
    } else if (!detected.canAutoApply || typeof rec.patchContent !== 'function') {
      effectiveMode = 'advise-only';
      fallbackReason = fallbackReason || 'Target config format cannot be safely auto-patched';
    } else if (!containingRoot) {
      effectiveMode = 'advise-only';
      fallbackReason = 'Config path is outside standard backup/restore roots; apply manually so backups remain restorable';
    } else {
      let patched;
      try {
        patched = rec.patchContent(fileRead.content, { homeDir, env, configPath: targetPath });
      } catch {
        patched = { ok: false, code: 'patch-error', reason: 'Patch generator failed; apply manually' };
      }
      if (!patched || !patched.ok) {
        effectiveMode = 'advise-only';
        fallbackReason = patched?.reason || 'Config cannot be safely auto-patched; apply manually';
      } else if (!patched.changed || patched.afterContent === fileRead.content) {
        return null;
      } else {
        diffPreview = buildRedactedConfigDiffPreview(fileRead.content, patched.afterContent, {
          filePath: targetPath,
          format,
          homeDir,
        });
        fallbackReason = null;
      }
    }
  } else if (!fallbackReason) {
    fallbackReason = fileRead.status === 'missing' ? fileRead.reason : 'Manual review recommended';
  }

  const guidance = rec.guidance || resolveAdvisorGuidance(rec);
  return {
    kind: 'harness',
    id: rec.id,
    harnessId: rec.harnessId,
    harnessName,
    introducedIn: rec.introducedIn,
    category: rec.category,
    title: rec.title,
    why: rec.why,
    ...(guidance ? { guidance } : {}),
    settingLabel: rec.settingLabel,
    configKey: `${rec.harnessId}:${rec.settingLabel}`,
    configPath: targetPath,
    displayPath,
    configFormat: rec.configFormat,
    declaredApplyMode: rec.applyMode,
    applyMode: effectiveMode,
    fallbackReason: fallbackReason ? scrubAdvisorSecretText(fallbackReason) : null,
    currentValue: sanitizeDetectedValue(detected.currentValue),
    recommendedValue: rec.recommendedValue,
    currentLabel: scrubAdvisorSecretText(detected.currentLabel || formatHarnessScalarLabel(detected.currentValue)),
    recommendedLabel: scrubAdvisorSecretText(detected.recommendedLabel || formatHarnessScalarLabel(rec.recommendedValue)),
    diffPreview,
    beforeSha256: fileRead.sha256,
    currentValueSha256: fingerprintDetectedValue(detected.currentValue),
    adviseInstructions: scrubAdviseInstructions(rec.adviseInstructions, format),
    previousDecision: ctx.previousDecision || null,
    newlyDetectedHarness: Boolean(ctx.newlyDetectedHarness),
  };
}

/**
 * Compute pending recommendations strictly for detected AI harnesses.
 *
 * @param {Record<string, unknown> | null | undefined} config
 * @param {unknown} detectedHarnesses
 * @param {Record<string, any>} [env]
 * @param {{
 *   homeDir?: string,
 *   onlyNewSinceLastReview?: boolean,
 *   includeDecided?: boolean,
 *   sinceVersion?: string | null,
 *   requireBaselineVersion?: boolean,
 *   harnessCatalog?: readonly HarnessAdvisorRecommendation[] | null,
 * }} [options]
 * @returns {PendingHarnessRecommendation[]}
 */
export function getPendingHarnessRecommendations(config, detectedHarnesses, env = process.env, options = {}) {
  const detectedIds = extractDetectedHarnessIds(detectedHarnesses);
  if (detectedIds.length === 0) return [];
  const detectedSet = new Set(detectedIds);

  const cfg = normalizeConfig(config);
  const catalog = getHarnessAdvisorCatalog(options.harnessCatalog);
  const decisions = normalizeAdvisorDecisions(cfg.advisorDecisions);
  const seenHarnesses = new Set(Array.isArray(cfg.advisorSeenHarnesses) ? cfg.advisorSeenHarnesses : []);
  const includeDecided = Boolean(options.includeDecided);
  const onlyNew = Boolean(options.onlyNewSinceLastReview);
  const sinceVersion = normalizeAdvisorVersion(
    options.sinceVersion !== undefined
      ? options.sinceVersion
      : cfg.advisorLastReviewedVersion || cfg.lastSeenVersion
  );

  if (onlyNew && options.requireBaselineVersion && !sinceVersion && seenHarnesses.size === 0) {
    return [];
  }

  /** @type {PendingHarnessRecommendation[]} */
  const pending = [];
  for (const rec of catalog) {
    if (!rec || typeof rec.id !== 'string' || typeof rec.harnessId !== 'string') continue;
    const hId = rec.harnessId.trim().toLowerCase();
    if (!detectedSet.has(hId)) continue;

    const prevDecision = Object.hasOwn(decisions, rec.id) ? decisions[rec.id] : null;
    if (!includeDecided && prevDecision) continue;

    const isNewlyDetectedHarness = Boolean(sinceVersion || seenHarnesses.size > 0) && !seenHarnesses.has(hId);
    if (onlyNew && (sinceVersion || seenHarnesses.size > 0)) {
      const cmp = sinceVersion ? compareSemver(rec.introducedIn, sinceVersion) : null;
      const isNewReleaseItem = cmp !== null && cmp > 0;
      if (!isNewReleaseItem && !isNewlyDetectedHarness) continue;
    }

    const evaluated = evaluateHarnessRecommendation(rec, {
      homeDir: options.homeDir,
      env,
      previousDecision: prevDecision,
      newlyDetectedHarness: isNewlyDetectedHarness,
    });
    if (evaluated) pending.push(evaluated);
  }
  return pending;
}

function normalizeDecisionEntries(decisionsOrItems) {
  /** @type {Array<{ id: string, decision: 'accepted' | 'kept' | 'dismissed' | 'skipped' }>} */
  const out = [];
  if (Array.isArray(decisionsOrItems)) {
    for (const entry of decisionsOrItems) {
      if (typeof entry === 'string') {
        out.push({ id: entry.trim().toLowerCase(), decision: 'accepted' });
      } else if (entry && typeof entry === 'object') {
        const rec = /** @type {Record<string, any>} */ (entry);
        const id = typeof rec.id === 'string' ? rec.id.trim().toLowerCase() : '';
        if (!id) continue;
        const d = typeof rec.decision === 'string' ? rec.decision.trim().toLowerCase() : 'accepted';
        if (d === 'accepted' || d === 'kept' || d === 'dismissed' || d === 'skipped') {
          out.push({ id, decision: d });
        }
      }
    }
    return out;
  }
  if (decisionsOrItems && typeof decisionsOrItems === 'object') {
    for (const [k, v] of Object.entries(decisionsOrItems)) {
      const id = k.trim().toLowerCase();
      const d = typeof v === 'string' ? v.trim().toLowerCase() : '';
      if (id && (d === 'accepted' || d === 'kept' || d === 'dismissed' || d === 'skipped')) {
        out.push({ id, decision: d });
      }
    }
  }
  return out;
}

function snapshotContainsTarget(snapshot, targetPath) {
  const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
  const want = normalizeFsPath(path.resolve(targetPath));
  return entries.some((e) => typeof e?.path === 'string' && normalizeFsPath(path.resolve(e.path)) === want);
}

function partitionHarnessDecisions(entries, evalById) {
  /** @type {PendingHarnessRecommendation[]} */
  const autoApplyQueue = [];
  /** @type {Array<{ id: string, decision: 'accepted' | 'kept' | 'dismissed' }>} */
  const decisionRecords = [];
  /** @type {string[]} */
  const adviseOnlyAccepted = [];
  /** @type {string[]} */
  const kept = [];
  /** @type {string[]} */
  const dismissed = [];
  /** @type {string[]} */
  const skipped = [];

  for (const entry of entries) {
    const ev = evalById.get(entry.id);
    if (!ev) continue;
    if (entry.decision === 'skipped') {
      skipped.push(ev.id);
    } else if (entry.decision === 'kept') {
      kept.push(ev.id);
      decisionRecords.push({ id: ev.id, decision: 'kept' });
    } else if (entry.decision === 'dismissed') {
      dismissed.push(ev.id);
      decisionRecords.push({ id: ev.id, decision: 'dismissed' });
    } else if (ev.applyMode === 'auto-apply') {
      autoApplyQueue.push(ev);
    } else {
      adviseOnlyAccepted.push(ev.id);
      decisionRecords.push({ id: ev.id, decision: 'accepted' });
    }
  }
  return { autoApplyQueue, decisionRecords, adviseOnlyAccepted, kept, dismissed, skipped };
}

async function createHarnessPreMutationBackup(
  autoApplyQueue,
  { homeDir, configDir, env, platform: explicitPlatform, createBackupSnapshotFn, signal }
) {
  const uniqueTargetPaths = [...new Set(autoApplyQueue.map((ev) => path.resolve(ev.configPath)))];
  const backupFn =
    typeof createBackupSnapshotFn === 'function'
      ? createBackupSnapshotFn
      : (await import('./backup.js')).createBackupSnapshotAsync;
  const backupNote = redactActivityText(
    `advisor harness apply: ${autoApplyQueue.map((ev) => ev.id).join(', ')}`,
    180
  );
  const codexHome = getCodexHome(homeDir, env);
  const platform = resolveAdvisorPlatform(env, explicitPlatform);
  const resolvedXdg = resolveAdvisorXdgConfigHome(homeDir, env, platform);
  const xdgConfigHome = resolvedXdg && !isRemoteOrWslUncPath(resolvedXdg) ? resolvedXdg : undefined;
  const appData = platform === 'win32' && typeof env?.APPDATA === 'string' && env.APPDATA.trim() ? env.APPDATA.trim() : undefined;
  const localAppData =
    platform === 'win32' && typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim() ? env.LOCALAPPDATA.trim() : undefined;
  const backupRes = await Promise.resolve(
    backupFn({
      targets: uniqueTargetPaths,
      fileTargets: uniqueTargetPaths,
      requiredPaths: uniqueTargetPaths,
      homeDir,
      configDir,
      codexHome,
      ...(xdgConfigHome ? { xdgConfigHome } : {}),
      ...(appData ? { appData } : {}),
      ...(localAppData ? { localAppData } : {}),
      trigger: 'auto:advisor-harness',
      note: backupNote,
      ...(signal ? { signal } : {}),
    })
  );
  const missing =
    backupRes?.ok && backupRes.snapshot
      ? uniqueTargetPaths.filter((p) => !snapshotContainsTarget(backupRes.snapshot, p))
      : uniqueTargetPaths;

  if (!backupRes?.ok || !backupRes.snapshot?.id || missing.length > 0) {
    const errMsg =
      backupRes?.error ||
      `Backup snapshot did not capture target config(s): ${missing.map((p) => formatAdvisorDisplayPath(p, homeDir)).join(', ')}`;
    return { ok: false, backupId: null, snapshotHashes: new Map(), error: redactActivityText(errMsg, 220) };
  }
  /** @type {Map<string, string>} */
  const snapshotHashes = new Map();
  for (const entry of Array.isArray(backupRes.snapshot?.entries) ? backupRes.snapshot.entries : []) {
    if (typeof entry?.path === 'string' && typeof entry?.sha256 === 'string' && entry.sha256) {
      snapshotHashes.set(normalizeFsPath(path.resolve(entry.path)), entry.sha256);
    }
  }
  return { ok: true, backupId: backupRes.snapshot.id, snapshotHashes, error: null };
}

// Pure-.NET script (zero cmdlets) executed via runTrustedPowerShell (scrubbed PSModulePath + kernel SystemRoot):
// creates the exclusive staging file WITH the destination's exact NTFS Access DACL at CreateFile time,
// streams UTF-8 bytes from stdin directly through that same open FileStream handle, and flushes to disk.
const WIN_STAGE_AND_WRITE_ACL_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "$ProgressPreference='SilentlyContinue'",
  'trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }',
  '$sec=[Security.AccessControl.AccessControlSections]::Access',
  '$sddl=([Security.AccessControl.FileSecurity]::new($env:HM_ACL_SRC,$sec)).GetSecurityDescriptorSddlForm($sec)',
  '$dstSec=[Security.AccessControl.FileSecurity]::new()',
  '$dstSec.SetSecurityDescriptorSddlForm($sddl,$sec)',
  '$s=[IO.FileStream]::new($env:HM_ACL_DST,[IO.FileMode]::CreateNew,[Security.AccessControl.FileSystemRights]::Write,[IO.FileShare]::None,4096,[IO.FileOptions]::None,$dstSec)',
  'try {',
  '  [Console]::OpenStandardInput().CopyTo($s)',
  '  $s.Flush($true)',
  '} finally {',
  '  $s.Dispose()',
  '}',
  '[Console]::Out.Write("ok=1`n")',
].join('\n');

/**
 * Create an exclusive sibling staging file on Windows with the exact NTFS Access DACL of `srcPath`
 * applied at kernel creation time, write `content` through that same handle, and flush to disk.
 * Fails closed on any error.
 * @param {string} srcPath
 * @param {string} dstPath
 * @param {string} content
 */
function createAndWriteWindowsAclStagedFile(srcPath, dstPath, content) {
  try {
    runTrustedPowerShell(WIN_STAGE_AND_WRITE_ACL_SCRIPT, {
      env: { HM_ACL_SRC: srcPath, HM_ACL_DST: dstPath },
      input: Buffer.from(content, 'utf8'),
    });
  } catch (err) {
    const detail = String(err?.message || err || 'ACL staging failed').trim();
    throw new Error(`Could not preserve Windows NTFS permissions (${detail}); apply manually`);
  }
}

/**
 * Replace an existing harness config atomically on Windows while preserving its NTFS DACL.
 * Creates and writes the staging file through a single FileStream opened with the target DACL
 * (zero broader-ACL window and zero reopen TOCTOU), flushes storage errors before rename,
 * and holds lockWriteTarget across final hash check and rename.
 * @param {string} destPath
 * @param {string} content
 * @param {{ expectedHash: string | null, copyWindowsDaclFn?: (src: string, dst: string, content: string) => void }} opts
 */
function writeHarnessConfigWinPreservingAcl(destPath, content, { expectedHash, copyWindowsDaclFn }) {
  assertAtomicDestination(destPath);
  checkAtomicAlias(destPath);
  if (expectedHash && readFileHash(destPath) !== expectedHash) {
    throw Object.assign(new Error('File changed before commit. Read the current file and retry.'), { code: 'ECONFLICT' });
  }
  const dir = path.dirname(destPath);
  const tmpPath = path.join(dir, `.hm-advisor-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  const stageAndWrite =
    typeof copyWindowsDaclFn === 'function' ? copyWindowsDaclFn : createAndWriteWindowsAclStagedFile;
  let renamed = false;
  let release = null;
  try {
    // 1. Create exclusive staging file WITH destination DACL, write UTF-8 bytes, and flush via one open handle.
    stageAndWrite(destPath, tmpPath, content);
    // 2. Serialize final hash check and rename under the target write lock (matching writeFileAtomic).
    release = lockWriteTarget(destPath, { isWin: true, requireFile: true });
    const retryCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
    const delays = [10, 25, 50];
    for (let attempt = 0; ; attempt++) {
      try {
        checkAtomicAlias(destPath);
        if (expectedHash && readFileHash(destPath) !== expectedHash) {
          throw Object.assign(new Error('File changed before commit. Read the current file and retry.'), { code: 'ECONFLICT' });
        }
        fs.renameSync(tmpPath, destPath);
        renamed = true;
        break;
      } catch (err) {
        if (!retryCodes.has(err?.code || '') || attempt >= delays.length) throw err;
        sleepSyncMs(delays[attempt]);
      }
    }
  } finally {
    try { release?.(); } catch { /* Best-effort write-lock release. */ }
    if (!renamed) {
      try { fs.unlinkSync(tmpPath); } catch { /* Best-effort cleanup of failed temp file. */ }
    }
  }
}

/**
 * @feature config-writes
 * @boundary Re-reads one target harness config without following symlinks, re-patches, and writes atomically with 0600 permissions (preserving NTFS DACLs on Windows).
 */
function applySingleHarnessEdit(
  ev,
  provider,
  { homeDir, env, platform: explicitPlatform, configDir, backupId, expectedFileSha256, source, writeFn, hasCustomWriteFn, copyWindowsDaclFn, logFn }
) {
  if (!provider || typeof provider.patchContent !== 'function') {
    return { ok: false, error: 'Provider does not support auto-apply' };
  }
  if (isRemoteOrWslUncPath(ev.configPath)) {
    return { ok: false, error: 'Remote or UNC config path cannot be auto-applied' };
  }
  if (isProtectedBackupAuthPath(ev.configPath)) {
    return { ok: false, error: 'Config path resolves to a protected auth/credential file; refusing to modify' };
  }
  const platform = resolveAdvisorPlatform(env, explicitPlatform);
  const liveConfigPath = resolveRecommendationConfigPath(provider, { homeDir, env, platform });
  if (
    isRemoteOrWslUncPath(liveConfigPath) ||
    normalizeFsPath(path.resolve(liveConfigPath)) !== normalizeFsPath(path.resolve(ev.configPath))
  ) {
    return {
      ok: false,
      error: 'Active config path changed since preview; re-run hm setup to review updated target',
    };
  }
  const containingRoot = findContainingStandardBackupRoot(ev.configPath, { homeDir, env, platform });
  if (!containingRoot) {
    return { ok: false, error: 'Config path is outside standard backup/restore roots; apply manually' };
  }
  const fresh = readHarnessConfigSafe(ev.configPath, { containingRoot });
  if (fresh.status !== 'ok' || typeof fresh.content !== 'string') {
    return { ok: false, error: fresh.reason || 'Target config is no longer readable safely' };
  }
  if (fresh.readOnly) {
    return {
      ok: false,
      error: 'Target config file is read-only; refusing to overwrite read-only permissions',
    };
  }
  if (expectedFileSha256 && fresh.sha256 !== expectedFileSha256) {
    return {
      ok: false,
      error: 'Target config changed after backup snapshot was created; re-run hm setup to create a fresh backup before applying',
    };
  }
  let liveDetected = null;
  try {
    liveDetected = provider.detectCurrent(fresh.content, { homeDir, env, configPath: ev.configPath });
  } catch {
    return { ok: false, error: 'Target config could not be re-inspected safely before apply' };
  }
  if (!liveDetected?.applicable) {
    return { ok: true, changed: false, change: null };
  }
  const liveFingerprint = fingerprintDetectedValue(liveDetected.currentValue);
  const expectedFingerprint =
    typeof ev.currentValueSha256 === 'string' && ev.currentValueSha256
      ? ev.currentValueSha256
      : fingerprintDetectedValue(ev.currentValue);
  if (liveFingerprint !== expectedFingerprint) {
    return {
      ok: false,
      error: `Setting "${ev.settingLabel}" changed externally since preview; re-run hm setup to review updated diff`,
    };
  }
  if (!liveDetected.canAutoApply) {
    return {
      ok: false,
      error: scrubAdvisorSecretText(
        liveDetected.fallbackReason || `Setting "${ev.settingLabel}" can no longer be safely auto-applied; apply manually`
      ),
    };
  }
  let patched;
  try {
    patched = provider.patchContent(fresh.content, { homeDir, env, configPath: ev.configPath });
  } catch (err) {
    patched = { ok: false, code: 'patch-error', reason: err?.message || 'Patch failed' };
  }
  if (!patched?.ok) {
    return { ok: false, error: scrubAdvisorSecretText(patched?.reason || 'Config could not be safely patched') };
  }
  if (!patched.changed) {
    return { ok: true, changed: false, change: null };
  }

  const format = ev.configFormat === 'advise-only' ? null : ev.configFormat;
  const diffPreview = buildRedactedConfigDiffPreview(fresh.content, patched.afterContent, {
    filePath: ev.configPath,
    format,
    homeDir,
  });
  try {
    if (!hasCustomWriteFn && platform === 'win32') {
      writeHarnessConfigWinPreservingAcl(ev.configPath, patched.afterContent, {
        expectedHash: fresh.sha256,
        copyWindowsDaclFn,
      });
    } else {
      writeFn(ev.configPath, patched.afterContent, { mode: 0o600, expectedHash: fresh.sha256 });
    }
  } catch (err) {
    return { ok: false, error: redactActivityText(err?.message || 'Atomic write failed', 180) };
  }

  try {
    logFn(
      {
        action: 'config',
        source: source || 'cli',
        targets: [ev.harnessId],
        outcome: 'ok',
        summary: redactActivityText(
          `Advisor applied ${ev.id} to ${ev.displayPath}${backupId ? ` (backup ${backupId})` : ''}`,
          200
        ),
      },
      configDir ? { configDir } : {}
    );
  } catch {
    // Activity log is best-effort; never fail an already-committed config write
  }

  return {
    ok: true,
    changed: true,
    afterSha256: sha256Text(patched.afterContent),
    change: {
      id: ev.id,
      harnessId: ev.harnessId,
      harnessName: ev.harnessName,
      title: ev.title,
      settingLabel: ev.settingLabel,
      configPath: ev.configPath,
      displayPath: ev.displayPath,
      beforeLabel: ev.currentLabel,
      afterLabel: ev.recommendedLabel,
      backupId,
      diffPreview,
    },
  };
}

/**
 * Apply accepted external AI harness config recommendations with mandatory pre-mutation backup
 * (`src/backup.js`), fail-closed backup enforcement, atomic 0600 writes (`writeFileAtomic`),
 * and secret-redacted activity logging.
 *
 * @param {unknown} decisionsOrItems
 * @param {readonly PendingHarnessRecommendation[]} evaluatedItems
 * @param {{
 *   homeDir?: string,
 *   configDir?: string,
 *   env?: Record<string, any>,
 *   platform?: string,
 *   dryRun?: boolean,
 *   confirmExternalWrites?: boolean,
 *   allowWithoutBackup?: boolean,
 *   source?: 'cli' | 'tui',
 *   signal?: AbortSignal | null,
 *   isCancelled?: () => boolean,
 *   harnessCatalog?: readonly HarnessAdvisorRecommendation[] | null,
 *   createBackupSnapshotFn?: (opts?: Record<string, any>) => any,
 *   writeFileAtomicFn?: typeof writeFileAtomic,
 *   copyWindowsDaclFn?: (src: string, dst: string, content: string) => void,
 *   appendActivityFn?: typeof appendActivity,
 * }} [opts]
 * @feature config-writes
 * @feature backup-store
 * @boundary Creates a restorable backup snapshot via createBackupSnapshot() before atomically writing supported third-party harness configs with writeFileAtomic() (0600, fail-closed on backup failure unless --force / allowWithoutBackup is explicitly set).
 */
export async function applyHarnessRecommendations(decisionsOrItems, evaluatedItems, opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const confirmExternalWrites = Boolean(opts.confirmExternalWrites);
  const allowWithoutBackup = Boolean(opts.allowWithoutBackup);
  const isAborted = () => Boolean(opts.signal?.aborted || opts.isCancelled?.());
  const env = opts.env || process.env;
  const homeDir = resolveAdvisorHomeDir(opts, env);
  const catalogById = new Map(getHarnessAdvisorCatalog(opts.harnessCatalog).map((r) => [r.id, r]));
  const evalById = new Map((evaluatedItems || []).map((r) => [r.id, r]));
  const part = partitionHarnessDecisions(normalizeDecisionEntries(decisionsOrItems), evalById);
  const baseResult = {
    adviseOnlyAccepted: part.adviseOnlyAccepted,
    kept: part.kept,
    dismissed: part.dismissed,
    skipped: part.skipped,
  };

  if (part.autoApplyQueue.length === 0) {
    return {
      ok: true, code: null, error: null, dryRun, wrote: false, requiresConfirmation: false, backupId: null, backupFailed: false, backupError: null,
      applied: [], changes: [], deferredExternal: [], failed: [], decisionRecords: part.decisionRecords,
      ...baseResult,
    };
  }

  if (!dryRun && !confirmExternalWrites) {
    return {
      ok: true, code: null, error: null, dryRun: false, wrote: false, requiresConfirmation: true, backupId: null, backupFailed: false, backupError: null,
      applied: [], changes: [], failed: [], decisionRecords: part.decisionRecords,
      deferredExternal: part.autoApplyQueue.map((ev) => ({
        id: ev.id, harnessId: ev.harnessId, title: ev.title,
        configPath: ev.configPath, displayPath: ev.displayPath, diffPreview: ev.diffPreview,
      })),
      ...baseResult,
    };
  }

  if (dryRun) {
    return {
      ok: true, code: null, error: null, dryRun: true, wrote: false, requiresConfirmation: false, backupId: null, backupFailed: false, backupError: null,
      applied: part.autoApplyQueue.map((ev) => ev.id),
      changes: part.autoApplyQueue.map((ev) => ({
        id: ev.id, harnessId: ev.harnessId, harnessName: ev.harnessName, title: ev.title,
        settingLabel: ev.settingLabel, configPath: ev.configPath, displayPath: ev.displayPath,
        beforeLabel: ev.currentLabel, afterLabel: ev.recommendedLabel, diffPreview: ev.diffPreview,
      })),
      deferredExternal: [], failed: [],
      decisionRecords: [
        ...part.decisionRecords,
        ...part.autoApplyQueue.map((ev) => ({ id: ev.id, decision: /** @type {'accepted'} */ ('accepted') })),
      ],
      ...baseResult,
    };
  }

  const protectedTargets = part.autoApplyQueue.filter(
    (ev) => isRemoteOrWslUncPath(ev.configPath) || isProtectedBackupAuthPath(ev.configPath)
  );
  if (!dryRun && protectedTargets.length > 0) {
    return {
      ok: false,
      code: 'PROTECTED_PATH',
      error: `Refusing to modify protected or remote config path(s): ${protectedTargets.map((ev) => ev.displayPath).join(', ')}`,
      dryRun: false,
      wrote: false,
      requiresConfirmation: false,
      backupId: null,
      backupFailed: false,
      backupError: null,
      applied: [],
      changes: [],
      deferredExternal: [],
      decisionRecords: part.decisionRecords,
      failed: protectedTargets.map((ev) => ({
        id: ev.id,
        harnessId: ev.harnessId,
        displayPath: ev.displayPath,
        error: 'Config path resolves to a protected auth/credential or remote path; refusing to modify',
      })),
      ...baseResult,
    };
  }

  if (isAborted()) {
    return {
      ok: false, code: 'CANCELLED', error: 'Cancelled before backup', dryRun: false, wrote: false,
      requiresConfirmation: false, backupId: null, backupFailed: false, backupError: null,
      applied: [], changes: [], deferredExternal: [], failed: [], decisionRecords: part.decisionRecords,
      ...baseResult,
    };
  }

  const backup = await createHarnessPreMutationBackup(part.autoApplyQueue, {
    homeDir,
    configDir: opts.configDir,
    env,
    platform: opts.platform,
    createBackupSnapshotFn: opts.createBackupSnapshotFn,
    signal: opts.signal,
  });
  if (isAborted()) {
    return {
      ok: false, code: 'CANCELLED', error: 'Cancelled before writing external harness configs', dryRun: false, wrote: false,
      requiresConfirmation: false, backupId: backup.backupId, backupFailed: false, backupError: null,
      applied: [], changes: [], deferredExternal: [], failed: [], decisionRecords: part.decisionRecords,
      ...baseResult,
    };
  }
  if (!backup.ok && !allowWithoutBackup) {
    return {
      ok: false, code: 'BACKUP_FAILED', error: backup.error, dryRun: false, wrote: false,
      requiresConfirmation: false, backupId: null, backupFailed: true, backupError: backup.error,
      applied: [], changes: [],
      deferredExternal: [], decisionRecords: part.decisionRecords,
      failed: part.autoApplyQueue.map((ev) => ({
        id: ev.id, harnessId: ev.harnessId, displayPath: ev.displayPath, error: backup.error,
      })),
      ...baseResult,
    };
  }

  const hasCustomWriteFn = typeof opts.writeFileAtomicFn === 'function';
  const writeFn = hasCustomWriteFn ? opts.writeFileAtomicFn : writeFileAtomic;
  const logFn = typeof opts.appendActivityFn === 'function' ? opts.appendActivityFn : appendActivity;
  const applied = [];
  const changes = [];
  const failed = [];
  const decisionRecords = [...part.decisionRecords];

  const expectedHashes = new Map(backup.snapshotHashes || []);
  for (const ev of part.autoApplyQueue) {
    if (isAborted()) {
      return {
        ok: false, code: 'CANCELLED', error: 'Cancelled while applying external harness configs',
        dryRun: false, wrote: changes.length > 0, requiresConfirmation: false,
        backupId: backup.backupId, backupFailed: !backup.ok, backupError: backup.ok ? null : backup.error,
        applied, changes, deferredExternal: [], failed, decisionRecords,
        ...baseResult,
      };
    }
    const fileKey = normalizeFsPath(path.resolve(ev.configPath));
    const res = applySingleHarnessEdit(ev, catalogById.get(ev.id), {
      homeDir,
      env,
      platform: opts.platform,
      configDir: opts.configDir,
      backupId: backup.backupId,
      expectedFileSha256: expectedHashes.get(fileKey) || null,
      source: opts.source || 'cli',
      writeFn,
      hasCustomWriteFn,
      copyWindowsDaclFn: opts.copyWindowsDaclFn,
      logFn,
    });
    if (!res.ok) {
      failed.push({ id: ev.id, harnessId: ev.harnessId, displayPath: ev.displayPath, error: res.error });
      continue;
    }
    applied.push(ev.id);
    decisionRecords.push({ id: ev.id, decision: 'accepted' });
    if (res.changed && res.change) {
      if (res.afterSha256) expectedHashes.set(fileKey, res.afterSha256);
      changes.push(res.change);
    }
  }

  return {
    ok: failed.length === 0,
    code: failed.length > 0 ? 'HARNESS_APPLY_PARTIAL' : null,
    error: failed.length > 0 ? failed.map((f) => `${f.id}: ${f.error}`).join('; ') : null,
    dryRun: false, wrote: changes.length > 0, requiresConfirmation: false,
    backupId: backup.backupId, backupFailed: !backup.ok, backupError: backup.ok ? null : backup.error,
    applied, changes, deferredExternal: [], failed, decisionRecords,
    ...baseResult,
  };
}

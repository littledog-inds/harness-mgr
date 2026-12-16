// Structured, secret-redacted failure packets & bug-report builders for Doctor fix-all runs (#1028).
// Captures apply failures, post-fix verification failures (#1027), and findings still detected after
// the final Doctor re-scan, with strict redaction of secrets, tokens, and personal home paths.

import os from 'node:os';
import { getAppVersion } from '../app-version.js';
import { IS_WSL, WSL_DISTRO } from '../platform.js';
import { redactSensitiveOutput } from '../redaction.js';
import { redactDoctorHomePath, redactDoctorText } from '../doctor-tier3.js';
import { resolveDoctorFixAction, resolveDoctorFixRuleId } from './fix-ledger.js';
import { buildBackupRestoreCommand } from './fix-verify.js';
import {
  POST_FIX_VERIFICATION_STATUS,
  isInstallerNonRollbackItem,
  isManualRollbackOnlyItem,
} from './post-fix-rollback.js';

const MAX_VERIFIER_LINES = 24;
const MAX_LINE_CHARS = 360;
const MAX_TITLE_CHARS = 180;
const SAFE_DISTRO_RE = /^[A-Za-z0-9._-]{1,40}$/;
const POSIX_USER_PROFILE_PREFIX_RE = /^(\/(?:Users|home)\/[^/\\]+)(?=[/\\]|$)/;
const WIN_USER_PROFILE_PREFIX_RE = /^([A-Za-z]:[\\/]Users[\\/][^/\\]+)(?=[/\\]|$)/i;
const WSL_USER_PROFILE_PREFIX_RE = /^(\/mnt\/[a-z]\/users\/[^/\\]+)(?=[/\\]|$)/i;
const SHARED_PROFILE_NAMES = new Set(['Shared', 'Public', 'Default', 'Default User', 'All Users']);

/**
 * @typedef {'apply-failed' | 'verification-failed' | 'still-detected' | 'unverified-rerun-required'} DoctorFixFailureStatus
 * @typedef {'apply' | 'verification' | 'still-detected' | 'unverified'} DoctorFixFailureStage
 * @typedef {'not-attempted' | 'rolled-back' | 'rollback-failed' | 'not-available' | 'manual-only' | 'settings-only'} DoctorFixRollbackStatus
 * @typedef {{
 *   ruleId: string,
 *   kind: string,
 *   fixTier: string | null,
 *   fixAction: string,
 *   title: string,
 *   targetPath: string | null,
 *   targetPaths: string[],
 *   harness: string | null,
 *   serverId: string | null,
 *   failureStage: DoctorFixFailureStage,
 *   verificationStatus: DoctorFixFailureStatus,
 *   stillDetected: boolean,
 *   applyError: string | null,
 *   verificationDetail: string | null,
 *   verifierOutput: string[],
 *   issues: string[],
 *   backupId: string | null,
 *   restoreCommand: string | null,
 *   rollbackStatus: DoctorFixRollbackStatus,
 *   rollbackDetail: string | null,
 *   hmVersion: string,
 *   os: {
 *     platform: string,
 *     arch: string,
 *     nodeVersion: string,
 *     isWsl: boolean,
 *     wslDistro: string | null,
 *   } | null,
 * }} DoctorFixFailurePacket
 */

function extractProfilePrefixes(rawPaths) {
  const prefixes = [];
  const seen = new Set();
  for (const raw of rawPaths) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const trimmed = raw.trim();
    const pm =
      trimmed.match(WSL_USER_PROFILE_PREFIX_RE) ||
      trimmed.match(POSIX_USER_PROFILE_PREFIX_RE) ||
      trimmed.match(WIN_USER_PROFILE_PREFIX_RE);
    if (!pm) continue;
    const prefix = pm[1];
    const leaf = prefix.split(/[/\\]/).pop() || '';
    if (!leaf || SHARED_PROFILE_NAMES.has(leaf)) continue;
    const key = prefix.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      prefixes.push(prefix);
    }
  }
  return prefixes.sort((a, b) => b.length - a.length);
}

function maskKnownProfilePrefixes(text, prefixes) {
  if (!text || !Array.isArray(prefixes) || prefixes.length === 0) return text;
  let out = text;
  for (const prefix of prefixes) {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`${escaped}(?=[/\\\\]|$|[^A-Za-z0-9._-])`, 'gi'), '~');
  }
  return out;
}

function redactPacketText(value, homeDir, maxLen = 0, extraProfilePrefixes = []) {
  if (value === null || value === undefined) return '';
  const masked = maskKnownProfilePrefixes(String(value), extraProfilePrefixes);
  const firstPass = redactSensitiveOutput(masked, { homeDir });
  const secondPass = redactDoctorText(firstPass, { homeDir });
  const clean = secondPass.replace(/\s+/g, ' ').trim();
  if (!maxLen || clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 3)).trimEnd()}...`;
}

function redactPacketMultiline(value, homeDir, extraProfilePrefixes = []) {
  if (value === null || value === undefined) return [];
  const masked = maskKnownProfilePrefixes(String(value), extraProfilePrefixes);
  const raw = redactSensitiveOutput(masked, { homeDir });
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const clean = redactDoctorText(line, { homeDir }).replace(/\s+/g, ' ').trim();
    if (clean) out.push(clean.length > MAX_LINE_CHARS ? `${clean.slice(0, MAX_LINE_CHARS - 3)}...` : clean);
  }
  return out;
}

function redactPacketPath(rawPath, homeDir, extraProfilePrefixes = []) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const prefixes = extraProfilePrefixes.length > 0 ? extraProfilePrefixes : extractProfilePrefixes([rawPath]);
  const masked = maskKnownProfilePrefixes(rawPath.trim(), prefixes);
  const firstPass = redactSensitiveOutput(masked, { homeDir });
  const homeNormalized = redactDoctorHomePath(firstPass, { homeDir });
  const tokenScrubbed = redactDoctorText(homeNormalized, { homeDir });
  return tokenScrubbed || null;
}

function dedupeStrings(values, limit = MAX_VERIFIER_LINES) {
  const seen = new Set();
  const out = [];
  for (const v of values) {
    if (typeof v !== 'string' || !v.trim()) continue;
    if (seen.has(v)) continue;
    seen.add(v);
    out.push(v);
    if (out.length >= limit) break;
  }
  return out;
}

function buildOsMetadata(opts = {}) {
  const platform = typeof opts.platform === 'string' && opts.platform ? opts.platform : process.platform;
  const arch = typeof opts.arch === 'string' && opts.arch ? opts.arch : process.arch;
  const nodeVersion = typeof opts.nodeVersion === 'string' && opts.nodeVersion ? opts.nodeVersion : process.version;
  const env = opts.env || process.env;
  const wslInfo = opts.wslInfo && typeof opts.wslInfo === 'object' ? opts.wslInfo : null;
  const isWsl =
    typeof opts.isWsl === 'boolean'
      ? opts.isWsl
      : typeof wslInfo?.isWsl === 'boolean'
        ? wslInfo.isWsl
        : platform === 'linux' && (IS_WSL || Boolean(env?.WSL_DISTRO_NAME || env?.WSL_INTEROP));
  const rawDistro =
    typeof opts.wslDistro === 'string'
      ? opts.wslDistro
      : typeof wslInfo?.distro === 'string'
        ? wslInfo.distro
        : isWsl
          ? WSL_DISTRO || env?.WSL_DISTRO_NAME || null
          : null;
  const trimmedDistro = typeof rawDistro === 'string' ? rawDistro.trim() : '';
  const wslDistro = isWsl && SAFE_DISTRO_RE.test(trimmedDistro) ? trimmedDistro : null;
  return { platform, arch, nodeVersion, isWsl: Boolean(isWsl), wslDistro };
}

function normCmpPath(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const cleaned = p.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function packetNormalizedPaths(item, homeDir) {
  const out = new Set();
  const raw = [
    ...(Array.isArray(item?.__allTargetPaths) ? item.__allTargetPaths : []),
    ...(Array.isArray(item?.targetPaths) ? item.targetPaths : []),
    item?.targetPath,
    item?.plan?.targetPath,
    item?.result?.targetPath,
  ];
  for (const p of raw) {
    if (typeof p !== 'string' || !p.trim()) continue;
    const red = redactPacketPath(p, homeDir);
    if (red) out.add(normCmpPath(red));
    out.add(normCmpPath(p));
  }
  return out;
}

function pathsMatchSet(entryPaths, pktPaths) {
  for (const ep of entryPaths) {
    if (pktPaths.has(ep)) return true;
    for (const pp of pktPaths) {
      if (pp.startsWith(`${ep}/`) || ep.startsWith(`${pp}/`)) return true;
    }
  }
  return false;
}

function rollbackEntryMatchesPacket(entry, backupId, pktPaths, homeDir) {
  if (!entry || entry.backupId !== backupId) return false;
  const entryPaths = [];
  if (typeof entry.targetPath === 'string' && entry.targetPath.trim()) {
    entryPaths.push(normCmpPath(entry.targetPath));
    const red = redactPacketPath(entry.targetPath, homeDir);
    if (red) entryPaths.push(normCmpPath(red));
  }
  if (Array.isArray(entry.restored)) {
    for (const r of entry.restored) {
      const rp = typeof r === 'string' ? r : r?.path;
      if (typeof rp === 'string' && rp.trim()) {
        entryPaths.push(normCmpPath(rp));
        const red = redactPacketPath(rp, homeDir);
        if (red) entryPaths.push(normCmpPath(red));
      }
    }
  }
  if (entryPaths.length > 0 && pktPaths.size > 0) {
    return pathsMatchSet(entryPaths, pktPaths);
  }
  return true;
}

function resolveRollbackState(item, backupId, rollback, homeDir) {
  if (rollback && typeof rollback === 'object') {
    const restored = Array.isArray(rollback.restored) ? rollback.restored : [];
    const failed = Array.isArray(rollback.failed) ? rollback.failed : [];
    const unrestorable = Array.isArray(rollback.unrestorable) ? rollback.unrestorable : [];
    const pktPaths = packetNormalizedPaths(item, homeDir);
    if (backupId) {
      const failHit = failed.find((f) => rollbackEntryMatchesPacket(f, backupId, pktPaths, homeDir));
      if (failHit) {
        return {
          rollbackStatus: /** @type {DoctorFixRollbackStatus} */ ('rollback-failed'),
          rollbackDetail: redactPacketText(failHit.error || 'Rollback failed', homeDir, 240) || 'Rollback failed',
        };
      }
    }
    const itemKey = typeof item?.__findingKey === 'string' ? item.__findingKey : typeof item?.key === 'string' ? item.key : null;
    const unrestHit = unrestorable.find((u) => {
      if (!u) return false;
      if (typeof u.path === 'string' && u.path.trim() && pktPaths.size > 0) {
        const uPaths = [normCmpPath(u.path)];
        const red = redactPacketPath(u.path, homeDir);
        if (red) uPaths.push(normCmpPath(red));
        return pathsMatchSet(uPaths, pktPaths);
      }
      return Boolean((backupId && u.backupId === backupId) || (itemKey && u.key === itemKey));
    });
    if (unrestHit) {
      const status =
        item?.rollbackStatus === 'manual-only' || isManualRollbackOnlyItem(item)
          ? 'manual-only'
          : item?.rollbackStatus === 'settings-only' || isInstallerNonRollbackItem(item)
            ? 'settings-only'
            : 'not-available';
      return {
        rollbackStatus: /** @type {DoctorFixRollbackStatus} */ (status),
        rollbackDetail: redactPacketText(unrestHit.reason || 'Rollback skipped', homeDir, 240) || null,
      };
    }
    if (backupId) {
      const restoredHit = restored.find((r) => rollbackEntryMatchesPacket(r, backupId, pktPaths, homeDir));
      if (restoredHit) {
        return {
          rollbackStatus: /** @type {DoctorFixRollbackStatus} */ ('rolled-back'),
          rollbackDetail: redactPacketText(
            `Restored backup ${backupId}${rollback.mode ? ` (${rollback.mode})` : ''}`,
            homeDir,
            200
          ),
        };
      }
    }
  }
  if (!backupId) {
    return { rollbackStatus: /** @type {DoctorFixRollbackStatus} */ ('not-available'), rollbackDetail: null };
  }
  if (item?.rollbackStatus === 'manual-only' || isManualRollbackOnlyItem(item)) {
    return {
      rollbackStatus: /** @type {DoctorFixRollbackStatus} */ ('manual-only'),
      rollbackDetail: item?.rollbackDetail || 'Receipt-only backup; manual recovery required',
    };
  }
  if (item?.rollbackStatus === 'settings-only' || isInstallerNonRollbackItem(item)) {
    return {
      rollbackStatus: /** @type {DoctorFixRollbackStatus} */ ('settings-only'),
      rollbackDetail: item?.rollbackDetail || 'Settings-only backup; binary installation cannot be auto-rolled back',
    };
  }
  return { rollbackStatus: /** @type {DoctorFixRollbackStatus} */ ('not-attempted'), rollbackDetail: null };
}

function collectRawPaths(plan, result, item) {
  const raw = [];
  if (typeof result?.targetPath === 'string') raw.push(result.targetPath);
  if (Array.isArray(result?.targetPaths)) raw.push(...result.targetPaths);
  if (typeof plan?.targetPath === 'string') raw.push(plan.targetPath);
  if (Array.isArray(plan?.targetPaths)) raw.push(...plan.targetPaths);
  if (typeof plan?.filePath === 'string') raw.push(plan.filePath);
  if (typeof item?.targetPath === 'string') raw.push(item.targetPath);
  if (Array.isArray(item?.targetPaths)) raw.push(...item.targetPaths);
  if (typeof plan?.item?.path === 'string') raw.push(plan.item.path);
  return raw;
}

function extractCombinedRulesForApply(plan) {
  const combined = Array.isArray(plan?.combinedRules) ? plan.combinedRules.filter((cr) => cr && typeof cr === 'object') : [];
  if (combined.length <= 1) return [null];
  const seen = new Set();
  const out = [];
  for (const cr of combined) {
    const rid = String(cr.ruleId || cr.kind || '').trim();
    if (!rid || seen.has(rid)) continue;
    seen.add(rid);
    out.push(cr);
  }
  return out.length > 0 ? out : [null];
}

function extractCombinedRulesForVerification(item, v, isStillDetectedOnly) {
  const combined = Array.isArray(item?.plan?.combinedRules)
    ? item.plan.combinedRules.filter((cr) => cr && typeof cr === 'object')
    : [];
  if (combined.length <= 1) return [null];
  if (isStillDetectedOnly && Array.isArray(v?.issues)) {
    const issueStrings = v.issues.map((iss) => String(iss || ''));
    const matched = combined.filter(
      (cr) =>
        typeof cr.key === 'string' &&
        cr.key.length > 0 &&
        issueStrings.some((iss) => iss.includes(`Targeted Doctor finding (${cr.key}) did not clear`))
    );
    if (matched.length > 0) {
      const seen = new Set();
      return matched.filter((cr) => {
        const rid = String(cr.ruleId || cr.kind || cr.key);
        if (seen.has(rid)) return false;
        seen.add(rid);
        return true;
      });
    }
  }
  const seen = new Set();
  const all = combined.filter((cr) => {
    const rid = String(cr.ruleId || cr.kind || '').trim();
    if (!rid || seen.has(rid)) return false;
    seen.add(rid);
    return true;
  });
  return all.length > 0 ? all : [null];
}

function attachPacketMeta(packet, rawKey, allRawPaths = []) {
  if (typeof rawKey === 'string' && rawKey.trim()) {
    Object.defineProperty(packet, '__findingKey', {
      value: rawKey,
      enumerable: false,
      configurable: true,
    });
  }
  if (Array.isArray(allRawPaths) && allRawPaths.length > 0) {
    Object.defineProperty(packet, '__allTargetPaths', {
      value: [...allRawPaths],
      enumerable: false,
      configurable: true,
    });
  }
  return packet;
}

function buildApplyFailurePacket(entry, meta, rollback, combinedRule = null) {
  const { homeDir, hmVersion, osMeta } = meta;
  const plan = entry?.plan && typeof entry.plan === 'object' ? entry.plan : entry || {};
  const result = entry?.result && typeof entry.result === 'object' ? entry.result : entry || {};
  const rawPaths = collectRawPaths(plan, result, entry);
  const profilePrefixes = extractProfilePrefixes(rawPaths);
  const kind = redactPacketText(combinedRule?.kind || result.kind || plan.kind || 'doctor', homeDir, 64, profilePrefixes) || 'doctor';
  const ruleId =
    redactPacketText(combinedRule?.ruleId || (combinedRule?.kind ? resolveDoctorFixRuleId(combinedRule, null) : resolveDoctorFixRuleId(plan, result)), homeDir, 96, profilePrefixes) ||
    kind;
  const fixAction =
    redactPacketText(combinedRule?.fixAction || (combinedRule?.kind ? resolveDoctorFixAction(combinedRule, null) : resolveDoctorFixAction(plan, result)), homeDir, 96, profilePrefixes) ||
    'apply-fix';
  const fixTier = typeof (result.fixTier || plan.fixTier) === 'string' ? String(result.fixTier || plan.fixTier) : null;
  const title = redactPacketText(result.title || plan.title || plan.summary || kind, homeDir, 160, profilePrefixes) || kind;
  const targetPaths = dedupeStrings(
    rawPaths.map((p) => redactPacketPath(p, homeDir, profilePrefixes)).filter(Boolean),
    12
  );
  const targetPath = targetPaths[0] || null;
  const applyError =
    redactPacketText(result.error || plan.error || 'Doctor fix failed to apply', homeDir, 320, profilePrefixes) ||
    'Doctor fix failed to apply';

  const outputLines = [];
  if (result.stderr) outputLines.push(...redactPacketMultiline(result.stderr, homeDir, profilePrefixes));
  if (result.output) outputLines.push(...redactPacketMultiline(result.output, homeDir, profilePrefixes));
  if (Array.isArray(result.warnings)) {
    for (const w of result.warnings) outputLines.push(...redactPacketMultiline(w, homeDir, profilePrefixes));
  }
  if (outputLines.length === 0) outputLines.push(applyError);

  const backupId = typeof result.backupId === 'string' && result.backupId.trim() ? result.backupId.trim() : null;
  const restoreCommand = backupId ? redactPacketText(buildBackupRestoreCommand(backupId), homeDir, 240, profilePrefixes) : null;
  const findingKey = combinedRule?.key || result.key || plan.key || plan.item?.key || null;
  const { rollbackStatus, rollbackDetail } = resolveRollbackState(
    { ...plan, ...result, kind, key: findingKey },
    backupId,
    rollback,
    homeDir
  );

  return attachPacketMeta(
    {
      ruleId,
      kind,
      fixTier,
      fixAction,
      title,
      targetPath,
      targetPaths,
      harness: redactPacketText(result.harness || plan.harness || plan.item?.harness?.id || '', homeDir, 48, profilePrefixes) || null,
      serverId: redactPacketText(result.serverId || plan.serverId || plan.item?.mcp?.name || plan.item?.lsp?.id || '', homeDir, 80, profilePrefixes) || null,
      failureStage: /** @type {DoctorFixFailureStage} */ ('apply'),
      verificationStatus: /** @type {DoctorFixFailureStatus} */ ('apply-failed'),
      stillDetected: false,
      applyError,
      verificationDetail: null,
      verifierOutput: dedupeStrings(outputLines, MAX_VERIFIER_LINES),
      issues: [applyError],
      backupId,
      restoreCommand,
      rollbackStatus,
      rollbackDetail,
      hmVersion,
      os: { ...osMeta },
    },
    findingKey,
    rawPaths
  );
}

function buildVerificationFailurePacket(item, meta, rollback, combinedRule = null) {
  const { homeDir, hmVersion, osMeta } = meta;
  const v = item?.verification || {};
  const plan = item?.plan || {};
  const result = item?.result || {};
  const rawPaths = collectRawPaths(plan, result, item);
  const profilePrefixes = extractProfilePrefixes(rawPaths);
  const kind = redactPacketText(combinedRule?.kind || item?.kind || result.kind || plan.kind || 'doctor', homeDir, 64, profilePrefixes) || 'doctor';
  const ruleId =
    redactPacketText(combinedRule?.ruleId || (combinedRule?.kind ? resolveDoctorFixRuleId(combinedRule, null) : item?.ruleId || resolveDoctorFixRuleId(plan, result)), homeDir, 96, profilePrefixes) ||
    kind;
  const fixAction =
    redactPacketText(combinedRule?.fixAction || (combinedRule?.kind ? resolveDoctorFixAction(combinedRule, null) : item?.fixAction || resolveDoctorFixAction(plan, result)), homeDir, 96, profilePrefixes) ||
    'apply-fix';
  const fixTier = typeof (item?.fixTier || result.fixTier || plan.fixTier) === 'string'
    ? String(item?.fixTier || result.fixTier || plan.fixTier)
    : null;
  const title = redactPacketText(item?.title || plan.title || plan.summary || kind, homeDir, 160, profilePrefixes) || kind;
  const targetPaths = dedupeStrings(
    rawPaths.map((p) => redactPacketPath(p, homeDir, profilePrefixes)).filter(Boolean),
    12
  );
  const targetPath = targetPaths[0] || null;

  const liveLines = [];
  let hasLiveFailure = false;
  for (const lsp of Array.isArray(v.liveChecks?.lsp) ? v.liveChecks.lsp : []) {
    if (!lsp || lsp.status === 'ok' || lsp.status === 'skipped' || lsp.status === 'aborted') continue;
    hasLiveFailure = true;
    const msg = redactPacketText(lsp.error || `LSP ${lsp.serverId || 'server'} ${lsp.status || 'error'}`, homeDir, MAX_LINE_CHARS, profilePrefixes);
    liveLines.push(`LSP ${redactPacketText(lsp.serverId || 'server', homeDir, 64, profilePrefixes)} [${redactPacketText(lsp.status || 'error', homeDir, 24, profilePrefixes)}]: ${msg}`);
  }
  for (const mcp of Array.isArray(v.liveChecks?.mcp) ? v.liveChecks.mcp : []) {
    if (!mcp || mcp.status === 'ok' || mcp.status === 'reachable' || mcp.status === 'skipped' || mcp.status === 'aborted' || mcp.status === 'offline') continue;
    hasLiveFailure = true;
    const srv = redactPacketText(mcp.serverId || mcp.name || 'server', homeDir, 64, profilePrefixes);
    const h = mcp.harnessId ? ` (${redactPacketText(mcp.harnessId, homeDir, 32, profilePrefixes)})` : '';
    const msg = redactPacketText(mcp.error || `MCP ${srv} ${mcp.status || 'error'}`, homeDir, MAX_LINE_CHARS, profilePrefixes);
    liveLines.push(`MCP ${srv}${h} [${redactPacketText(mcp.status || 'error', homeDir, 24, profilePrefixes)}]: ${msg}`);
  }
  for (const hc of Array.isArray(v.liveChecks?.harnesses) ? v.liveChecks.harnesses : []) {
    if (!hc || hc.status === 'ok' || hc.status === 'skipped' || hc.status === 'aborted') continue;
    hasLiveFailure = true;
    const hName = redactPacketText(hc.harness || 'harness', homeDir, 32, profilePrefixes);
    const msg = redactPacketText(hc.error || `${hName} rejected config`, homeDir, MAX_LINE_CHARS, profilePrefixes);
    liveLines.push(`Harness ${hName} [${redactPacketText(hc.status || 'error', homeDir, 24, profilePrefixes)}]: ${msg}`);
  }

  const issueLines = [];
  for (const iss of Array.isArray(v.issues) ? v.issues : []) {
    issueLines.push(...redactPacketMultiline(iss, homeDir, profilePrefixes));
  }
  const newErrLines = [];
  for (const ne of Array.isArray(v.newErrors) ? v.newErrors : []) {
    if (!ne) continue;
    newErrLines.push(
      redactPacketText(`New Doctor error [${ne.kind || 'doctor'}]: ${ne.title || 'error'}`, homeDir, MAX_LINE_CHARS, profilePrefixes)
    );
  }

  const stillDetected = v.targetCleared === false;
  const syntaxFailed = v.syntaxOk === false;
  const hasNewErrors = newErrLines.length > 0;
  const isRerunPending = item?.result?.needsRerun === true && v.ok === true && !v.checked;
  const isStillDetectedOnly = !isRerunPending && stillDetected && !syntaxFailed && !hasLiveFailure && !hasNewErrors;
  /** @type {DoctorFixFailureStage} */
  const failureStage = isRerunPending ? 'unverified' : isStillDetectedOnly ? 'still-detected' : 'verification';
  /** @type {DoctorFixFailureStatus} */
  const verificationStatus = isRerunPending
    ? 'unverified-rerun-required'
    : isStillDetectedOnly
      ? 'still-detected'
      : 'verification-failed';

  const verificationDetail =
    redactPacketText(
      v.verificationDetail ||
        (isRerunPending
          ? 'Follow-up re-run required to complete verification'
          : isStillDetectedOnly
            ? 'Original Doctor finding remained detected after re-scan'
            : 'Post-fix verification failed'),
      homeDir,
      320,
      profilePrefixes
    ) || 'Post-fix verification failed';

  const verifierOutput = dedupeStrings([...liveLines, ...newErrLines, ...issueLines], MAX_VERIFIER_LINES);
  if (verifierOutput.length === 0) verifierOutput.push(verificationDetail);

  const backupId = typeof (item?.backupId || result.backupId) === 'string' && String(item?.backupId || result.backupId).trim()
    ? String(item?.backupId || result.backupId).trim()
    : null;
  const rawRestore = v.restoreCommand || (backupId ? buildBackupRestoreCommand(backupId) : null);
  const restoreCommand = rawRestore ? redactPacketText(rawRestore, homeDir, 240, profilePrefixes) : null;
  const findingKey = combinedRule?.key || item?.key || result.key || plan.key || plan.item?.key || null;
  const { rollbackStatus, rollbackDetail } = resolveRollbackState(
    { ...item, key: findingKey },
    backupId,
    rollback,
    homeDir
  );

  return attachPacketMeta(
    {
      ruleId,
      kind,
      fixTier,
      fixAction,
      title,
      targetPath,
      targetPaths,
      harness: redactPacketText(item?.harness || result.harness || plan.harness || '', homeDir, 48, profilePrefixes) || null,
      serverId: redactPacketText(item?.serverId || result.serverId || plan.serverId || '', homeDir, 80, profilePrefixes) || null,
      failureStage,
      verificationStatus,
      stillDetected,
      applyError: null,
      verificationDetail,
      verifierOutput,
      issues: dedupeStrings([...issueLines, ...newErrLines], MAX_VERIFIER_LINES),
      backupId,
      restoreCommand,
      rollbackStatus,
      rollbackDetail,
      hmVersion,
      os: { ...osMeta },
    },
    findingKey,
    rawPaths
  );
}

/**
 * Collect structured, secret-redacted failure packets for every Doctor fix in a batch that:
 * 1) failed to plan/apply (`failed`),
 * 2) failed post-fix static/live verification (`verification-failed`),
 * 3) left the original Doctor finding unresolved after the final Doctor re-scan (`still-detected`), or
 * 4) triggered unattributed batch-level post-scan Doctor errors.
 *
 * @param {{
 *   failed?: Array<Record<string, any>>,
 *   verificationBatch?: Record<string, any> | null,
 *   rollback?: Record<string, any> | null,
 * }} input
 * @param {{
 *   homeDir?: string,
 *   appVersion?: string,
 *   platform?: string,
 *   arch?: string,
 *   nodeVersion?: string,
 *   isWsl?: boolean,
 *   wslDistro?: string | null,
 *   wslInfo?: Record<string, any> | null,
 *   env?: Record<string, string | undefined>,
 * }} [opts]
 * @returns {DoctorFixFailurePacket[]}
 */
export function collectDoctorFixFailurePackets(input = {}, opts = {}) {
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir ? opts.homeDir : os.homedir();
  const hmVersion =
    redactPacketText(opts.appVersion || getAppVersion() || 'unknown', homeDir, 40).replace(/^v/i, '') || 'unknown';
  const osMeta = buildOsMetadata(opts);
  const meta = { homeDir, hmVersion, osMeta };
  const rollback = input.rollback || null;
  /** @type {DoctorFixFailurePacket[]} */
  const packets = [];

  for (const entry of Array.isArray(input.failed) ? input.failed : []) {
    if (!entry || typeof entry !== 'object') continue;
    const status = entry?.result?.status ?? entry?.status;
    if (status === 'cancelled' || status === 'skipped' || status === 'noop') continue;
    if (entry?.result?.ok === true && status === 'applied') continue;
    const plan = entry?.plan && typeof entry.plan === 'object' ? entry.plan : entry;
    for (const cr of extractCombinedRulesForApply(plan)) {
      packets.push(buildApplyFailurePacket(entry, meta, rollback, cr));
    }
  }

  const batch = input.verificationBatch && typeof input.verificationBatch === 'object' ? input.verificationBatch : null;
  for (const item of Array.isArray(batch?.items) ? batch.items : []) {
    const v = item?.verification;
    if (!v || typeof v !== 'object') continue;
    const isRerunPending = item?.result?.needsRerun === true && v.ok === true && !v.checked;
    const isFail =
      v.verificationStatus === POST_FIX_VERIFICATION_STATUS.VERIFICATION_FAILED ||
      v.ok === false ||
      v.targetCleared === false ||
      isRerunPending;
    if (!isFail) continue;
    const hasLiveErr =
      (Array.isArray(v.liveChecks?.lsp) && v.liveChecks.lsp.some((c) => c && c.status !== 'ok' && c.status !== 'skipped' && c.status !== 'aborted')) ||
      (Array.isArray(v.liveChecks?.mcp) && v.liveChecks.mcp.some((c) => c && !['ok', 'reachable', 'skipped', 'aborted', 'offline'].includes(c.status))) ||
      (Array.isArray(v.liveChecks?.harnesses) && v.liveChecks.harnesses.some((c) => c && c.status !== 'ok' && c.status !== 'skipped' && c.status !== 'aborted'));
    const isStillOnly = v.targetCleared === false && v.syntaxOk !== false && !hasLiveErr && (!Array.isArray(v.newErrors) || v.newErrors.length === 0);
    for (const cr of extractCombinedRulesForVerification(item, v, isStillOnly)) {
      packets.push(buildVerificationFailurePacket(item, meta, rollback, cr));
    }
  }

  for (const ne of Array.isArray(batch?.summary?.unattributedNewErrors) ? batch.summary.unattributedNewErrors : []) {
    if (!ne || typeof ne !== 'object') continue;
    const kind = redactPacketText(ne.kind || 'doctor', homeDir, 64) || 'doctor';
    const title = redactPacketText(ne.title || 'Post-fix Doctor error', homeDir, 160) || 'Post-fix Doctor error';
    const detail = redactPacketText(`Post-fix Doctor re-scan reported new error [${kind}]: ${title}`, homeDir, 320);
    packets.push({
      ruleId: kind,
      kind,
      fixTier: null,
      fixAction: 'batch-verify',
      title,
      targetPath: null,
      targetPaths: [],
      harness: null,
      serverId: null,
      failureStage: 'verification',
      verificationStatus: 'verification-failed',
      stillDetected: false,
      applyError: null,
      verificationDetail: detail,
      verifierOutput: [detail],
      issues: [detail],
      backupId: null,
      restoreCommand: null,
      rollbackStatus: 'not-available',
      rollbackDetail: null,
      hmVersion,
      os: { ...osMeta },
    });
  }

  return packets;
}

/**
 * Update `rollbackStatus` and `rollbackDetail` on previously collected failure packets after a
 * selective or full-batch rollback executes.
 *
 * @param {DoctorFixFailurePacket[]} packets
 * @param {Record<string, any> | null | undefined} rollback
 * @param {{ homeDir?: string }} [opts]
 * @returns {DoctorFixFailurePacket[]}
 */
export function applyRollbackToFailurePackets(packets, rollback, opts = {}) {
  if (!Array.isArray(packets) || !rollback || typeof rollback !== 'object') return Array.isArray(packets) ? packets : [];
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir ? opts.homeDir : os.homedir();
  return packets.map((pkt) => {
    const next = resolveRollbackState(pkt, pkt.backupId, rollback, homeDir);
    const updated = {
      ...pkt,
      rollbackStatus: next.rollbackStatus,
      rollbackDetail: next.rollbackDetail,
    };
    return attachPacketMeta(updated, /** @type {any} */ (pkt)?.__findingKey, /** @type {any} */ (pkt)?.__allTargetPaths);
  });
}

function chooseSafeFence(text) {
  const matches = String(text || '').match(/`{3,}/g);
  if (!matches) return '```';
  let maxLen = 3;
  for (const m of matches) {
    if (m.length >= maxLen) maxLen = m.length + 1;
  }
  return '`'.repeat(maxLen);
}

function escapeCode(text) {
  return String(text ?? '').replace(/`/g, "'");
}

/**
 * Build title, autoDescription, finalDescription, and bodyLines for `contextKind: 'doctor'`
 * when pre-filled with Doctor fix-all failure packets (#1028).
 *
 * @param {Record<string, any>} opts
 * @param {{ envLines: string[], homeDir?: string, cleanUserDescription: string }} ctx
 */
export function buildDoctorFixFailureBugSection(opts, { envLines, homeDir, cleanUserDescription }) {
  const rawPackets = Array.isArray(opts.doctorFixFailures) ? opts.doctorFixFailures : [];
  const packets = rawPackets.filter((p) => p && typeof p === 'object');
  const count = packets.length;

  const applyCount = packets.filter((p) => p.verificationStatus === 'apply-failed').length;
  const verCount = packets.filter((p) => p.verificationStatus === 'verification-failed').length;
  const stillCount = packets.filter((p) => p.verificationStatus === 'still-detected').length;
  const rerunCount = packets.filter((p) => p.verificationStatus === 'unverified-rerun-required').length;

  const uniqueRules = dedupeStrings(
    packets.map((p) => redactPacketText(p.ruleId || p.kind || 'doctor', homeDir, 64) || 'doctor'),
    Number.POSITIVE_INFINITY
  );

  let title;
  let autoDescription;
  if (count === 1) {
    const p = packets[0];
    const rule = uniqueRules[0] || 'doctor';
    const st = redactPacketText(p.verificationStatus || 'verification-failed', homeDir, 32);
    const reason = redactPacketText(p.applyError || p.verificationDetail || p.title || '', homeDir, 180);
    title = redactPacketText(`Bug (Doctor Fix): ${rule} (${st})`, homeDir, MAX_TITLE_CHARS);
    autoDescription =
      `Doctor fix \`${escapeCode(rule)}\` (\`${escapeCode(redactPacketText(p.fixAction || 'apply-fix', homeDir, 64))}\`) ` +
      `ended with \`${escapeCode(st)}\`${reason ? `: \`${escapeCode(reason)}\`` : ''}.`;
  } else if (uniqueRules.length === 1) {
    const rule = uniqueRules[0];
    const parts = [];
    if (applyCount > 0) parts.push(`${applyCount} apply-failed`);
    if (verCount > 0) parts.push(`${verCount} verification-failed`);
    if (stillCount > 0) parts.push(`${stillCount} still-detected`);
    title = redactPacketText(`Bug (Doctor Fix): ${rule} (${count} targets failed)`, homeDir, MAX_TITLE_CHARS);
    autoDescription = `Doctor fix \`${escapeCode(rule)}\` failed on ${count} target(s) (${parts.join(', ') || 'failed'}).`;
  } else {
    const rulePreview = uniqueRules.slice(0, 3).join(', ');
    const more = uniqueRules.length > 3 ? `, +${uniqueRules.length - 3} more` : '';
    title = redactPacketText(
      `Bug (Doctor Fix): ${count} fix(es) failed (${rulePreview}${more})`,
      homeDir,
      MAX_TITLE_CHARS
    );
    const parts = [];
    if (applyCount > 0) parts.push(`${applyCount} apply-failed`);
    if (verCount > 0) parts.push(`${verCount} verification-failed`);
    if (stillCount > 0) parts.push(`${stillCount} still-detected`);
    autoDescription = `Doctor fix-all batch reported ${count} failed fix(es) (${parts.join(', ') || 'failed'}).`;
  }

  const finalDescription = cleanUserDescription || autoDescription;
  const batchSummary = opts.doctorFixBatchSummary && typeof opts.doctorFixBatchSummary === 'object'
    ? opts.doctorFixBatchSummary
    : null;

  const bodyLines = [
    '### Description',
    finalDescription,
    '',
    '### Doctor Fix Batch Summary',
    `- **Failed Fixes Captured:** ${count} (${applyCount} apply-failed, ${verCount} verification-failed, ${stillCount} still-detected${rerunCount > 0 ? `, ${rerunCount} unverified-rerun-required` : ''})`,
  ];
  if (batchSummary) {
    if (Number.isFinite(batchSummary.applied)) bodyLines.push(`- **Applied in Batch:** ${batchSummary.applied}`);
    if (Number.isFinite(batchSummary.verifiedLive)) {
      bodyLines.push(
        `- **Verification:** ${batchSummary.verifiedLive} verified-live, ${batchSummary.verifiedStatic || 0} verified-static, ${batchSummary.verificationFailed || 0} verification-failed`
      );
    }
  }

  bodyLines.push('', count === 1 ? '### Failed Fix Diagnostics' : `### Failed Fix Diagnostics (${count})`);
  for (let i = 0; i < packets.length; i++) {
    const p = packets[i];
    const rule = redactPacketText(p.ruleId || p.kind || 'doctor', homeDir, 80);
    const action = redactPacketText(p.fixAction || 'apply-fix', homeDir, 80);
    const tier = p.fixTier ? redactPacketText(p.fixTier, homeDir, 32) : 'unknown';
    const status = redactPacketText(p.verificationStatus || 'verification-failed', homeDir, 32);
    const targetPath = p.targetPath ? redactPacketPath(p.targetPath, homeDir) : null;
    const rbStatus = redactPacketText(p.rollbackStatus || 'not-attempted', homeDir, 32);
    const rbDetail = p.rollbackDetail ? redactPacketText(p.rollbackDetail, homeDir, 200) : null;
    const errText = p.applyError
      ? redactPacketText(p.applyError, homeDir, 320)
      : p.verificationDetail
        ? redactPacketText(p.verificationDetail, homeDir, 320)
        : null;
    if (count > 1) {
      bodyLines.push('', `#### ${i + 1}. \`${escapeCode(rule)}\` (${status})`);
    }
    bodyLines.push(`- **Rule ID:** \`${escapeCode(rule)}\``);
    bodyLines.push(`- **Fix Tier:** \`${escapeCode(tier)}\``);
    bodyLines.push(`- **Fix Action:** \`${escapeCode(action)}\``);
    bodyLines.push(`- **Status:** \`${escapeCode(status)}\``);
    if (targetPath) bodyLines.push(`- **Target Path:** \`${escapeCode(targetPath)}\``);
    if (p.harness) bodyLines.push(`- **Harness:** \`${escapeCode(redactPacketText(p.harness, homeDir, 48))}\``);
    if (p.serverId) bodyLines.push(`- **Server:** \`${escapeCode(redactPacketText(p.serverId, homeDir, 80))}\``);
    bodyLines.push(`- **Rollback Status:** \`${escapeCode(rbStatus)}\`${rbDetail ? ` (${rbDetail})` : ''}`);
    if (errText) {
      bodyLines.push(`- **${p.applyError ? 'Apply Error' : 'Verification Detail'}:** ${errText}`);
    }
    const verOut = Array.isArray(p.verifierOutput)
      ? dedupeStrings(p.verifierOutput.map((l) => redactPacketText(l, homeDir, MAX_LINE_CHARS)), 16)
      : [];
    if (verOut.length > 0) {
      const joined = verOut.join('\n');
      const fence = chooseSafeFence(joined);
      bodyLines.push('', '**Redacted Verifier Output:**', `${fence}text`, joined, fence);
    }
  }

  bodyLines.push('', ...envLines);
  return { title, autoDescription, finalDescription, bodyLines };
}

/**
 * Group failure packets by canonical `ruleId` (preserving first-seen order) so per-rule bug drafts
 * and TUI per-rule step-through emit one report per rule containing all affected targets.
 *
 * @param {DoctorFixFailurePacket[] | null | undefined} packets
 * @returns {Array<{ ruleId: string, packets: DoctorFixFailurePacket[] }>}
 */
export function groupDoctorFixFailuresByRule(packets) {
  if (!Array.isArray(packets) || packets.length === 0) return [];
  /** @type {Map<string, DoctorFixFailurePacket[]>} */
  const byRule = new Map();
  for (const pkt of packets) {
    if (!pkt || typeof pkt !== 'object') continue;
    const ruleId = String(pkt.ruleId || pkt.kind || 'doctor');
    const bucket = byRule.get(ruleId);
    if (bucket) bucket.push(pkt);
    else byRule.set(ruleId, [pkt]);
  }
  return [...byRule.entries()].map(([ruleId, list]) => ({ ruleId, packets: list }));
}

/**
 * Format a compact single-line mode/navigation hint for the TUI Bug Report Preview modal
 * when opened with Doctor fix failure packets spanning multiple rules.
 *
 * @param {Record<string, any> | null | undefined} bm
 * @param {boolean} isAscii
 * @returns {string}
 */
export function formatDoctorFixModalHint(bm, isAscii) {
  const all = Array.isArray(bm?.doctorFixAllFailures) ? bm.doctorFixAllFailures : [];
  const groups = groupDoctorFixFailuresByRule(all);
  if (groups.length <= 1) return '';
  const sep = isAscii ? '|' : '·';
  const lr = isAscii ? '</>' : '←/→';
  const mode = bm?.doctorFixReportMode === 'per-rule' ? 'per-rule' : 'consolidated';
  const filed = Array.isArray(bm?.doctorFixFiledIndices) ? bm.doctorFixFiledIndices.length : 0;
  const filedTag = filed > 0 ? ` (${filed}/${groups.length} filed)` : '';
  if (mode === 'per-rule') {
    const idx = Math.max(0, Math.min(groups.length - 1, Math.floor(Number(bm?.doctorFixFailureIndex) || 0)));
    const grp = groups[idx];
    const targetTag = grp.packets.length > 1 ? ` (${grp.packets.length} targets)` : '';
    return `Rule ${idx + 1}/${groups.length}: ${grp.ruleId}${targetTag}${filedTag} ${sep} [${lr}] step ${sep} [m] consolidated`;
  }
  return `Batch report: ${all.length} failed fix(es) across ${groups.length} rules${filedTag} ${sep} [m] per-rule`;
}

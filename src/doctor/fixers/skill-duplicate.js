// Doctor fixers: duplicate skill directory fixer.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { lstatSafe, realpathSafe, writeFileAtomic } from '../../fs-safe.js';
import { normalizeFsPath } from '../../platform.js';
import { hasDescendantOrSelfLinuxMount, isPathOrSubtreeWindowsMountInWsl } from '../../checked-removal.js';
import { collectSkillBackupFiles } from '../../skill-drift.js';
import {
  evaluateSkillDuplicateCopies,
  fingerprintSkillTree,
  getAllowedSkillRootSpecs,
  validateSkillDirInsideAllowedRoots,
} from '../skill-tree.js';
import { resolveValidatedBackupStoreDir } from './path-hygiene.js';
import {
  BACKUP_MOD_URL,
  BENIGN_MANIFEST_ONLY_REASONS,
  FIX_TIERS,
  formatBytes,
  invokeBackupStrict,
  loadLazyMod,
  mergeExtraAllowedRoots,
  readFileSingleFd,
  verifyNoSymlinkedAncestors,
} from './shared.js';

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 2: skill-duplicate (symlink/junction conversion or safe removal)
// ═════════════════════════════════════════════════════════════════════════════

export function planSkillDuplicateFix(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const mode = opts.skillMode === 'remove' || opts.mode === 'remove' ? 'remove' : 'symlink';
  const sk = item?.skill || {};
  const rawPaths = Array.isArray(sk.paths) ? sk.paths : item?.path ? [item.path] : [];
  const base = {
    kind: 'skill-duplicate',
    key: item?.key || `skill-dup:${sk.name || 'skill'}`,
    title: item?.title || `Deduplicate skill ${sk.name || ''}`.trim(),
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    mode,
    targetPath: rawPaths[0] || null,
    item,
  };

  if (item?.readOnlyPluginCache === true && rawPaths.length < 2) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: 'Read-only Claude plugin cache copies cannot be symlinked or removed; disable the duplicate Claude plugin if you manage skills universally in ~/.agents/skills/ (non-Claude harnesses do not read ~/.claude/plugins/cache/), or remove the local copy only if Claude is the sole consumer',
    };
  }
  if (rawPaths.length < 2) {
    return { ...base, ok: true, status: 'noop', reason: 'Fewer than 2 skill locations found' };
  }

  const evalRes = evaluateSkillDuplicateCopies(sk, {
    fallbackPath: item?.path || null,
    platform,
    homeDir: opts.homeDir,
    localAppDataDir: opts.localAppDataDir,
    allowedSkillRoots: opts.allowedSkillRoots,
    canonicalDir: opts.canonicalDir,
    requireTrustedRoots: true,
    readFile: readFileSingleFd,
    verifyAncestors: verifyNoSymlinkedAncestors,
  });

  if (evalRes.verdict === 'noop' || evalRes.verdict === 'unverified-synthetic') {
    return {
      ...base,
      ok: true,
      status: 'noop',
      reason: evalRes.reason || 'Skill locations already share a single physical directory (symlinked)',
    };
  }
  if (evalRes.verdict === 'failed') {
    return { ...base, ok: false, status: 'failed', error: evalRes.reason || 'Canonical skill directory validation failed' };
  }
  if (evalRes.verdict !== 'identical' || !evalRes.canonical || !evalRes.canonFp || evalRes.duplicateDirs.length === 0) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      ...(evalRes.skippedReasons.length > 0 ? { skippedReasons: evalRes.skippedReasons } : {}),
      reason: evalRes.reason || 'No identical removable physical duplicate skill directories found',
    };
  }

  const { canonical, canonFp, duplicateDirs, skippedReasons, totalBytes } = evalRes;
  const linkKind = isWin ? 'junction' : 'symlink';
  const summary =
    mode === 'symlink'
      ? `Convert ${duplicateDirs.length} identical duplicate copy(ies) of "${sk.name || path.basename(canonical.dir)}" to ${linkKind} -> ${canonical.dir}`
      : `Remove ${duplicateDirs.length} identical duplicate copy(ies) of "${sk.name || path.basename(canonical.dir)}" (${formatBytes(totalBytes)})`;

  return {
    ...base,
    ok: true,
    status: 'planned',
    skillName: sk.name || path.basename(canonical.dir),
    canonicalDir: canonical.dir,
    canonicalTreeHash: canonFp.treeHash,
    canonicalRawTreeHash: canonFp.rawTreeHash,
    duplicateDirs,
    estimatedBytes: totalBytes,
    summary,
    ...(skippedReasons.length > 0 ? { warnings: skippedReasons, skippedReasons } : {}),
    previewLines: [
      `Skill:     ${sk.name || path.basename(canonical.dir)}`,
      `Canonical: ${canonical.dir} (${canonFp.files} file(s) verified identical)`,
      ...duplicateDirs.map((d) =>
        mode === 'symlink' ? `Replace:   ${d} -> ${linkKind} to canonical` : `Remove:    ${d}`
      ),
      `Reclaim:   ~${formatBytes(totalBytes)} (verified pre-mutation backup required)`,
    ],
  };
}

/**
 * Write the 0600 manifest that records skill companion files the backup could not hold.
 *
 * @param {any} plan
 * @param {string} actionName
 * @param {string|null} backupId
 * @param {number} backedUpFileCount
 * @param {any[]} manifestOnlyFiles
 * @param {any} opts
 * @param {string} platform
 * @returns {Promise<{ ok: boolean, manifestPath?: string, error?: string }>}
 */
async function writeSkillDedupeManifest(plan, actionName, backupId, backedUpFileCount, manifestOnlyFiles, opts, platform) {
  const storeRes = await resolveValidatedBackupStoreDir(opts);
  if (!storeRes.ok) return { ok: false, error: `Aborted: ${storeRes.error}` };
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const tok = crypto.randomBytes(4).toString('hex');
  const manifestPath = path.join(storeRes.backupDir, `skill-dedupe-manifest-${ts}-${tok}.json`);
  try {
    writeFileAtomic(
      manifestPath,
      JSON.stringify(
        {
          action: actionName,
          timestamp: new Date().toISOString(),
          skillName: plan.skillName,
          canonicalDir: plan.canonicalDir,
          duplicateDirs: plan.duplicateDirs,
          backupId,
          backedUpFileCount,
          manifestOnlyFiles,
        },
        null,
        2
      ) + '\n',
      { mode: 0o600, platform, tmpPrefix: '.hm-skill-bak', expectedHash: null }
    );
  } catch (err) {
    return { ok: false, error: `Failed to write skill dedupe manifest (no files modified): ${err?.message || String(err)}` };
  }
  return { ok: true, manifestPath };
}

function canonicalTreeMatchesPlan(fp, plan) {
  if (!fp.ok) return false;
  if (plan.canonicalTreeHash && fp.treeHash !== plan.canonicalTreeHash) return false;
  if (plan.canonicalRawTreeHash && fp.rawTreeHash !== plan.canonicalRawTreeHash) return false;
  return true;
}

function checkSkillDirMountBlocked(dupDir, opts) {
  const mountOpts = { isWsl: opts.isWsl, mountsText: opts.mountsText };
  return isPathOrSubtreeWindowsMountInWsl(dupDir, mountOpts) || hasDescendantOrSelfLinuxMount(dupDir, mountOpts);
}

function samePhysicalDir(dirA, dirB, lstatFn = fs.lstatSync) {
  try {
    const a = lstatFn(dirA, { bigint: true });
    const b = lstatFn(dirB, { bigint: true });
    return a.isDirectory() && b.isDirectory() && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
  } catch {
    // Unreadable or vanished directories cannot be confirmed distinct — fail closed.
    return true;
  }
}

/**
 * @feature config-writes
 * @boundary Replaces a duplicate skill directory with a link to the canonical copy, or deletes it, with rollback.
 */
export async function applySkillDuplicateFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const rootSpecs = getAllowedSkillRootSpecs(opts);

  const canonLst = lstatSafe(plan.canonicalDir);
  if (!canonLst || canonLst.isSymbolicLink() || !canonLst.isDirectory()) {
    return { ...plan, ok: false, status: 'failed', error: `Canonical skill directory disappeared or is invalid (${plan.canonicalDir})` };
  }
  const canonReal = realpathSafe(plan.canonicalDir);
  if (!canonReal) {
    return { ...plan, ok: false, status: 'failed', error: 'Unable to resolve canonical skill directory realpath' };
  }
  const canonFp = fingerprintSkillTree(plan.canonicalDir, { platform, readFile: readFileSingleFd });
  if (!canonicalTreeMatchesPlan(canonFp, plan)) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: canonical skill directory changed since preview' };
  }

  for (const dupDir of plan.duplicateDirs) {
    const check = validateSkillDirInsideAllowedRoots(dupDir, rootSpecs, platform, verifyNoSymlinkedAncestors);
    if (!check.ok) {
      return { ...plan, ok: false, status: 'failed', error: check.error };
    }
    if (checkSkillDirMountBlocked(dupDir, opts)) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: duplicate skill directory ${dupDir} resides on or contains a mounted filesystem` };
    }
    if (normalizeFsPath(check.realDir) === normalizeFsPath(canonReal) || samePhysicalDir(dupDir, plan.canonicalDir, opts.lstatSync)) {
      return { ...plan, ok: false, status: 'failed', error: 'Duplicate path resolves to canonical physical directory' };
    }
    const dupFp = fingerprintSkillTree(dupDir, { platform, readFile: readFileSingleFd });
    if (!dupFp.ok || dupFp.treeHash !== canonFp.treeHash) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: duplicate copy ${dupDir} diverged from canonical tree` };
    }
  }

  const { classifyBackupTargetEligibility } = await loadLazyMod('backup', BACKUP_MOD_URL);
  const eligibleFiles = [];
  const ineligibleFiles = [];
  const classify = (file) =>
    classifyBackupTargetEligibility(file, { configDir: opts.configDir, backupDir: opts.backupDir, checkContent: true });
  const collectedFiles = { eligible: eligibleFiles, manifestOnly: ineligibleFiles };
  const collectSkillFiles = (rootDir) =>
    collectSkillBackupFiles(rootDir, classify, BENIGN_MANIFEST_ONLY_REASONS, collectedFiles);

  for (const dupDir of plan.duplicateDirs) {
    const collected = collectSkillFiles(dupDir);
    if (!collected.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${collected.error}` };
    }
  }

  const actionName = plan.mode === 'remove' ? 'doctor-fix-skill-remove' : 'doctor-fix-skill-symlink';
  const skillExtraRoots = mergeExtraAllowedRoots(
    opts.extraAllowedRoots,
    ...(Array.isArray(opts.allowedSkillRoots) ? opts.allowedSkillRoots : [])
  );
  let backupId = null;
  if (eligibleFiles.length > 0) {
    const backup = await invokeBackupStrict(actionName, eligibleFiles, {
      ...opts,
      ...(skillExtraRoots.length > 0 ? { extraAllowedRoots: skillExtraRoots } : {}),
      note: `Before ${plan.mode === 'remove' ? 'removing' : 'symlinking'} duplicate skill ${plan.skillName}`,
    });
    if (!backup.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${backup.error}` };
    }
    backupId = backup.backupId;
  }

  const warnings = [];
  let manifestPath = null;
  if (ineligibleFiles.length > 0) {
    const manifest = await writeSkillDedupeManifest(plan, actionName, backupId, eligibleFiles.length, ineligibleFiles, opts, platform);
    if (!manifest.ok) return { ...plan, ok: false, status: 'failed', backupId, error: manifest.error };
    manifestPath = manifest.manifestPath;
    warnings.push(
      `${ineligibleFiles.length} binary/ineligible skill companion file(s) recorded manifest-only (${path.basename(manifestPath)})`
    );
  }

  let freedBytes = 0;
  for (const dupDir of plan.duplicateDirs) {
    // Recheck canonical skill directory identity & fingerprint AFTER backup before EVERY destructive op!
    const postCanonCheck = validateSkillDirInsideAllowedRoots(plan.canonicalDir, rootSpecs, platform, verifyNoSymlinkedAncestors);
    if (!postCanonCheck.ok || normalizeFsPath(postCanonCheck.realDir) !== normalizeFsPath(canonReal)) {
      return { ...plan, ok: false, status: 'failed', error: 'Aborted after backup: canonical skill directory changed or moved' };
    }
    const postCanonFp = fingerprintSkillTree(plan.canonicalDir, { platform, readFile: readFileSingleFd });
    if (!postCanonFp.ok || postCanonFp.treeHash !== canonFp.treeHash || postCanonFp.rawTreeHash !== canonFp.rawTreeHash) {
      return { ...plan, ok: false, status: 'failed', error: 'Aborted after backup: canonical skill tree was modified while backup ran' };
    }
    const recheck = validateSkillDirInsideAllowedRoots(dupDir, rootSpecs, platform, verifyNoSymlinkedAncestors);
    if (!recheck.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted after backup: ${recheck.error}` };
    }
    const postFp = fingerprintSkillTree(dupDir, { platform, readFile: readFileSingleFd });
    if (!postFp.ok || postFp.treeHash !== canonFp.treeHash) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted after backup: ${dupDir} changed while backup ran` };
    }
    if (checkSkillDirMountBlocked(dupDir, opts)) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted after backup: duplicate skill directory ${dupDir} resides on or contains a mounted filesystem` };
    }
    if (normalizeFsPath(recheck.realDir) === normalizeFsPath(canonReal) || samePhysicalDir(dupDir, plan.canonicalDir, opts.lstatSync)) {
      return { ...plan, ok: false, status: 'failed', error: 'Aborted after backup: duplicate path resolves to canonical physical directory' };
    }

    if (plan.mode === 'remove') {
      try {
        fs.rmSync(dupDir, { recursive: true, force: false });
        freedBytes += postFp.bytes;
      } catch (err) {
        return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
      }
      continue;
    }

    // Safe swap: link creation + realpath verification is the COMMIT POINT.
    const token = crypto.randomBytes(5).toString('hex');
    const stagingDir = path.join(path.dirname(dupDir), `.${path.basename(dupDir)}.hm-swap-${process.pid}-${token}`);
    let renamedToStaging = false;
    let linkCreated = false;
    try {
      fs.renameSync(dupDir, stagingDir);
      renamedToStaging = true;

      fs.symlinkSync(plan.canonicalDir, dupDir, isWin ? 'junction' : 'dir');
      linkCreated = true;

      const linkedReal = realpathSafe(dupDir);
      if (!linkedReal || normalizeFsPath(linkedReal) !== normalizeFsPath(canonReal)) {
        throw new Error('Created link does not resolve to canonical skill directory');
      }
    } catch (err) {
      let rollbackOk = true;
      if (linkCreated) {
        try {
          fs.unlinkSync(dupDir);
        } catch {
          rollbackOk = false;
        }
      }
      if (renamedToStaging && fs.existsSync(stagingDir) && !lstatSafe(dupDir)) {
        try {
          fs.renameSync(stagingDir, dupDir);
        } catch {
          rollbackOk = false;
        }
      }
      return {
        ...plan,
        ok: false,
        status: 'failed',
        error: rollbackOk
          ? `Failed to convert ${dupDir} to link (restored original directory): ${err?.message || String(err)}`
          : `Failed to convert ${dupDir} to link and rollback was incomplete (staging retained at ${stagingDir}): ${err?.message || String(err)}`,
      };
    }

    // Post-commit staging cleanup: NEVER delete the verified working link if staging cleanup hits a locked file!
    try {
      fs.rmSync(stagingDir, { recursive: true, force: false });
      freedBytes += postFp.bytes;
    } catch (cleanErr) {
      warnings.push(
        `Link created and verified at ${dupDir}, but leftover staging dir could not be removed (${stagingDir}): ${cleanErr?.message || cleanErr}`
      );
    }
  }

  return {
    ...plan,
    ok: true,
    status: 'applied',
    freedBytes,
    backupId,
    ...(manifestPath ? { manifestPath } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    message: `${plan.summary}${backupId ? ` (backup: ${backupId})` : ''}${manifestPath ? ` (manifest: ${path.basename(manifestPath)})` : ''}`,
  };
}

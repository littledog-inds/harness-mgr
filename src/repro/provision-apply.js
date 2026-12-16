// @ts-check
// Guarded host provisioning execution (`hm repro apply --provision --apply`),
// safe script emission, no-clobber config restore with pre-mutation backup,
// and post-provision SBOM fidelity verification (#1071).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPreMutationBackup, getBackupStoreDir } from '../backup.js';
import { validateAncestorsNoSymlinkEscape } from '../backup-export-helpers.js';
import { inspectRestorePath } from '../backup-restore-path.js';
import { runRestoreWorker } from '../backup-restore-worker.js';
import { isPathInsideDir, lstatSafe, readFileHash, realpathSafe } from '../fs-safe.js';
import { isOfflineMode } from '../net.js';
import { isCaseInsensitiveDir, realpathPhysical, resolveClosestPhysicalPath } from '../physical-dir.js';
import { getConfigDir } from '../platform.js';
import { runStreamingCommand } from '../updater.js';
import { buildCycloneDxSbom } from './cyclonedx.js';
import { isUncPath } from './overlay.js';
import { scanForSurvivingSecrets } from './redact.js';
import {
  buildProvisionPlan,
  classifyProvisionConfigRelPath,
  computeProvisionFidelityDiff,
  computeScriptBundleRelDir,
  renderProvisionScript,
  validateAllowlistedArgv,
} from './provision.js';

const MACOS_OS_ROOT_SYMLINKS = new Set(['/var', '/tmp', '/etc']);

/**
 * Walk every ancestor directory of `targetDir` up to the filesystem root, refusing user symlinks
 * or non-directory segments while allowing macOS OS top-level `/var`, `/tmp`, `/etc` links.
 *
 * @param {string} targetDir
 */
function assertNoSymlinkedAncestors(targetDir) {
  const fsRoot = path.parse(targetDir).root;
  let cur = targetDir;
  while (cur && cur !== fsRoot) {
    if (!(process.platform === 'darwin' && MACOS_OS_ROOT_SYMLINKS.has(cur))) {
      const st = lstatSafe(cur);
      if (st?.isSymbolicLink()) {
        const err = new Error(`Refused to write provisioning script inside symlinked directory: ${cur}`);
        /** @type {any} */ (err).code = 'EACCES';
        throw err;
      }
      if (st && !st.isDirectory()) {
        const err = new Error(`Provisioning script ancestor is not a directory: ${cur}`);
        /** @type {any} */ (err).code = 'ENOTDIR';
        throw err;
      }
    }
    const next = path.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
}

/**
 * Refuse writing an emitted script onto or inside the input repro bundle (checked both before and
 * after canonicalizing the target parent directory).
 *
 * @param {string} absPath
 * @param {string} parentDir
 * @param {string | null} realParent
 * @param {{ bundlePath?: string | null, bundleFormat?: string | null }} opts
 */
function assertNotOverlappingBundle(absPath, parentDir, realParent, opts) {
  if (!opts.bundlePath) return;
  const absBundle = path.resolve(opts.bundlePath);
  const realBundle = realpathSafe(absBundle) || absBundle;
  const bundleStat = (() => {
    try {
      return fs.lstatSync(realBundle, { bigint: true });
    } catch {
      return null;
    }
  })();
  const effectiveOut = realParent ? path.join(realParent, path.basename(absPath)) : absPath;
  const normOut = process.platform === 'win32' ? effectiveOut.toLowerCase() : effectiveOut;
  const normBundle = process.platform === 'win32' ? realBundle.toLowerCase() : realBundle;
  let overlaps = normOut === normBundle || (opts.bundleFormat === 'directory' && isPathInsideDir(effectiveOut, realBundle));
  if (!overlaps && bundleStat) {
    try {
      const outStat = fs.lstatSync(absPath, { bigint: true });
      if (outStat.dev === bundleStat.dev && outStat.ino === bundleStat.ino) overlaps = true;
    } catch {
      // Output file does not exist yet.
    }
    if (!overlaps && opts.bundleFormat === 'directory') {
      const fsRoot = path.parse(parentDir).root;
      let cur = parentDir;
      while (cur && cur !== fsRoot) {
        try {
          const ancStat = fs.lstatSync(cur, { bigint: true });
          if (ancStat.dev === bundleStat.dev && ancStat.ino === bundleStat.ino) {
            overlaps = true;
            break;
          }
        } catch {
          // Ancestor does not exist yet.
        }
        const next = path.dirname(cur);
        if (next === cur) break;
        cur = next;
      }
    }
  }
  if (overlaps) {
    const err = new Error('Refused to write `--emit-script` onto or inside the input repro bundle (would overwrite or invalidate integrity.json).');
    /** @type {any} */ (err).code = 'EINVAL';
    throw err;
  }
}

/**
 * Validate and write an emitted provisioning script atomically (`0700` for `.sh`, `0600` otherwise;
 * UTF-8 with BOM for `.ps1` so Windows PowerShell 5.1 decodes non-ASCII paths cleanly) via the
 * pinned-directory restore worker. Refuses UNC paths, null bytes, existing directories, symlinks,
 * symlinked ancestors, and destinations overlapping the input repro bundle.
 *
 * @param {string} rawPath
 * @param {string} scriptText
 * @param {'ps1' | 'sh' | 'dockerfile'} format
 * @param {{ bundlePath?: string | null, bundleFormat?: string | null }} [opts]
 * @returns {string}
 * @feature config-writes
 * @boundary Writes emitted provisioning scripts atomically (0600/0700) through a pinned directory handle after refusing UNC paths, symlinks, symlinked ancestors, input-bundle overlaps, and directories.
 */
export function writeProvisionScriptFile(rawPath, scriptText, format, opts = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0') || isUncPath(rawPath)) {
    const err = new Error('Invalid `--emit-script` path (empty, null byte, or UNC path refused).');
    /** @type {any} */ (err).code = 'EINVAL';
    throw err;
  }
  const absPath = path.resolve(rawPath);
  const existing = lstatSafe(absPath);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    const err = new Error(`Refused to write provisioning script over non-regular target or symlink: ${absPath}`);
    /** @type {any} */ (err).code = 'EACCES';
    throw err;
  }
  const parentDir = path.dirname(absPath);
  assertNoSymlinkedAncestors(parentDir);
  const realParent = realpathSafe(parentDir);
  if (realParent && isUncPath(realParent)) {
    const err = new Error('Refused to write provisioning script inside UNC directory.');
    /** @type {any} */ (err).code = 'EINVAL';
    throw err;
  }
  assertNotOverlappingBundle(absPath, parentDir, realParent, opts);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  assertNoSymlinkedAncestors(parentDir);
  const realParentAfter = realpathPhysical(parentDir);
  if (isUncPath(realParentAfter)) {
    const err = new Error('Refused to write provisioning script inside UNC directory.');
    /** @type {any} */ (err).code = 'EINVAL';
    throw err;
  }
  const pinnedTarget = path.join(realParentAfter, path.basename(absPath));
  assertNotOverlappingBundle(pinnedTarget, realParentAfter, realParentAfter, opts);
  const inspected = inspectRestorePath(realParentAfter, pinnedTarget, false, realParentAfter);
  if (!inspected || inspected.link) {
    const err = new Error(`Refused to write provisioning script over non-regular target or symlink: ${absPath}`);
    /** @type {any} */ (err).code = 'EACCES';
    throw err;
  }
  const mode = format === 'sh' ? 0o700 : 0o600;
  const payload = format === 'ps1' && !scriptText.startsWith('\uFEFF') ? `\uFEFF${scriptText}` : scriptText;
  runRestoreWorker(
    { anchor: inspected.anchor, parts: inspected.parts, mode, replaceFile: true },
    Buffer.from(payload, 'utf8'),
    false
  );
  return absPath;
}

/**
 * Validate a config root directory (and every ancestor above it) for symlinks BEFORE canonicalization.
 *
 * @param {string} rawRoot
 * @returns {{ ok: true, dir: string, identity: { dev: bigint, ino: bigint } | null } | { ok: false, error: string }}
 */
function resolveSafeConfigRoot(rawRoot) {
  try {
    assertNoSymlinkedAncestors(rawRoot);
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
  const st = lstatSafe(rawRoot);
  if (st?.isSymbolicLink() || (st && !st.isDirectory())) {
    return { ok: false, error: `Refused symlinked or non-directory config root: ${rawRoot}` };
  }
  const canonical = resolveClosestPhysicalPath(rawRoot);
  if (isUncPath(canonical)) {
    return { ok: false, error: `Refused UNC config root: ${rawRoot}` };
  }
  let identity = null;
  try {
    const cst = fs.lstatSync(canonical, { bigint: true });
    if (cst.isDirectory() && !cst.isSymbolicLink()) identity = { dev: cst.dev, ino: cst.ino };
  } catch {
    // Directory does not exist yet.
  }
  return { ok: true, dir: canonical, identity };
}

/**
 * Check whether `targetPath` equals or resides inside `dirPath` using lexical paths, case-insensitive
 * volume detection (macOS APFS/Windows), AND existing directory `(dev, ino)` identity checks.
 *
 * @param {string} targetPath
 * @param {string} dirPath
 * @param {string} platform
 * @returns {boolean}
 */
function isTargetInsideDirByIdentity(targetPath, dirPath, platform) {
  const caseInsensitive =
    platform === 'win32' ||
    isCaseInsensitiveDir(dirPath) ||
    isCaseInsensitiveDir(path.dirname(dirPath));
  const normTarget = caseInsensitive ? targetPath.toLowerCase() : targetPath;
  const normDir = caseInsensitive ? dirPath.toLowerCase() : dirPath;
  if (normTarget === normDir || isPathInsideDir(normTarget, normDir, platform)) {
    return true;
  }
  let dirSt = null;
  try {
    dirSt = fs.lstatSync(dirPath, { bigint: true });
  } catch {
    return false;
  }
  if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) return false;
  const fsRoot = path.parse(targetPath).root;
  let cur = targetPath;
  while (cur) {
    try {
      const st = fs.lstatSync(cur, { bigint: true });
      if (st.dev === dirSt.dev && st.ino === dirSt.ino) return true;
    } catch {
      // Ancestor does not exist yet.
    }
    if (cur === fsRoot) break;
    const next = path.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return false;
}

/**
 * Prepare a pinned worker request for one validated config item, returning either an immediate
 * skip/error result or `{ request, contentBuf }`.
 *
 * @param {{ relPath: string, baseDir: string, targetPath: string, content: string, exists: boolean, expectedHash: string | null }} item
 * @param {{ rootIdentityByBase: Map<string, any>, backupStoreDir: string, platform: string, force: boolean }} ctx
 */
function preparePinnedConfigWorkerCall(item, ctx) {
  const { rootIdentityByBase, backupStoreDir, platform, force } = ctx;
  if (item.exists && !force) return { done: true, status: /** @type {'skipped-exists'} */ ('skipped-exists') };
  const baseBefore = lstatSafe(item.baseDir);
  if (baseBefore?.isSymbolicLink() || (baseBefore && !baseBefore.isDirectory())) {
    return { done: true, status: /** @type {'error'} */ ('error'), error: `Refused symlinked or non-directory config root: ${item.baseDir}` };
  }
  try {
    assertNoSymlinkedAncestors(item.baseDir);
  } catch (err) {
    return { done: true, status: /** @type {'error'} */ ('error'), error: err?.message || String(err) };
  }
  fs.mkdirSync(item.baseDir, { recursive: true, mode: 0o700 });
  let currentIdentity = null;
  try {
    const st = fs.lstatSync(item.baseDir, { bigint: true });
    if (st.isDirectory() && !st.isSymbolicLink()) currentIdentity = { dev: st.dev, ino: st.ino };
  } catch {
    currentIdentity = null;
  }
  const expectedIdentity = rootIdentityByBase.get(item.baseDir);
  let realBase = null;
  try {
    realBase = realpathPhysical(item.baseDir);
  } catch {
    realBase = null;
  }
  if (
    !currentIdentity ||
    !realBase ||
    realBase !== item.baseDir ||
    (expectedIdentity && (currentIdentity.dev !== expectedIdentity.dev || currentIdentity.ino !== expectedIdentity.ino))
  ) {
    return { done: true, status: /** @type {'error'} */ ('error'), error: `Refused config restore: target root changed after preflight (${item.baseDir}).` };
  }
  if (!expectedIdentity) rootIdentityByBase.set(item.baseDir, currentIdentity);
  const ancCheck = validateAncestorsNoSymlinkEscape(path.dirname(item.targetPath), realBase);
  if (!ancCheck.ok) return { done: true, status: /** @type {'error'} */ ('error'), error: ancCheck.error };
  if (isTargetInsideDirByIdentity(item.targetPath, backupStoreDir, platform)) {
    return { done: true, status: /** @type {'error'} */ ('error'), error: `Refused config restore inside backup store: "${item.relPath}".` };
  }
  let inspected;
  try {
    inspected = inspectRestorePath(item.baseDir, item.targetPath, false, realBase);
  } catch (err) {
    return { done: true, status: /** @type {'error'} */ ('error'), error: err?.message || String(err) };
  }
  if (!inspected) {
    return { done: true, status: /** @type {'error'} */ ('error'), error: `Refused config restore: unable to pin destination directory for ${item.relPath}` };
  }
  if (inspected.link) {
    return { done: true, status: /** @type {'error'} */ ('error'), error: `Refused to restore config through or over symlink: ${inspected.link.path || item.targetPath}` };
  }
  if (!item.exists && inspected.liveExists) {
    if (!force) return { done: true, status: /** @type {'skipped-exists'} */ ('skipped-exists') };
    return { done: true, status: /** @type {'error'} */ ('error'), error: `Refused to overwrite config created after pre-mutation backup: ${item.relPath}` };
  }
  if (item.exists && !inspected.liveExists) {
    return { done: true, status: /** @type {'error'} */ ('error'), error: `Refused to overwrite config removed after pre-mutation backup: ${item.relPath}` };
  }
  const contentBuf = Buffer.from(item.content, 'utf8');
  const sha256 = crypto.createHash('sha256').update(contentBuf).digest('hex');
  const request = item.exists
    ? { anchor: inspected.anchor, parts: inspected.parts, mode: 0o600, expectedHash: item.expectedHash, sha256, limit: 64 * 1024 * 1024 }
    : { anchor: inspected.anchor, parts: inspected.parts, mode: 0o600, createOnly: true };
  return { done: false, request, contentBuf };
}

/**
 * Map worker errors to standardized config-restore outcomes.
 *
 * @param {any} err
 * @param {{ relPath: string, exists: boolean }} item
 * @param {boolean} force
 * @returns {{ status: 'skipped-exists' | 'error', error?: string }}
 */
function mapPinnedWorkerError(err, item, force) {
  if (err?.code === 'ECONFLICT' || err?.code === 'EEXIST') {
    if (!item.exists && !force) return { status: 'skipped-exists' };
    return { status: 'error', error: `Refused to overwrite config modified or created after pre-mutation backup: ${item.relPath}` };
  }
  if (err?.code === 'EACCES' || err?.code === 'ELOOP') {
    return { status: 'error', error: err?.message || String(err) };
  }
  throw err;
}

/**
 * Run preflight validation and pre-mutation backup before config publication.
 *
 * @param {ReturnType<typeof buildProvisionPlan>} plan
 * @param {Record<string, any>} opts
 */
function prepareProvisionConfigs(plan, opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.hostPlatform || process.platform;
  const rawHomeDir = path.resolve(opts.homeDir || env.HOME || env.USERPROFILE || os.homedir());
  const rawConfigDir = path.resolve(opts.configDir || (env.HM_CONFIG_DIR ? path.resolve(env.HM_CONFIG_DIR) : getConfigDir()));
  const homeRoot = resolveSafeConfigRoot(rawHomeDir);
  if (homeRoot.ok === false) return { early: { ok: false, backupId: null, backupError: null, results: [], errors: [homeRoot.error] } };
  const cfgRoot = resolveSafeConfigRoot(rawConfigDir);
  if (cfgRoot.ok === false) return { early: { ok: false, backupId: null, backupError: null, results: [], errors: [cfgRoot.error] } };
  const homeDir = homeRoot.dir;
  const configDir = cfgRoot.dir;
  const effectiveBackupDir =
    opts.backupDir ||
    (typeof env?.HM_BACKUP_DIR === 'string' && env.HM_BACKUP_DIR.trim() ? path.resolve(env.HM_BACKUP_DIR.trim()) : undefined);
  const rawBackupStore = getBackupStoreDir(effectiveBackupDir ? { backupDir: effectiveBackupDir } : { configDir });
  const backupStoreDir = resolveClosestPhysicalPath(rawBackupStore);
  const rootIdentityByBase = new Map([
    [homeDir, homeRoot.identity],
    [configDir, cfgRoot.identity],
  ]);
  const force = Boolean(opts.force);
  const backupFn = typeof opts.createPreMutationBackupFn === 'function' ? opts.createPreMutationBackupFn : createPreMutationBackup;
  const bundleConfigs = plan._bundle?.configs || {};

  /** @type {Array<{ relPath: string, baseDir: string, targetPath: string, content: string, exists: boolean, expectedHash: string | null }>} */
  const resolved = [];
  /** @type {string[]} */
  const errors = [];
  /** @type {Array<{ relPath: string, targetPath: string, status: 'written' | 'overwritten' | 'skipped-exists' | 'error', error?: string }>} */
  const results = [];

  for (const cfg of plan.configSteps) {
    const policy = classifyProvisionConfigRelPath(cfg.relPath);
    if (policy.ok === false) {
      const msg = `Blocked config "${cfg.relPath}" (${policy.reason}).`;
      errors.push(msg);
      results.push({ relPath: cfg.relPath, targetPath: '', status: 'error', error: msg });
      continue;
    }
    const baseDir = policy.bucket === 'config' ? configDir : homeDir;
    const targetPath = path.resolve(baseDir, ...policy.inner);
    if (!isPathInsideDir(targetPath, baseDir, platform)) {
      const msg = `Refused config path traversal outside target root: "${cfg.relPath}".`;
      errors.push(msg);
      results.push({ relPath: cfg.relPath, targetPath, status: 'error', error: msg });
      continue;
    }
    if (isTargetInsideDirByIdentity(targetPath, backupStoreDir, platform)) {
      const msg = `Refused config restore inside backup store: "${cfg.relPath}".`;
      errors.push(msg);
      results.push({ relPath: cfg.relPath, targetPath, status: 'error', error: msg });
      continue;
    }
    if (lstatSafe(baseDir)?.isDirectory()) {
      const anc = validateAncestorsNoSymlinkEscape(path.dirname(targetPath), baseDir);
      if (!anc.ok) {
        errors.push(anc.error);
        results.push({ relPath: cfg.relPath, targetPath, status: 'error', error: anc.error });
        continue;
      }
    }
    const existing = lstatSafe(targetPath);
    if (existing?.isSymbolicLink() || existing?.isDirectory()) {
      const msg = `Refused to restore config over symlink or directory: ${targetPath}`;
      errors.push(msg);
      results.push({ relPath: cfg.relPath, targetPath, status: 'error', error: msg });
      continue;
    }
    const exists = Boolean(existing?.isFile());
    const expectedHash = exists ? readFileHash(targetPath) : null;
    const content = Object.hasOwn(bundleConfigs, cfg.relPath) ? String(bundleConfigs[cfg.relPath]) : '';
    resolved.push({ relPath: cfg.relPath, baseDir, targetPath, content, exists, expectedHash });
  }

  if (errors.length > 0) {
    return { early: { ok: false, backupId: null, backupError: null, results, errors } };
  }

  let backupId = null;
  let backupError = null;
  const existingTargets = resolved.filter((r) => r.exists).map((r) => r.targetPath);
  if (existingTargets.length > 0) {
    const backupRes = backupFn('repro-provision', existingTargets, {
      homeDir,
      configDir,
      requiredPaths: existingTargets,
      ...(effectiveBackupDir ? { backupDir: effectiveBackupDir } : {}),
      note: 'Automatic backup before hm repro apply --provision --include-configs',
    });
    const incompleteBackup =
      !backupRes?.ok ||
      backupRes?.incomplete === true ||
      (Array.isArray(backupRes?.missingRequiredPaths) && backupRes.missingRequiredPaths.length > 0);
    if (!incompleteBackup) {
      backupId = backupRes.id || backupRes.snapshot?.id || null;
    } else {
      backupError = backupRes?.error || 'Pre-mutation backup did not cover every existing target.';
      if (force) {
        errors.push(`Aborted config overwrite: pre-mutation backup failed (${backupError}).`);
        return { early: { ok: false, backupId: null, backupError, results, errors } };
      }
    }
  }

  return {
    early: null,
    resolved,
    results,
    errors,
    backupId,
    backupError,
    ctx: { rootIdentityByBase, backupStoreDir, platform, force },
  };
}

/**
 * Restore redacted configs synchronously onto the target host during `--provision --apply --include-configs`.
 *
 * @param {ReturnType<typeof buildProvisionPlan>} plan
 * @param {{
 *   force?: boolean,
 *   homeDir?: string,
 *   configDir?: string,
 *   backupDir?: string,
 *   hostPlatform?: string,
 *   env?: Record<string, string | undefined>,
 *   signal?: AbortSignal | null,
 *   createPreMutationBackupFn?: Function,
 * }} opts
 * @returns {{
 *   ok: boolean,
 *   cancelled?: boolean,
 *   backupId: string | null,
 *   backupError: string | null,
 *   results: Array<{ relPath: string, targetPath: string, status: 'written' | 'overwritten' | 'skipped-exists' | 'error', error?: string }>,
 *   errors: string[],
 * }}
 * @feature config-writes
 * @boundary Applies allowlisted redacted config files atomically (0600) with symlink containment, pre-mutation backup, and no-clobber default.
 */
export function applyProvisionConfigs(plan, opts = {}) {
  const prep = prepareProvisionConfigs(plan, opts);
  if (prep.early) return prep.early;
  const { resolved, results, errors, backupId, backupError, ctx } = prep;
  let cancelled = false;
  for (const item of resolved) {
    if (opts.signal?.aborted) {
      cancelled = true;
      break;
    }
    const call = preparePinnedConfigWorkerCall(item, ctx);
    if (call.done) {
      if (call.status === 'error') {
        const msg = call.error || `Failed to publish config: ${item.relPath}`;
        errors.push(msg);
        results.push({ relPath: item.relPath, targetPath: item.targetPath, status: 'error', error: msg });
      } else {
        results.push({ relPath: item.relPath, targetPath: item.targetPath, status: call.status });
      }
      continue;
    }
    try {
      runRestoreWorker(call.request, call.contentBuf, false);
      results.push({ relPath: item.relPath, targetPath: item.targetPath, status: item.exists ? 'overwritten' : 'written' });
    } catch (err) {
      const mapped = mapPinnedWorkerError(err, item, ctx.force);
      if (mapped.status === 'error') {
        const msg = mapped.error || `Failed to publish config: ${item.relPath}`;
        errors.push(msg);
        results.push({ relPath: item.relPath, targetPath: item.targetPath, status: 'error', error: msg });
      } else {
        results.push({ relPath: item.relPath, targetPath: item.targetPath, status: mapped.status });
      }
    }
  }
  return { ok: !cancelled && errors.length === 0, ...(cancelled ? { cancelled: true } : {}), backupId, backupError, results, errors };
}

/**
 * Asynchronous counterpart to `applyProvisionConfigs` that awaits each pinned restore worker and
 * checks `opts.signal?.aborted` between files (letting any in-flight file transaction finish cleanly).
 *
 * @param {ReturnType<typeof buildProvisionPlan>} plan
 * @param {Parameters<typeof applyProvisionConfigs>[1]} [opts]
 */
export async function applyProvisionConfigsAsync(plan, opts = {}) {
  if (opts.signal?.aborted) {
    return { ok: false, cancelled: true, backupId: null, backupError: null, results: [], errors: [] };
  }
  const prep = prepareProvisionConfigs(plan, opts);
  if (prep.early) return prep.early;
  const { resolved, results, errors, backupId, backupError, ctx } = prep;
  let cancelled = false;
  for (const item of resolved) {
    if (opts.signal?.aborted) {
      cancelled = true;
      break;
    }
    const call = preparePinnedConfigWorkerCall(item, ctx);
    if (call.done) {
      if (call.status === 'error') {
        const msg = call.error || `Failed to publish config: ${item.relPath}`;
        errors.push(msg);
        results.push({ relPath: item.relPath, targetPath: item.targetPath, status: 'error', error: msg });
      } else {
        results.push({ relPath: item.relPath, targetPath: item.targetPath, status: call.status });
      }
      continue;
    }
    try {
      await runRestoreWorker(call.request, call.contentBuf, true);
      results.push({ relPath: item.relPath, targetPath: item.targetPath, status: item.exists ? 'overwritten' : 'written' });
    } catch (err) {
      const mapped = mapPinnedWorkerError(err, item, ctx.force);
      if (mapped.status === 'error') {
        const msg = mapped.error || `Failed to publish config: ${item.relPath}`;
        errors.push(msg);
        results.push({ relPath: item.relPath, targetPath: item.targetPath, status: 'error', error: msg });
      } else {
        results.push({ relPath: item.relPath, targetPath: item.targetPath, status: mapped.status });
      }
    }
  }
  return { ok: !cancelled && errors.length === 0, ...(cancelled ? { cancelled: true } : {}), backupId, backupError, results, errors };
}

/**
 * Scan the target host offline and build a post-provision CycloneDX 1.6 SBOM.
 *
 * @param {{ signal?: AbortSignal | null, env?: Record<string, string | undefined>, discoveryRoots?: any }} [opts]
 * @returns {Promise<Record<string, any>>}
 */
export async function collectPostProvisionSbom(opts = {}) {
  const signal = opts.signal || null;
  const [{ scanHostHarnesses }, { scanInstalledUtilitiesAsync }, { scanDesktopApps }, { scanEcosystemAsync }] = await Promise.all([
    import('../scanner.js'),
    import('../utilities.js'),
    import('../desktop.js'),
    import('../ecosystem.js'),
  ]);
  const [harnessRes, utilities, desktopApps, ecosystem] = await Promise.all([
    scanHostHarnesses({ signal, offline: true, discoveryRoots: opts.discoveryRoots, skipCacheWrite: true }),
    scanInstalledUtilitiesAsync({ probeVersions: true, signal, offline: true, skipCacheWrite: true }),
    scanDesktopApps({ signal }),
    scanEcosystemAsync({ signal, offline: true, skipCacheWrite: true }),
  ]);
  return buildCycloneDxSbom(
    {
      harnesses: Array.isArray(harnessRes?.harnesses) ? harnessRes.harnesses : [],
      utilities: Array.isArray(utilities) ? utilities : [],
      desktopApps,
      ecosystem,
    },
    { env: opts.env || process.env, offline: true }
  );
}

/**
 * Validate host-apply safety gates (acknowledgement, Dockerfile exclusion, same-OS match, offline policy).
 *
 * @param {ReturnType<typeof buildProvisionPlan>} plan
 * @param {Record<string, any>} opts
 * @param {string} hostPlatform
 * @returns {Record<string, any> | null}
 */
function checkProvisionApplyGuards(plan, opts, hostPlatform) {
  if (!opts.iUnderstandThisModifiesHost) {
    return {
      ok: false,
      exitCode: 2,
      code: 'CONFIRMATION_REQUIRED',
      error: '`hm repro apply --provision --apply` modifies the host environment and requires `--i-understand-this-modifies-host`.',
      hint: 'Preview safely first without `--apply` (or with `--emit-script <file>`), or pass `--apply --i-understand-this-modifies-host` on a disposable VM/container.',
      plan,
    };
  }
  if (plan.format === 'dockerfile') {
    return {
      ok: false,
      exitCode: 2,
      code: 'DOCKERFILE_APPLY_UNSUPPORTED',
      error: '`--format dockerfile` builds container images and cannot be combined with direct host `--apply`.',
      hint: 'Emit the Dockerfile with `--provision --format dockerfile --emit-script Dockerfile` and run `docker build -f Dockerfile <bundle-dir>` instead.',
      plan,
    };
  }
  if (!plan.bundlePlatform || plan.bundlePlatform !== hostPlatform) {
    const detail = plan.bundlePlatform
      ? `bundle was captured on "${plan.bundlePlatform}" but current host is "${hostPlatform}".`
      : `bundle is missing a known source platform (current host is "${hostPlatform}").`;
    return {
      ok: false,
      exitCode: 2,
      code: 'CROSS_OS_REFUSED',
      error: `Refused cross-OS provisioning apply: ${detail}`,
      hint: 'Use `--emit-script <file>` to generate a portable script, or `--format dockerfile` to emit a Linux container Dockerfile.',
      plan,
    };
  }
  const effectiveOffline = isOfflineMode({
    env: opts.env || process.env,
    ...(opts.offline === true ? { offline: true } : {}),
    ...(typeof opts.configOffline === 'boolean' ? { configOffline: opts.configOffline } : {}),
  });
  if (effectiveOffline && plan.steps.length > 0) {
    return {
      ok: false,
      exitCode: 2,
      code: 'OFFLINE_MODE',
      error: 'Offline mode is active; refused to run network package manager installs during `--provision --apply`.',
      hint: 'Generate or preview the provisioning script offline without `--apply`, or disable offline mode to install packages.',
      plan,
    };
  }
  return null;
}

/**
 * Execute all allowlisted package-installation steps sequentially via `shell: false` argv.
 *
 * @param {ReturnType<typeof buildProvisionPlan>} plan
 * @param {Record<string, any>} opts
 */
async function runProvisionPackageSteps(plan, opts) {
  const execFn =
    typeof opts.execCommand === 'function'
      ? opts.execCommand
      : (cmd, args, runOpts) => runStreamingCommand(cmd, args, runOpts);
  /** @type {Array<{ bomRef: string, ecosystem: string, command: string, args: string[], ok: boolean, exitCode: number | null, error: string | null }>} */
  const executedSteps = [];
  let aborted = false;

  for (const step of plan.steps) {
    if (opts.signal?.aborted) {
      aborted = true;
      break;
    }
    const argvCheck = validateAllowlistedArgv(step.command, step.args);
    if (argvCheck.ok === false) {
      executedSteps.push({
        bomRef: step.bomRef,
        ecosystem: step.ecosystem,
        command: step.command,
        args: step.args,
        ok: false,
        exitCode: 2,
        error: argvCheck.error,
      });
      continue;
    }
    const res = await execFn(step.command, step.args, {
      cwd: opts.cwd || os.homedir(),
      env: opts.env || process.env,
      signal: opts.signal || null,
      onLine: typeof opts.onLine === 'function' ? opts.onLine : () => {},
    });
    if (res?.cancelled) aborted = true;
    executedSteps.push({
      bomRef: step.bomRef,
      ecosystem: step.ecosystem,
      command: step.command,
      args: step.args,
      ok: Boolean(res?.ok),
      exitCode: typeof res?.code === 'number' ? res.code : res?.ok ? 0 : 1,
      error: res?.ok ? null : res?.error || `Exited with code ${res?.code ?? 1}`,
    });
    if (aborted) break;
  }

  if (opts.signal?.aborted) aborted = true;
  return { executedSteps, aborted };
}

/**
 * Execute `hm repro apply <bundle-path> --provision` in either safe dry-run/script-emission mode
 * (default) or guarded host-apply mode (`--apply --i-understand-this-modifies-host`).
 *
 * @param {string | { bom: any, env: any, configs?: Record<string, string>, path?: string, format?: string }} bundleOrPath
 * @param {{
 *   format?: string | null,
 *   emitScript?: string | null,
 *   apply?: boolean,
 *   dryRun?: boolean,
 *   iUnderstandThisModifiesHost?: boolean,
 *   includeConfigs?: boolean,
 *   force?: boolean,
 *   offline?: boolean,
 *   configOffline?: boolean,
 *   hostPlatform?: string,
 *   homeDir?: string,
 *   configDir?: string,
 *   backupDir?: string,
 *   env?: Record<string, string | undefined>,
 *   cwd?: string,
 *   signal?: AbortSignal | null,
 *   onLine?: (line: string, isErr?: boolean) => void,
 *   execCommand?: (cmd: string, args: string[], opts: any) => Promise<{ ok: boolean, code?: number | null, error?: string | null, cancelled?: boolean }>,
 *   createPreMutationBackupFn?: Function,
 *   collectPostSbomFn?: (opts: any) => Promise<Record<string, any>>,
 *   discoveryRoots?: any,
 * }} [opts]
 * @returns {Promise<Record<string, any>>}
 * @feature subprocess
 * @boundary Guarded repro provisioning runner enforcing --i-understand-this-modifies-host, same-OS policy, strict allowlisted shell: false argv, pre-backup no-clobber configs, and post-provision SBOM fidelity diff.
 */
export async function executeReproProvision(bundleOrPath, opts = {}) {
  if (opts.signal?.aborted) {
    return {
      ok: false,
      exitCode: 130,
      cancelled: true,
      code: 'ABORTED',
      error: 'Provisioning cancelled.',
    };
  }
  const hostPlatform = opts.hostPlatform || process.platform;
  const plan = buildProvisionPlan(bundleOrPath, {
    format: opts.format,
    includeConfigs: opts.includeConfigs,
    hostPlatform,
  });

  if (!plan.ok) {
    return {
      ok: false,
      exitCode: 2,
      code: 'INVALID_PROVISION_PLAN',
      error: plan.errors.join('; ') || 'Repro bundle failed provisioning validation.',
      errors: plan.errors,
      rejected: plan.rejected,
      plan,
    };
  }

  const wantsApply = Boolean(opts.apply) && !opts.dryRun;
  const emitScriptRaw = typeof opts.emitScript === 'string' && opts.emitScript.trim() ? opts.emitScript : null;

  if (wantsApply) {
    const blocked = checkProvisionApplyGuards(plan, opts, hostPlatform);
    if (blocked) return blocked;
  }

  const bundleRelDir =
    emitScriptRaw && emitScriptRaw !== '-'
      ? computeScriptBundleRelDir(emitScriptRaw, plan.bundlePath, plan.bundleFormat)
      : '.';
  const script = renderProvisionScript(plan, { bundleRelDir });
  const scriptSec = scanForSurvivingSecrets(script, { label: `provision.${plan.format}` });
  if (!scriptSec.ok) {
    return {
      ok: false,
      exitCode: 2,
      code: 'SECRET_SCAN_FAILED',
      error: `Refused to emit provisioning script: secret scanner flagged pattern(s) (${scriptSec.findings.map((f) => f.kind).join(', ')}).`,
      plan: publicPlanSummary(plan),
    };
  }

  if (opts.signal?.aborted) {
    return {
      ok: false,
      exitCode: 130,
      cancelled: true,
      code: 'ABORTED',
      error: 'Provisioning cancelled.',
      plan: publicPlanSummary(plan),
    };
  }

  let emittedScriptPath = null;
  let plannedScriptPath = null;
  if (emitScriptRaw && emitScriptRaw !== '-') {
    if (opts.dryRun) {
      plannedScriptPath = path.resolve(emitScriptRaw);
    } else {
      emittedScriptPath = writeProvisionScriptFile(emitScriptRaw, script, plan.format, {
        bundlePath: plan.bundlePath,
        bundleFormat: plan.bundleFormat,
      });
    }
  }

  if (!wantsApply) {
    return {
      ok: true,
      exitCode: 0,
      mode: 'dry-run',
      format: plan.format,
      bundlePath: plan.bundlePath,
      bundlePlatform: plan.bundlePlatform,
      hostPlatform,
      emittedScriptPath,
      ...(plannedScriptPath ? { plannedScriptPath } : {}),
      script,
      plan: publicPlanSummary(plan),
    };
  }

  let { executedSteps, aborted } = await runProvisionPackageSteps(plan, opts);
  const allStepsOk = executedSteps.every((s) => s.ok);

  const configOutcome =
    !aborted && allStepsOk && plan.includeConfigs
      ? await applyProvisionConfigsAsync(plan, {
          force: opts.force,
          homeDir: opts.homeDir,
          configDir: opts.configDir,
          backupDir: opts.backupDir,
          hostPlatform,
          env: opts.env,
          signal: opts.signal,
          createPreMutationBackupFn: opts.createPreMutationBackupFn,
        })
      : {
          ok: true,
          cancelled: false,
          backupId: null,
          backupError: null,
          results:
            !aborted && !allStepsOk && plan.includeConfigs
              ? plan.configSteps.map((c) => ({ relPath: c.relPath, targetPath: '', status: 'skipped-step-failed' }))
              : [],
          errors: [],
        };
  if (configOutcome.cancelled) aborted = true;

  let postSbom = null;
  let fidelityDiff = null;
  let postSbomError = null;
  if (!aborted && !opts.signal?.aborted) {
    try {
      const scanFn = typeof opts.collectPostSbomFn === 'function' ? opts.collectPostSbomFn : collectPostProvisionSbom;
      postSbom = await scanFn({
        signal: opts.signal || null,
        env: opts.env || process.env,
        discoveryRoots: opts.discoveryRoots,
      });
      if (opts.signal?.aborted) {
        aborted = true;
        postSbom = null;
      } else {
        fidelityDiff = computeProvisionFidelityDiff(plan._bundle?.bom || { components: [] }, postSbom, { plan });
      }
    } catch (err) {
      if (opts.signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
        aborted = true;
      } else {
        postSbomError = err?.message || String(err);
      }
    }
  } else {
    aborted = true;
  }

  const ok = !aborted && allStepsOk && configOutcome.ok && !postSbomError;

  return {
    ok,
    exitCode: aborted ? 130 : ok ? 0 : 1,
    mode: 'apply',
    format: plan.format,
    bundlePath: plan.bundlePath,
    bundlePlatform: plan.bundlePlatform,
    hostPlatform,
    emittedScriptPath,
    script,
    plan: publicPlanSummary(plan),
    executedSteps,
    configResults: configOutcome.results,
    backupId: configOutcome.backupId,
    backupError: configOutcome.backupError,
    configErrors: configOutcome.errors,
    fidelityDiff,
    postSbomError,
  };
}

/**
 * Strip internal `_bundle` payload for clean CLI/JSON output.
 *
 * @param {ReturnType<typeof buildProvisionPlan>} plan
 */
function publicPlanSummary(plan) {
  const { _bundle: _ignored, ...rest } = plan;
  return rest;
}

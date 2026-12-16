// Private staging and atomic publication for audited redacted backup exports (#854).
// Builds the complete bundle in a private 0700 / owner-only-ACL sibling directory and atomically
// publishes it into the destination only when absent or empty, using a per-user coordination lock
// plus an external sibling lock so overlapping or concurrent plaintext exports can never mix files
// into a redacted bundle or race Windows directory replacement/rollback.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { acquireWriterLock, inspectWriterLock } from './file-lock.js';
import { CACHE_COORD_DIR_NAME, coordParentCandidates } from './coord-parents.js';
import { IS_WIN } from './platform.js';
import { isTrustedPathChain } from './posix-path-trust.js';
import { resolveTrustedSystem32Exe } from './remote/win-security.js';
import { assertWindowsTrustedParentDir } from './windows-coord-parent.js';

/**
 * @typedef {{ rawPath: string, path: string, dev: bigint, ino: bigint }} AncestorIdentity
 * @typedef {{ existed: false, nearestAncestor: AncestorIdentity | null } | { existed: true, dev: bigint, ino: bigint, hasManifest: boolean }} DestSnapshot
 * @typedef {{ canonicalDest: string, anchorPath: string, anchorDev: bigint, anchorIno: bigint }} DestPin
 * @typedef {{
 *   stageDir: string,
 *   stageDev: bigint,
 *   stageIno: bigint,
 *   finalDest: string,
 *   destExisted: boolean,
 *   published: boolean,
 *   releaseCoordLock: (() => void) | null,
 *   releaseSiblingLock: (() => void) | null,
 *   releaseInnerLock: (() => void) | null,
 * }} AuditedExportStage
 */

const MACOS_ACL_INDEX_RE = /^\s*\d+:\s+(.+)$/;
const MACOS_ACL_ENTRY_RE = /^(.+?)\s+(?:inherited\s+)?(allow|deny)\s+(.+)$/i;
const MACOS_ACL_WRITE_RIGHT_RE =
  /\b(?:write|delete|delete_child|add_file|add_subdirectory|append|chown|writesecurity|writeattr|writeextattr)\b/i;

const isParentEscape = (r) => r === '..' || r.startsWith(`..${path.sep}`);
const errCode = (err, fallback = 'EIO') => /** @type {any} */ (err)?.code || fallback;
const errMsg = (err) => /** @type {any} */ (err)?.message || String(err);

function releaseQuietly(fn) {
  if (!fn) return;
  try {
    fn();
  } catch {
    // Best-effort lock release during cleanup/rollback.
  }
}

function isHmExportManifestDir(dirPath) {
  const manifestPath = path.join(dirPath, 'manifest.json');
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(manifestPath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return false;
    const parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
    const exp = parsed && typeof parsed === 'object' ? parsed.export : null;
    return Boolean(
      exp &&
        typeof exp === 'object' &&
        Number.isInteger(exp.formatVersion) &&
        typeof exp.redacted === 'boolean' &&
        Array.isArray(exp.files)
    );
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort descriptor close.
      }
    }
  }
}

function checkNoAncestorExportBundle(dirPath) {
  let cur = path.resolve(dirPath);
  while (true) {
    if (isHmExportManifestDir(cur)) {
      return {
        ok: /** @type {const} */ (false),
        code: 'ECONFLICT',
        error: `Refused to write export inside an existing backup export bundle at ${cur}`,
      };
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { ok: /** @type {const} */ (true) };
}

function resolveUserExportCoordLockPath() {
  let homeDir = '';
  try {
    homeDir = os.userInfo().homedir;
  } catch {
    homeDir = os.homedir();
  }
  const uid = !IS_WIN && typeof process.getuid === 'function' ? process.getuid() : null;
  for (const parent of coordParentCandidates(homeDir, true)) {
    const coordDir = path.join(parent, CACHE_COORD_DIR_NAME);
    try {
      fs.mkdirSync(coordDir, { mode: 0o700 });
    } catch (err) {
      if (errCode(err, '') !== 'EEXIST') continue;
    }
    try {
      const lst = fs.lstatSync(coordDir);
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
      if (uid !== null && (lst.uid !== uid || (lst.mode & 0o077) !== 0)) continue;
      return path.join(fs.realpathSync(coordDir), 'backup-export.lock');
    } catch {
      continue;
    }
  }
  return null;
}

function acquireUserExportCoordLock() {
  const lockPath = resolveUserExportCoordLockPath();
  if (!lockPath) {
    return {
      ok: /** @type {const} */ (false),
      code: 'EACCES',
      error: 'Could not acquire trusted per-user export coordination lock',
    };
  }
  try {
    const release = acquireWriterLock(lockPath, { requireDeadOwner: true });
    if (!release) {
      return { ok: /** @type {const} */ (false), code: 'ECONFLICT', error: 'Another backup export is in progress; retry shortly' };
    }
    return { ok: /** @type {const} */ (true), release };
  } catch (err) {
    return { ok: /** @type {const} */ (false), code: errCode(err), error: errMsg(err) };
  }
}

/**
 * Reject a direct/plaintext export whose planned subdirectories overlap an existing nested hm export bundle.
 *
 * @param {string} realDest
 * @param {Array<{ relPath: string }> | undefined} plan
 * @returns {{ ok: true } | { ok: false, code: string, error: string }}
 */
export function checkNoNestedExportBundles(realDest, plan) {
  if (!Array.isArray(plan) || plan.length === 0) return { ok: true };
  const checked = new Set();
  for (const item of plan) {
    const segs = path.dirname(item.relPath).split(path.sep).filter((s) => s && s !== '.');
    let cur = realDest;
    for (const seg of segs) {
      cur = path.join(cur, seg);
      if (checked.has(cur)) continue;
      checked.add(cur);
      try {
        const lst = fs.lstatSync(cur);
        if (!lst.isSymbolicLink() && lst.isDirectory() && isHmExportManifestDir(cur)) {
          return { ok: false, code: 'ECONFLICT', error: `Refused to write inside an existing backup export bundle at ${cur}` };
        }
      } catch (err) {
        if (errCode(err, '') === 'ENOENT') break;
      }
    }
  }
  return { ok: true };
}

/**
 * Compute the external sibling lock path beside `finalDest` in its parent directory.
 *
 * @param {string} finalDest
 * @returns {string}
 */
export function getSiblingExportLockPath(finalDest) {
  const parent = path.dirname(finalDest);
  const base = IS_WIN ? path.basename(finalDest).toLowerCase() : path.basename(finalDest);
  const tag = crypto.createHash('sha256').update(base).digest('hex').slice(0, 16);
  return path.join(parent, `.hm-export-${tag}.lock`);
}

function assertMacOsParentAcls(realParent, posixOps = {}) {
  const dirs = [];
  let cur = path.resolve(realParent);
  while (true) {
    dirs.unshift(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const run = posixOps.spawnSync || spawnSync;
  const lsRes = run('/bin/ls', ['-lde', '--', ...dirs], { encoding: 'utf8', shell: false, timeout: 5000 });
  if (lsRes.error || lsRes.status !== 0) {
    throw Object.assign(new Error(`Could not inspect macOS ACLs for export staging parent "${realParent}".`), { code: 'EACCES' });
  }
  let selfUser = '';
  try {
    selfUser = posixOps.username || os.userInfo().username || '';
  } catch {
    selfUser = '';
  }
  const selfPrincipals = new Set(['user:root', ...(selfUser ? [`user:${selfUser}`] : [])]);
  for (const line of String(lsRes.stdout || '').split(/\r?\n/)) {
    const idxMatch = MACOS_ACL_INDEX_RE.exec(line);
    if (!idxMatch) continue;
    const entryMatch = MACOS_ACL_ENTRY_RE.exec(idxMatch[1].trim());
    if (!entryMatch) {
      throw Object.assign(new Error(`Unrecognized macOS ACL entry on export staging parent "${realParent}".`), { code: 'EACCES' });
    }
    const [, rawPrincipal, kind, rights] = entryMatch;
    if (kind.toLowerCase() !== 'allow' || selfPrincipals.has(rawPrincipal.trim())) continue;
    if (MACOS_ACL_WRITE_RIGHT_RE.test(rights)) {
      throw Object.assign(
        new Error(`Export destination parent chain has a macOS ACL granting untrusted write/replace access (${rawPrincipal.trim()}).`),
        { code: 'EACCES' }
      );
    }
  }
}

function stripAndVerifyMacOsStageAcl(stageDir, posixOps = {}) {
  const resolved = path.resolve(stageDir);
  if (!resolved.startsWith('/')) {
    throw Object.assign(new Error(`Unexpected non-absolute macOS staging path: ${resolved}`), { code: 'EACCES' });
  }
  const run = posixOps.spawnSync || spawnSync;
  const clearRes = run('/bin/chmod', ['-N', resolved], { encoding: 'utf8', shell: false, timeout: 5000 });
  if (clearRes.error || clearRes.status !== 0) {
    throw Object.assign(new Error(`Failed to clear inherited macOS ACLs on export staging directory "${resolved}".`), { code: 'EACCES' });
  }
  const lsRes = run('/bin/ls', ['-lde', '--', resolved], { encoding: 'utf8', shell: false, timeout: 5000 });
  if (lsRes.error || lsRes.status !== 0) {
    throw Object.assign(new Error(`Failed to verify macOS ACLs on export staging directory "${resolved}".`), { code: 'EACCES' });
  }
  for (const line of String(lsRes.stdout || '').split(/\r?\n/)) {
    if (MACOS_ACL_INDEX_RE.test(line)) {
      throw Object.assign(new Error(`Export staging directory retained an inherited macOS ACL after cleanup: ${resolved}`), { code: 'EACCES' });
    }
  }
}

/**
 * Verify that `realParent` and all ancestors prevent untrusted replacement (POSIX mode/ownership +
 * macOS extended ACLs; Windows owner SIDs + DACL checks). Returns the Windows SID or `null`.
 *
 * @param {string} realParent
 * @param {Record<string, any>} [winOps]
 * @param {Record<string, any>} [posixOps]
 * @returns {string | null}
 */
export function assertTrustedStagingParent(realParent, winOps, posixOps) {
  if (IS_WIN || winOps) return assertWindowsTrustedParentDir(realParent, winOps);
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (!isTrustedPathChain(realParent, uid)) {
    throw Object.assign(new Error(`Export destination parent directory allows untrusted replacement: ${realParent}`), { code: 'EACCES' });
  }
  if (process.platform === 'darwin' || posixOps) assertMacOsParentAcls(realParent, posixOps);
  return null;
}

function enforceWindowsOwnerOnlyDirAcl(dirPath, selfSid, winOps = {}) {
  const resolved = path.resolve(dirPath);
  const run = winOps.spawnSync || spawnSync;
  const icaclsExe = resolveTrustedSystem32Exe('icacls.exe', winOps);
  for (const args of [
    [resolved, '/reset'],
    [resolved, '/inheritance:r', '/grant:r', `*${selfSid}:(OI)(CI)F`],
  ]) {
    const res = run(icaclsExe, args, { encoding: 'utf8', shell: false, windowsHide: true, timeout: 5000 });
    if (res.error || res.status !== 0) {
      throw new Error(
        `Failed to restrict Windows ACL on export staging directory "${resolved}": ${(res.stderr || res.stdout || res.error?.message || '').trim()}`
      );
    }
  }
}

function makePrivateStageDir(parentDir, selfSid, winOps, posixOps) {
  const stageDir = fs.mkdtempSync(path.join(parentDir, '.hm-export-stage-'));
  const st = fs.lstatSync(stageDir, { bigint: true });
  try {
    if (IS_WIN || winOps) {
      const sid = selfSid || assertTrustedStagingParent(parentDir, winOps);
      enforceWindowsOwnerOnlyDirAcl(stageDir, sid, winOps);
    } else {
      fs.chmodSync(stageDir, 0o700);
      if (process.platform === 'darwin' || posixOps) stripAndVerifyMacOsStageAcl(stageDir, posixOps);
    }
    const post = fs.lstatSync(stageDir, { bigint: true });
    if (post.isSymbolicLink() || !post.isDirectory() || post.dev !== st.dev || post.ino !== st.ino) {
      throw Object.assign(new Error('Export staging directory was replaced during setup'), { code: 'EACCES' });
    }
    if (!IS_WIN && !winOps) {
      const uid = typeof process.getuid === 'function' ? process.getuid() : null;
      if ((uid !== null && Number(post.uid) !== uid) || (Number(post.mode) & 0o077) !== 0) {
        throw Object.assign(new Error(`Export staging directory could not be restricted to owner-only permissions (0700): ${stageDir}`), { code: 'EACCES' });
      }
    }
    return { stageDir, stageDev: post.dev, stageIno: post.ino };
  } catch (err) {
    try {
      const cur = fs.lstatSync(stageDir, { bigint: true });
      if (!cur.isSymbolicLink() && cur.isDirectory() && cur.dev === st.dev && cur.ino === st.ino) fs.rmdirSync(stageDir);
    } catch {
      // Best-effort non-recursive removal of the original empty staging directory.
    }
    throw err;
  }
}

function findNearestExistingAncestor(absPath) {
  let prev = absPath;
  let cur = path.dirname(absPath);
  while (cur && cur !== prev) {
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isDirectory() || lst.isSymbolicLink()) {
        const realCur = fs.realpathSync(cur);
        const st = fs.lstatSync(realCur, { bigint: true });
        if (st.isDirectory()) return { rawPath: cur, path: realCur, dev: st.dev, ino: st.ino };
      }
      return null;
    } catch (err) {
      if (errCode(err, '') !== 'ENOENT') return null;
      prev = cur;
      cur = path.dirname(cur);
    }
  }
  return null;
}

function verifyAncestorsUnchanged(baseline, absDest) {
  if (baseline.existed !== false || !baseline.nearestAncestor) return { ok: /** @type {const} */ (true) };
  const ancRoot = baseline.nearestAncestor.path;
  try {
    if (fs.realpathSync(baseline.nearestAncestor.rawPath) !== ancRoot) {
      return { ok: /** @type {const} */ (false), code: 'ECONFLICT', error: 'Export destination ancestor symlink changed while waiting for lock; re-run export' };
    }
    const curAnc = fs.lstatSync(ancRoot, { bigint: true });
    if (curAnc.isSymbolicLink() || !curAnc.isDirectory() || curAnc.dev !== baseline.nearestAncestor.dev || curAnc.ino !== baseline.nearestAncestor.ino) {
      return { ok: /** @type {const} */ (false), code: 'ECONFLICT', error: 'Export destination ancestor was replaced by another export while waiting; re-run export' };
    }
  } catch {
    return { ok: /** @type {const} */ (false), code: 'ECONFLICT', error: 'Export destination ancestor changed while waiting for lock; re-run export' };
  }
  const destParent = path.dirname(absDest);
  let resolvedAncTarget = destParent;
  const rawRel = path.relative(ancRoot, destParent);
  if (isParentEscape(rawRel) || path.isAbsolute(rawRel)) {
    let probe = destParent;
    const tailSegs = [];
    while (probe && probe !== path.dirname(probe)) {
      try {
        const rp = fs.realpathSync(probe);
        resolvedAncTarget = tailSegs.length > 0 ? path.join(rp, ...tailSegs) : rp;
        break;
      } catch {
        tailSegs.unshift(path.basename(probe));
        probe = path.dirname(probe);
      }
    }
  }
  const rel = path.relative(ancRoot, resolvedAncTarget);
  if (isParentEscape(rel) || path.isAbsolute(rel)) {
    return { ok: /** @type {const} */ (false), code: 'ECONFLICT', error: 'Export destination moved outside its original ancestor while waiting for lock; re-run export' };
  }
  const ancBundleCheck = checkNoAncestorExportBundle(ancRoot);
  if (ancBundleCheck.ok === false) return ancBundleCheck;
  if (!rel || rel === '.') return { ok: /** @type {const} */ (true) };
  let cur = ancRoot;
  for (const seg of rel.split(path.sep)) {
    if (!seg || seg === '.') continue;
    cur = path.join(cur, seg);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: /** @type {const} */ (false), code: 'EACCES', error: `Export destination ancestor is not a directory: ${cur}` };
      }
      if (isHmExportManifestDir(cur)) {
        return { ok: /** @type {const} */ (false), code: 'ECONFLICT', error: 'An export bundle was published at an ancestor of the destination while waiting; re-run export' };
      }
    } catch (err) {
      if (errCode(err, '') === 'ENOENT') break;
      return { ok: /** @type {const} */ (false), code: errCode(err), error: errMsg(err) };
    }
  }
  return { ok: /** @type {const} */ (true) };
}

function verifyExpectedDestPin(finalDest, realParent, expectedDestPin) {
  if (!expectedDestPin) return { ok: /** @type {const} */ (true) };
  if (finalDest !== expectedDestPin.canonicalDest) {
    return { ok: /** @type {const} */ (false), code: 'ESTALE', error: 'Export destination changed while leak audit or confirmation was pending; re-run export' };
  }
  try {
    const ancSt = fs.lstatSync(expectedDestPin.anchorPath, { bigint: true });
    if (ancSt.isSymbolicLink() || !ancSt.isDirectory() || ancSt.dev !== expectedDestPin.anchorDev || ancSt.ino !== expectedDestPin.anchorIno) {
      return { ok: /** @type {const} */ (false), code: 'ESTALE', error: 'Export destination parent changed while leak audit or confirmation was pending; re-run export' };
    }
  } catch {
    return { ok: /** @type {const} */ (false), code: 'ESTALE', error: 'Export destination parent is no longer valid after confirmation; re-run export' };
  }
  const rel = path.relative(expectedDestPin.anchorPath, realParent);
  if (isParentEscape(rel) || path.isAbsolute(rel)) {
    return { ok: /** @type {const} */ (false), code: 'ESTALE', error: 'Export destination parent moved outside the audited anchor; re-run export' };
  }
  return { ok: /** @type {const} */ (true) };
}

/**
 * Capture the destination's pre-lock identity or absence (plus nearest existing ancestor) BEFORE
 * waiting for the backup store lock, rejecting symlinks or non-directories immediately.
 *
 * @param {string} absDest
 * @returns {{ ok: true, snapshot: DestSnapshot } | { ok: false, code: string, error: string }}
 */
export function captureDestSnapshot(absDest) {
  try {
    const lst = fs.lstatSync(absDest);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ok: false, code: 'EACCES', error: 'Export destination must be a non-symlink directory' };
    }
    const realDest = fs.realpathSync(absDest);
    const st = fs.lstatSync(realDest, { bigint: true });
    return {
      ok: true,
      snapshot: { existed: true, dev: st.dev, ino: st.ino, hasManifest: fs.existsSync(path.join(realDest, 'manifest.json')) },
    };
  } catch (err) {
    if (errCode(err, '') === 'ENOENT') {
      return { ok: true, snapshot: { existed: false, nearestAncestor: findNearestExistingAncestor(absDest) } };
    }
    return { ok: false, code: errCode(err), error: errMsg(err) };
  }
}

function resolveAuditedDestParent(absDest, expectedDestPin) {
  let lst = null;
  try {
    lst = fs.lstatSync(absDest);
  } catch (err) {
    if (errCode(err, '') !== 'ENOENT') return { ok: /** @type {const} */ (false), code: errCode(err), error: errMsg(err) };
  }
  if (lst) {
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ok: /** @type {const} */ (false), code: 'EACCES', error: 'Export destination must be a non-symlink directory' };
    }
    const finalDest = fs.realpathSync(absDest);
    return { ok: /** @type {const} */ (true), finalDest, realParent: path.dirname(finalDest) };
  }
  try {
    let parentDir = path.dirname(absDest);
    if (expectedDestPin) {
      const anc = findNearestExistingAncestor(absDest);
      if (!anc) return { ok: /** @type {const} */ (false), code: 'ESTALE', error: 'Export destination parent is no longer valid after confirmation; re-run export' };
      const tailRel = path.relative(anc.rawPath, absDest);
      const projectedDest = tailRel ? path.join(anc.path, tailRel) : anc.path;
      const relToAnchor = path.relative(expectedDestPin.anchorPath, anc.path);
      if (projectedDest !== expectedDestPin.canonicalDest || isParentEscape(relToAnchor) || path.isAbsolute(relToAnchor)) {
        return { ok: /** @type {const} */ (false), code: 'ESTALE', error: 'Export destination changed while leak audit or confirmation was pending; re-run export' };
      }
      const pinAnc = verifyExpectedDestPin(projectedDest, anc.path, expectedDestPin);
      if (pinAnc.ok === false) return pinAnc;
      parentDir = path.dirname(expectedDestPin.canonicalDest);
    }
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    const realParent = fs.realpathSync(parentDir);
    if (!fs.statSync(realParent).isDirectory()) {
      return { ok: /** @type {const} */ (false), code: 'ENOTDIR', error: `Export destination parent is not a directory: ${parentDir}` };
    }
    return { ok: /** @type {const} */ (true), finalDest: path.join(realParent, path.basename(absDest)), realParent };
  } catch (err) {
    return { ok: /** @type {const} */ (false), code: errCode(err), error: errMsg(err) };
  }
}

/**
 * Prepare a private 0700 / owner-only-ACL staging directory beside `absDest` for an audited redacted
 * export, holding both the per-user export coordination lock and external sibling lock through publication.
 *
 * @param {string} absDest
 * @param {{ winOps?: Record<string, any>, posixOps?: Record<string, any>, expectedDestPin?: DestPin | null }} [opts]
 * @returns {{ ok: true, stage: AuditedExportStage } | { ok: false, code: string, error: string }}
 * @feature backup-store
 * @boundary Validates an audited export destination and parent owner/ACL trust chain under an external sibling lock and creates an isolated 0700/ACL-restricted sibling staging directory on the same filesystem.
 */
export function prepareAuditedExportStaging(absDest, opts = {}) {
  const resolved = resolveAuditedDestParent(absDest, opts.expectedDestPin);
  if (resolved.ok === false) return resolved;
  const { finalDest, realParent } = resolved;
  let destExisted;

  const pinCheck = verifyExpectedDestPin(finalDest, realParent, opts.expectedDestPin);
  if (pinCheck.ok === false) return pinCheck;

  let selfSid = null;
  try {
    selfSid = assertTrustedStagingParent(realParent, opts.winOps, opts.posixOps);
  } catch (trustErr) {
    return { ok: false, code: errCode(trustErr, 'EACCES'), error: errMsg(trustErr) };
  }

  const coordRes = acquireUserExportCoordLock();
  if (coordRes.ok === false) return coordRes;
  const releaseCoordLock = coordRes.release;

  let releaseSiblingLock = null;
  let releaseInnerLock = null;
  let handedOff = false;
  try {
    releaseSiblingLock = acquireWriterLock(getSiblingExportLockPath(finalDest), { requireDeadOwner: true });
    if (!releaseSiblingLock) return { ok: false, code: 'ECONFLICT', error: 'Export destination is locked by another export' };
    let lockedLst = null;
    try {
      lockedLst = fs.lstatSync(finalDest);
    } catch (err) {
      if (errCode(err, '') !== 'ENOENT') throw err;
    }
    if (lockedLst) {
      if (lockedLst.isSymbolicLink() || !lockedLst.isDirectory()) {
        return { ok: false, code: 'EACCES', error: 'Export destination must be a non-symlink directory' };
      }
      destExisted = true;
      releaseInnerLock = acquireWriterLock(path.join(finalDest, '.hm-export.lock'), { requireDeadOwner: true });
      if (!releaseInnerLock) return { ok: false, code: 'ECONFLICT', error: 'Export destination is locked by another export' };
      if (fs.readdirSync(finalDest).some((n) => n !== '.hm-export.lock')) {
        return { ok: false, code: 'ENOTEMPTY', error: 'Export destination directory must be empty for an audited redacted export' };
      }
    } else {
      destExisted = false;
    }
    const created = makePrivateStageDir(realParent, selfSid, opts.winOps, opts.posixOps);
    handedOff = true;
    return {
      ok: true,
      stage: {
        stageDir: created.stageDir,
        stageDev: created.stageDev,
        stageIno: created.stageIno,
        finalDest,
        destExisted,
        published: false,
        releaseCoordLock,
        releaseSiblingLock,
        releaseInnerLock,
      },
    };
  } catch (err) {
    return { ok: false, code: errCode(err), error: errMsg(err) };
  } finally {
    if (!handedOff) {
      releaseQuietly(releaseInnerLock);
      releaseQuietly(releaseSiblingLock);
      releaseQuietly(releaseCoordLock);
    }
  }
}

/**
 * Atomically publish the staged audited bundle into `stage.finalDest`.
 * Reports `recoveryPath` if Windows rollback fails to restore a moved-aside destination directory.
 *
 * @param {AuditedExportStage} stage
 * @returns {{ ok: true, destDir: string } | { ok: false, code: string, error: string, recoveryPath?: string }}
 */
export function publishAuditedExportStaging(stage) {
  if (stage.releaseInnerLock) {
    const rel = stage.releaseInnerLock;
    stage.releaseInnerLock = null;
    rel();
  }
  let winBackupDir = null;
  let winMovedAside = false;
  try {
    const stageSt = fs.lstatSync(stage.stageDir, { bigint: true });
    if (stageSt.isSymbolicLink() || !stageSt.isDirectory() || stageSt.dev !== stage.stageDev || stageSt.ino !== stage.stageIno) {
      return { ok: false, code: 'EACCES', error: 'Export staging directory was replaced before publication' };
    }
    if (IS_WIN && stage.destExisted) {
      const postLst = fs.lstatSync(stage.finalDest);
      if (postLst.isSymbolicLink() || !postLst.isDirectory()) {
        return { ok: false, code: 'EACCES', error: 'Export destination must be a non-symlink directory' };
      }
      winBackupDir = `${stage.stageDir}.orig`;
      fs.renameSync(stage.finalDest, winBackupDir);
      winMovedAside = true;
      if (fs.readdirSync(winBackupDir).length > 0) {
        try {
          fs.renameSync(winBackupDir, stage.finalDest);
        } catch (rbErr) {
          return {
            ok: false,
            code: 'ENOTEMPTY',
            error: `Export destination directory was not empty and rollback failed (${errCode(rbErr)}); original directory retained at ${winBackupDir}`,
            recoveryPath: winBackupDir,
          };
        }
        return { ok: false, code: 'ENOTEMPTY', error: 'Export destination directory must be empty for an audited redacted export' };
      }
    }
    fs.renameSync(stage.stageDir, stage.finalDest);
    stage.published = true;
    if (winMovedAside && winBackupDir) {
      try {
        fs.rmdirSync(winBackupDir);
      } catch {
        // Best-effort cleanup of empty original dir after successful Windows publication.
      }
    }
    return { ok: true, destDir: fs.realpathSync(stage.finalDest) };
  } catch (err) {
    let retainedRecoveryPath = null;
    if (winMovedAside && winBackupDir) {
      try {
        fs.renameSync(winBackupDir, stage.finalDest);
      } catch {
        retainedRecoveryPath = winBackupDir;
      }
    }
    const suffix = retainedRecoveryPath ? `; original directory retained at ${retainedRecoveryPath}` : '';
    const extra = retainedRecoveryPath ? { recoveryPath: retainedRecoveryPath } : {};
    const code = errCode(err, '');
    if (code === 'ENOTEMPTY') {
      return { ok: false, code: 'ENOTEMPTY', error: `Export destination directory must be empty for an audited redacted export${suffix}`, ...extra };
    }
    if (code === 'EEXIST' || (IS_WIN && (code === 'EPERM' || code === 'EACCES'))) {
      let destNonEmpty = false;
      try {
        const destLst = fs.lstatSync(stage.finalDest);
        if (destLst.isDirectory() && !destLst.isSymbolicLink()) destNonEmpty = fs.readdirSync(stage.finalDest).length > 0;
      } catch {
        // Preserve original error if destination cannot be inspected.
      }
      if (destNonEmpty) {
        return { ok: false, code: 'ENOTEMPTY', error: `Export destination directory must be empty for an audited redacted export${suffix}`, ...extra };
      }
    }
    if (code === 'ENOTDIR') {
      return { ok: false, code: 'EACCES', error: `Export destination must be a non-symlink directory${suffix}`, ...extra };
    }
    return { ok: false, code: code || 'EIO', error: `${errMsg(err)}${suffix}`, ...extra };
  }
}

function acquireDirectSiblingLock(siblingLockPath, destAlreadyExists) {
  const preState = inspectWriterLock(siblingLockPath, { requireDeadOwner: true });
  if (preState === 'invalid') return { ok: /** @type {const} */ (false), code: 'EACCES', error: 'Export destination sibling lock entry is invalid' };
  if (destAlreadyExists && preState === 'absent') {
    try {
      fs.accessSync(path.dirname(siblingLockPath), fs.constants.W_OK);
    } catch {
      return { ok: /** @type {const} */ (true), release: null };
    }
  }
  try {
    const release = acquireWriterLock(siblingLockPath, { requireDeadOwner: true });
    if (release) return { ok: /** @type {const} */ (true), release };
    if (destAlreadyExists && inspectWriterLock(siblingLockPath, { requireDeadOwner: true }) === 'absent') {
      return { ok: /** @type {const} */ (true), release: null };
    }
    return { ok: /** @type {const} */ (false), code: 'ECONFLICT', error: 'Export destination is locked by another export' };
  } catch (sibErr) {
    const code = errCode(sibErr, '');
    if (destAlreadyExists && (code === 'EACCES' || code === 'EROFS' || code === 'EPERM')) {
      return { ok: /** @type {const} */ (true), release: null };
    }
    return { ok: /** @type {const} */ (false), code: code || 'EIO', error: errMsg(sibErr) };
  }
}

/**
 * Prepare either an isolated private staging directory (audited export) or a locked direct destination
 * directory (unredacted/unaudited export), rejecting overlapping export bundles and replaced ancestors.
 *
 * @param {string} absDest
 * @param {{ requireEmptyDest?: boolean, redact?: boolean, initialDestSnapshot?: DestSnapshot, expectedDestPin?: DestPin | null, plan?: Array<{ relPath: string }>, winOps?: Record<string, any>, posixOps?: Record<string, any> }} [opts]
 * @returns {{ ok: true, writeRoot: string, finalDest: string, stage: AuditedExportStage | null, releaseDestLock: (() => void) | null } | { ok: false, code: string, error: string }}
 */
export function prepareExportDestination(absDest, { requireEmptyDest = false, redact = false, initialDestSnapshot, expectedDestPin, plan, winOps, posixOps } = {}) {
  if (requireEmptyDest) {
    const staged = prepareAuditedExportStaging(absDest, { winOps, posixOps, expectedDestPin });
    if (staged.ok === false) return staged;
    return { ok: true, writeRoot: staged.stage.stageDir, finalDest: staged.stage.finalDest, stage: staged.stage, releaseDestLock: null };
  }
  const preSnapRes = initialDestSnapshot
    ? { ok: /** @type {const} */ (true), snapshot: initialDestSnapshot }
    : captureDestSnapshot(absDest);
  if (preSnapRes.ok === false) return preSnapRes;
  const baseline = preSnapRes.snapshot;

  const coordRes = acquireUserExportCoordLock();
  if (coordRes.ok === false) return coordRes;
  const releaseCoordLock = coordRes.release;

  let releaseSiblingLock = null;
  let releaseInnerLock = null;
  let handedOff = false;
  try {
    const ancPre = verifyAncestorsUnchanged(baseline, absDest);
    if (ancPre.ok === false) return ancPre;

    let finalDest = '';
    let destExistsBeforeLock = false;
    try {
      const lst = fs.lstatSync(absDest);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        return { ok: false, code: 'EACCES', error: 'Export destination must be a non-symlink directory' };
      }
      finalDest = fs.realpathSync(absDest);
      destExistsBeforeLock = true;
      if (redact && fs.readdirSync(finalDest).some((n) => n !== '.hm-export.lock')) {
        return {
          ok: false,
          code: 'EEXIST',
          error: 'Refused redacted export into non-empty directory; choose an empty or new destination directory so no unredacted files remain.',
        };
      }
      const existingAncCheck = checkNoAncestorExportBundle(path.dirname(finalDest));
      if (existingAncCheck.ok === false) return existingAncCheck;
    } catch (err) {
      if (errCode(err, '') !== 'ENOENT') return { ok: false, code: errCode(err), error: errMsg(err) };
      const existingAnc = findNearestExistingAncestor(absDest);
      if (existingAnc) {
        const existingAncCheck = checkNoAncestorExportBundle(existingAnc.path);
        if (existingAncCheck.ok === false) return existingAncCheck;
      }
      const parentDir = path.dirname(absDest);
      fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      const realParent = fs.realpathSync(parentDir);
      if (!fs.statSync(realParent).isDirectory()) {
        return { ok: false, code: 'ENOTDIR', error: `Export destination parent is not a directory: ${parentDir}` };
      }
      finalDest = path.join(realParent, path.basename(absDest));
    }

    const sibLockRes = acquireDirectSiblingLock(getSiblingExportLockPath(finalDest), destExistsBeforeLock);
    if (sibLockRes.ok === false) return sibLockRes;
    releaseSiblingLock = sibLockRes.release;

    const ancPost = verifyAncestorsUnchanged(baseline, absDest);
    if (ancPost.ok === false) return ancPost;

    try {
      fs.mkdirSync(finalDest, { recursive: false, mode: 0o700 });
    } catch (mkErr) {
      if (errCode(mkErr, '') !== 'EEXIST') throw mkErr;
    }
    const destPost = fs.lstatSync(finalDest);
    if (destPost.isSymbolicLink() || !destPost.isDirectory()) {
      return { ok: false, code: 'EACCES', error: 'Export destination must be a non-symlink directory' };
    }
    const realDest = fs.realpathSync(finalDest);
    const preInnerId = fs.lstatSync(realDest, { bigint: true });
    const preInnerHasManifest = fs.existsSync(path.join(realDest, 'manifest.json'));

    releaseInnerLock = acquireWriterLock(path.join(realDest, '.hm-export.lock'), { requireDeadOwner: true });
    if (!releaseInnerLock) return { ok: false, code: 'ECONFLICT', error: 'Export destination is locked by another export' };

    const postId = fs.lstatSync(realDest, { bigint: true });
    const postHasManifest = fs.existsSync(path.join(realDest, 'manifest.json'));
    const replacedSincePreInner =
      postId.isSymbolicLink() || !postId.isDirectory() || postId.dev !== preInnerId.dev || postId.ino !== preInnerId.ino || (!preInnerHasManifest && postHasManifest);
    const replacedSinceStoreWait = baseline.existed
      ? postId.dev !== baseline.dev || postId.ino !== baseline.ino || (!baseline.hasManifest && postHasManifest)
      : postHasManifest;
    if (replacedSincePreInner || replacedSinceStoreWait) {
      return { ok: false, code: 'ECONFLICT', error: 'Export destination was replaced by another export while waiting for lock; re-run export' };
    }
    if (redact && fs.readdirSync(realDest).some((n) => n !== '.hm-export.lock')) {
      return {
        ok: false,
        code: 'EEXIST',
        error: 'Refused redacted export into non-empty directory; choose an empty or new destination directory so no unredacted files remain.',
      };
    }
    const nestedCheck = checkNoNestedExportBundles(realDest, plan);
    if (nestedCheck.ok === false) return nestedCheck;

    handedOff = true;
    const releaseAll = () => {
      releaseQuietly(releaseInnerLock);
      releaseQuietly(releaseSiblingLock);
      releaseQuietly(releaseCoordLock);
    };
    return { ok: true, writeRoot: realDest, finalDest: realDest, stage: null, releaseDestLock: releaseAll };
  } catch (err) {
    return { ok: false, code: errCode(err), error: errMsg(err) };
  } finally {
    if (!handedOff) {
      releaseQuietly(releaseInnerLock);
      releaseQuietly(releaseSiblingLock);
      releaseQuietly(releaseCoordLock);
    }
  }
}

/**
 * Release all still-held locks and remove an unpublished staging directory after verifying its identity.
 *
 * @param {AuditedExportStage | null | undefined} stage
 */
export function cleanupAuditedExportStaging(stage) {
  if (!stage) return;
  const inner = stage.releaseInnerLock;
  stage.releaseInnerLock = null;
  releaseQuietly(inner);
  if (!stage.published) {
    try {
      const cur = fs.lstatSync(stage.stageDir, { bigint: true });
      if (!cur.isSymbolicLink() && cur.isDirectory() && cur.dev === stage.stageDev && cur.ino === stage.stageIno) {
        fs.rmSync(stage.stageDir, { recursive: true, force: true });
      }
    } catch {
      // Stage directory was already removed or cannot be inspected.
    }
  }
  const sib = stage.releaseSiblingLock;
  stage.releaseSiblingLock = null;
  releaseQuietly(sib);
  const coord = stage.releaseCoordLock;
  stage.releaseCoordLock = null;
  releaseQuietly(coord);
}

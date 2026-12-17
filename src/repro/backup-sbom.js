// @ts-check
// Backup snapshot SBOM sidecar attachment (`<storeDir>/sboms/<snapshotId>/bom.cdx.json`) (#1070).
// Kept out of `snapshots/*.json` so existing snapshot manifest scanners and retention tests are unaffected.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { classifyDirentSync } from '../dirent-kind.js';
import { isPathInsideDir, writeFileAtomic } from '../fs-safe.js';
import { validateAncestorsNoSymlinkEscape } from '../backup-export-helpers.js';
import { getLocalSbomPaths, readLocalSbomFile } from './auto-sbom.js';
import { scanForSurvivingSecrets } from './redact.js';

export const BACKUP_SBOM_FILENAME = 'bom.cdx.json';
// Matches `SNAPSHOT_ID_RE` in `src/backup.js` strictly so prune/GC never touches unrelated folders.
const SNAPSHOT_ID_SAFE_RE = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6,12}$/;

/**
 * Resolve `<storeDir>/sboms/<snapshotId>/bom.cdx.json` safely.
 *
 * @param {string} storeDir
 * @param {string} snapshotId
 * @returns {string | null}
 */
export function getBackupSnapshotSbomPath(storeDir, snapshotId) {
  if (typeof storeDir !== 'string' || !storeDir || typeof snapshotId !== 'string' || !SNAPSHOT_ID_SAFE_RE.test(snapshotId)) {
    return null;
  }
  const absStore = path.resolve(storeDir);
  const candidate = path.resolve(absStore, 'sboms', snapshotId, BACKUP_SBOM_FILENAME);
  if (!isPathInsideDir(candidate, absStore)) return null;
  return candidate;
}

/**
 * Read the redacted SBOM source payload to attach to a newly created backup snapshot,
 * if one is available on disk (`<configDir>/sbom.cdx.json`) or supplied explicitly via `opts`.
 * Returns `null` when absent, opting out, or failing secret hygiene checks.
 *
 * @param {{
 *   attachSbom?: boolean,
 *   sbomPath?: string,
 *   sbomJson?: string,
 *   configDir?: string,
 *   env?: Record<string, string | undefined>,
 * }} [opts]
 * @returns {{ raw: string, sha256: string, sizeBytes: number } | null}
 */
export function resolveAttachableBackupSbom(opts = {}) {
  if (opts.attachSbom === false) return null;
  let raw = '';
  if (typeof opts.sbomJson === 'string' && opts.sbomJson.trim()) {
    try {
      const parsed = JSON.parse(opts.sbomJson);
      if (!parsed || typeof parsed !== 'object' || parsed.bomFormat !== 'CycloneDX') return null;
      raw = opts.sbomJson.endsWith('\n') ? opts.sbomJson : `${opts.sbomJson}\n`;
    } catch {
      return null;
    }
  } else {
    const sbomPath =
      typeof opts.sbomPath === 'string' && opts.sbomPath.trim()
        ? path.resolve(opts.sbomPath.trim())
        : getLocalSbomPaths({ configDir: opts.configDir, env: opts.env }).currentPath;
    const loaded = readLocalSbomFile(sbomPath);
    if (!loaded.ok) return null;
    raw = loaded.raw;
  }

  const secretCheck = scanForSurvivingSecrets(raw, { label: BACKUP_SBOM_FILENAME });
  if (!secretCheck.ok) return null;
  const buf = Buffer.from(raw, 'utf8');
  return {
    raw,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    sizeBytes: buf.length,
  };
}

/**
 * Verify `storeDir` and its `sboms/` subtree are real, non-symlink directories contained within `storeDir`.
 *
 * @param {string} storeDir
 * @param {{ mustExist?: boolean }} [opts]
 * @returns {{ ok: true, realStore: string, sbomsRoot: string } | { ok: false, reason: string }}
 */
function resolveSafeSbomsRoot(storeDir, opts = {}) {
  if (typeof storeDir !== 'string' || !storeDir) return { ok: false, reason: 'invalid-store' };
  const absStore = path.resolve(storeDir);
  let storeSt;
  try {
    storeSt = fs.lstatSync(absStore);
  } catch {
    return { ok: false, reason: 'store-missing' };
  }
  if (storeSt.isSymbolicLink() || !storeSt.isDirectory()) return { ok: false, reason: 'store-not-dir' };
  let realStore;
  try {
    realStore = fs.realpathSync(absStore);
  } catch {
    return { ok: false, reason: 'store-realpath-failed' };
  }
  const sbomsRoot = path.join(realStore, 'sboms');
  try {
    const sbomsSt = fs.lstatSync(sbomsRoot);
    if (sbomsSt.isSymbolicLink() || !sbomsSt.isDirectory()) {
      return { ok: false, reason: 'sboms-root-symlink' };
    }
    const realSboms = fs.realpathSync(sbomsRoot);
    if (!isPathInsideDir(realSboms, realStore)) {
      return { ok: false, reason: 'sboms-root-escaped' };
    }
  } catch (err) {
    if (err?.code !== 'ENOENT' || opts.mustExist) {
      return { ok: false, reason: err?.code === 'ENOENT' ? 'sboms-missing' : 'sboms-stat-failed' };
    }
  }
  return { ok: true, realStore, sbomsRoot };
}

/**
 * Atomically write `<storeDir>/sboms/<snapshotId>/bom.cdx.json` (0600) and return manifest metadata,
 * or `null` if no local SBOM is available to attach.
 *
 * @param {string} storeDir
 * @param {string} snapshotId
 * @param {Record<string, any>} [opts]
 * @returns {{ file: string, sha256: string, sizeBytes: number } | null}
 * @feature backup-store
 * @boundary Attaches a verified, secret-redacted CycloneDX bom.cdx.json sidecar (0600) to backup snapshots without modifying snapshot config entries.
 */
export function attachSbomToBackupSnapshot(storeDir, snapshotId, opts = {}) {
  const payload = resolveAttachableBackupSbom(opts);
  if (!payload) return null;
  const safeRoot = resolveSafeSbomsRoot(storeDir);
  if (safeRoot.ok === false) return null;
  const targetPath = getBackupSnapshotSbomPath(safeRoot.realStore, snapshotId);
  if (!targetPath) return null;
  const targetDir = path.dirname(targetPath);
  const anc = validateAncestorsNoSymlinkEscape(targetDir, safeRoot.realStore);
  if (!anc.ok) return null;
  try {
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const postAnc = validateAncestorsNoSymlinkEscape(targetDir, safeRoot.realStore);
    if (!postAnc.ok) return null;
    writeFileAtomic(targetPath, payload.raw, { mode: 0o600, tmpPrefix: '.hm-backup-bom' });
    return { file: BACKUP_SBOM_FILENAME, sha256: payload.sha256, sizeBytes: payload.sizeBytes };
  } catch {
    return null;
  }
}

/**
 * Read the attached `bom.cdx.json` for a backup snapshot (if present).
 * Rejects symlinked `sboms/` or `<snapshotId>/` ancestors.
 *
 * @param {string} storeDir
 * @param {string} snapshotId
 * @returns {{ ok: true, path: string, bom: Record<string, any>, raw: string, sha256: string } | { ok: false, reason: string }}
 */
export function readBackupSnapshotSbom(storeDir, snapshotId) {
  const safeRoot = resolveSafeSbomsRoot(storeDir, { mustExist: true });
  if (safeRoot.ok === false) return { ok: false, reason: safeRoot.reason };
  const targetPath = getBackupSnapshotSbomPath(safeRoot.realStore, snapshotId);
  if (!targetPath) return { ok: false, reason: 'invalid-path' };
  const anc = validateAncestorsNoSymlinkEscape(path.dirname(targetPath), safeRoot.realStore);
  if (!anc.ok) return { ok: false, reason: 'symlink-ancestor' };
  const loaded = readLocalSbomFile(targetPath);
  if (loaded.ok === false) return { ok: false, reason: loaded.reason };
  return { ok: true, path: targetPath, bom: loaded.bom, raw: loaded.raw, sha256: loaded.sha256 };
}

/**
 * Scan `<storeDir>/sboms/<id>/bom.cdx.json` file sizes safely (no symlink follow) and merge
 * them into `sidecarSizes.bySnapshotId` so backup retention counts SBOM bytes against the budget.
 *
 * @param {string} storeDir
 * @param {{ bySnapshotId?: Map<string, number> } | null} sidecarSizes
 */
export function mergeBackupSbomSizes(storeDir, sidecarSizes) {
  if (!sidecarSizes?.bySnapshotId) return;
  const safeRoot = resolveSafeSbomsRoot(storeDir, { mustExist: true });
  if (safeRoot.ok === false) return;
  let entries;
  try {
    entries = fs.readdirSync(safeRoot.sbomsRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (!SNAPSHOT_ID_SAFE_RE.test(ent.name)) continue;
    const entDir = path.join(safeRoot.sbomsRoot, ent.name);
    if (!classifyDirentSync(ent, entDir).isDirectory) continue;
    const bomPath = path.join(entDir, BACKUP_SBOM_FILENAME);
    try {
      const st = fs.lstatSync(bomPath);
      if (st.isFile() && !st.isSymbolicLink()) {
        sidecarSizes.bySnapshotId.set(ent.name, (sidecarSizes.bySnapshotId.get(ent.name) || 0) + st.size);
      }
    } catch {
      // Missing or unreadable sidecar file simply contributes 0 bytes.
    }
  }
}

/**
 * Remove orphaned `<storeDir>/sboms/<id>/bom.cdx.json` sidecars whose snapshot IDs are no longer retained,
 * unlinking ONLY the recognized `bom.cdx.json` file and removing its parent directory ONLY when empty.
 * Never recursively deletes arbitrary folders, reports cleanup errors via `errors`, and keeps failed
 * deletions counted in `remainingBytes`.
 *
 * @param {string} storeDir
 * @param {Array<{ fileId?: string, snapshot?: { id?: string } }>} survivingRecords
 * @param {(errors: any[], filePath: string, err: any) => void} [noteGcError]
 * @returns {{ freedBytes: number, remainingBytes: number, errors: any[] }}
 */
export function gcOrphanedBackupSboms(storeDir, survivingRecords, noteGcError) {
  let freedBytes = 0;
  let remainingBytes = 0;
  /** @type {any[]} */
  const errors = [];
  const recordErr = (/** @type {string} */ p, /** @type {any} */ err) => {
    if (typeof noteGcError === 'function') noteGcError(errors, p, err);
    else if (err?.code !== 'ENOENT') errors.push({ path: p, code: err?.code || 'EIO', error: err?.message || String(err) });
  };
  const safeRoot = resolveSafeSbomsRoot(storeDir, { mustExist: true });
  if (safeRoot.ok === false) return { freedBytes, remainingBytes, errors };
  const { realStore, sbomsRoot } = safeRoot;
  let realSbomsRoot;
  try {
    realSbomsRoot = fs.realpathSync(sbomsRoot);
    if (!isPathInsideDir(realSbomsRoot, realStore)) return { freedBytes, remainingBytes, errors };
  } catch {
    return { freedBytes, remainingBytes, errors };
  }
  let entries;
  try {
    entries = fs.readdirSync(realSbomsRoot, { withFileTypes: true });
  } catch (err) {
    recordErr(realSbomsRoot, err);
    return { freedBytes, remainingBytes, errors };
  }
  const keep = new Set();
  for (const rec of survivingRecords || []) {
    const id = rec?.fileId || rec?.snapshot?.id;
    if (typeof id === 'string' && id) keep.add(id);
  }
  for (const ent of entries) {
    if (!SNAPSHOT_ID_SAFE_RE.test(ent.name)) continue;
    const target = path.join(realSbomsRoot, ent.name);
    if (!isPathInsideDir(target, realSbomsRoot)) continue;
    const kind = classifyDirentSync(ent, target);
    if (kind.error) {
      recordErr(target, kind.error);
      continue;
    }
    if (!kind.isDirectory) continue;
    let dirBytes = 0;
    let realTarget;
    let bomPath;
    try {
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      realTarget = fs.realpathSync(target);
      if (!isPathInsideDir(realTarget, realSbomsRoot)) continue;
      bomPath = path.join(realTarget, BACKUP_SBOM_FILENAME);
      const bomSt = fs.lstatSync(bomPath);
      if (!bomSt.isFile() || bomSt.isSymbolicLink()) continue;
      dirBytes = bomSt.size;
    } catch (err) {
      if (err?.code !== 'ENOENT') recordErr(target, err);
      continue;
    }
    if (keep.has(ent.name)) {
      remainingBytes += dirBytes;
      continue;
    }
    try {
      fs.unlinkSync(bomPath);
      freedBytes += dirBytes;
      try {
        // Remove directory ONLY if empty (preserves any unrelated files placed beside bom.cdx.json).
        fs.rmdirSync(realTarget);
      } catch (rmErr) {
        if (rmErr?.code !== 'ENOTEMPTY' && rmErr?.code !== 'EEXIST' && rmErr?.code !== 'ENOENT') {
          recordErr(realTarget, rmErr);
        }
      }
    } catch (err) {
      remainingBytes += dirBytes;
      recordErr(bomPath, err);
    }
  }
  return { freedBytes, remainingBytes, errors };
}

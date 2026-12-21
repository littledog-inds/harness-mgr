// Export path-mapping, symlink-escape validation, and secret redaction helpers for `src/backup.js`.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isWriteLockPath } from './atomic-stage.js';
import { runRestoreWorker } from './backup-restore-worker.js';
import { IS_WIN } from './platform.js';
import { redactSecretsText } from './redaction.js';
import { inferStructuredFormat, maskStructuredSecrets, parseJsoncWithSpans } from './structured-redaction.js';
import { decodeBackupTextBuffer, encodeBackupTextBuffer, isBinaryBufferForBackup, isShellMaskTarget } from './backup-catalog-helpers.js';
import { maskShellSecrets } from './shell-profiles/mask.js';
import { isWindowsReservedDeviceName } from './win-device-names.js';

export const EXPORT_FORMAT_VERSION = 1;
const MAX_EXPORT_REDACT_CHARS = 256 * 1024;

/**
 * Replace a home-directory prefix with `~` so a shared manifest does not name the local user.
 *
 * @param {string} p
 * @param {string} homeDir
 * @returns {string}
 */
export function tildeHomePath(p, homeDir) {
  const value = String(p ?? '');
  if (!homeDir) return value;
  const home = homeDir.replace(/[\\/]+$/, '');
  const cmp = IS_WIN ? (x) => x.toLowerCase().replace(/\\/g, '/') : (x) => x;
  if (cmp(value) === cmp(home)) return '~';
  const prefix = cmp(value.slice(0, home.length + 1));
  if (prefix === cmp(`${home}/`) || prefix === cmp(`${home}\\`)) return `~/${value.slice(home.length + 1).replace(/\\/g, '/')}`;
  return value;
}

/**
 * Redact one exported file: structural env/header/secret-key masking, then the regex secret and home-path scrub.
 * Content that cannot be redacted completely and validly is refused, never written.
 *
 * @param {Buffer} buf
 * @param {string} entryPath
 * @param {string} homeDir
 * @param {(b: Buffer) => boolean} isBinaryBuffer
 * @returns {{ ok: true, buffer: Buffer, redacted: boolean } | { ok: false, reason: string }}
 */
export function redactExportBuffer(buf, entryPath, homeDir, isBinaryBuffer, category = null) {
  if (isBinaryBufferForBackup(buf, isBinaryBuffer, entryPath, category)) return { ok: false, reason: 'binary-not-redactable' };
  const { text, encoding } = decodeBackupTextBuffer(buf, entryPath, category);
  if (text.length > MAX_EXPORT_REDACT_CHARS) return { ok: false, reason: 'too-large-to-redact' };
  let format = inferStructuredFormat(entryPath, text);
  const isShell = isShellMaskTarget(entryPath, category);
  let validJson = false;
  if (format === 'json') {
    try {
      parseJsoncWithSpans(text);
      validJson = true;
    } catch {
      if (isShell && inferStructuredFormat(entryPath, '') !== 'json') {
        format = null;
      } else {
        return { ok: false, reason: 'invalid-json-not-redactable' };
      }
    }
  }
  if (!format && isShell) {
    const out = redactSecretsText(maskShellSecrets(text), { homeDir });
    return { ok: true, buffer: encodeBackupTextBuffer(out, encoding), redacted: out !== text };
  }
  const masked = maskStructuredSecrets(text, { format });
  const stage2 = isShell && !validJson ? maskShellSecrets(masked.text) : masked.text;
  const out = redactSecretsText(stage2, { homeDir });
  if (validJson) {
    try {
      parseJsoncWithSpans(out);
    } catch {
      return { ok: false, reason: 'redaction-invalid-json' };
    }
  }
  return { ok: true, buffer: encodeBackupTextBuffer(out, encoding), redacted: out !== text };
}

function encodeExportSegment(seg) {
  const encoded = seg.replace(/[%\\/:*?"<>|\x00-\x1f]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
  return isWindowsReservedDeviceName(encoded) ? `%${encoded.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}${encoded.slice(1)}` : encoded;
}

/**
 * Map a snapshot entry path into a safe relative path under an export directory.
 */
export function mapEntryToExportRelPath(entryPath, { homeDir, configDir, platform = process.platform, isPathInsideOrEqual }) {
  const isWinSource = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(entryPath);
  const splitRe = isWinSource ? /[\\/]+/ : /\/+/;
  const sanitizeSegs = (rawRel) =>
    rawRel
      .split(splitRe)
      .filter((s) => s && s !== '.' && s !== '..')
      .map(encodeExportSegment);

  if (!isWinSource && entryPath.startsWith('/')) {
    const stripPrefix = (full, base) => {
      if (!base) return null;
      const basePosix = base.replace(/\/+$/, '');
      if (full === basePosix) return '';
      if (full.startsWith(`${basePosix}/`)) return full.slice(basePosix.length + 1);
      return null;
    };
    const relCfg = stripPrefix(entryPath, configDir);
    if (relCfg !== null) {
      const segs = sanitizeSegs(relCfg);
      if (segs.length > 0) return path.join('config', ...segs);
    }
    const relHome = stripPrefix(entryPath, homeDir);
    if (relHome !== null) {
      const segs = sanitizeSegs(relHome);
      if (segs.length > 0) return path.join('home', ...segs);
    }
    const restSegs = sanitizeSegs(entryPath.slice(1));
    return path.join('root', ...restSegs);
  }

  const abs = path.resolve(entryPath);
  if (configDir && isPathInsideOrEqual(abs, configDir)) {
    const rel = path.relative(configDir, abs);
    const segs = sanitizeSegs(rel);
    if (segs.length > 0) return path.join('config', ...segs);
  }
  if (homeDir && isPathInsideOrEqual(abs, homeDir)) {
    const rel = path.relative(homeDir, abs);
    const segs = sanitizeSegs(rel);
    if (segs.length > 0) return path.join('home', ...segs);
  }

  const parsed = path.parse(abs);
  const driveTag = /^[A-Za-z]:/.test(parsed.root) ? `drive_${parsed.root[0].toLowerCase()}` : 'root';
  const restSegs = sanitizeSegs(abs.slice(parsed.root.length));
  return path.join(driveTag, ...restSegs);
}

/**
 * Verify every existing ancestor between `rootDir` and `targetDir` is a real directory (no symlink escape).
 */
export function validateAncestorsNoSymlinkEscape(targetDir, rootDir) {
  const realRoot = fs.realpathSync(rootDir);
  const rel = path.relative(realRoot, targetDir);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return { ok: false, error: `Export path escapes destination directory: ${targetDir}` };
  }
  if (!rel) return { ok: true };

  let cur = realRoot;
  const splitRe = IS_WIN ? /[\\/]+/ : /\/+/;
  for (const seg of rel.split(splitRe).filter(Boolean)) {
    cur = path.join(cur, seg);
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        return { ok: false, error: `Refused symlinked export ancestor directory: ${cur}` };
      }
      if (!lst.isDirectory()) {
        return { ok: false, error: `Export ancestor is not a directory: ${cur}` };
      }
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { ok: true };
      }
      return { ok: false, error: err?.message || String(err) };
    }
  }
  return { ok: true };
}

/**
 * @param {unknown} rel
 * @returns {boolean}
 */
export function isSafeExportRelPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.length > 4096) return false;
  if (rel.startsWith('/') || rel.startsWith('\\') || /^[A-Za-z]:/.test(rel)) return false;
  const segs = rel.split(/[\\/]+/);
  return segs.length > 1 && segs.every((seg) => seg && seg !== '.' && seg !== '..');
}

/**
 * Validate and create an export destination directory while guarding against symlink swaps
 * and refusing non-empty destinations for redacted exports (so stale plaintext files cannot remain).
 *
 * @param {string} absDest
 * @param {{ redact?: boolean }} [opts]
 * @returns {{ ok: true, realDest: string } | { ok: false, code: string, error: string }}
 */
export function ensureCleanExportDestination(absDest, opts = {}) {
  const redact = Boolean(opts.redact);
  try {
    const pre = fs.lstatSync(absDest);
    if (pre.isSymbolicLink() || !pre.isDirectory()) {
      return { ok: false, code: 'EACCES', error: 'Export destination must be a non-symlink directory' };
    }
    if (redact && fs.readdirSync(absDest).length > 0) {
      return {
        ok: false,
        code: 'EEXIST',
        error: 'Refused redacted export into non-empty directory; choose an empty or new destination directory so no unredacted files remain.',
      };
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
    }
  }
  fs.mkdirSync(absDest, { recursive: true, mode: 0o700 });
  const destPost = fs.lstatSync(absDest, { bigint: true });
  if (destPost.isSymbolicLink() || !destPost.isDirectory()) {
    return { ok: false, code: 'EACCES', error: 'Export destination must be a non-symlink directory' };
  }
  const realDest = fs.realpathSync(absDest);
  const realPost = fs.lstatSync(realDest, { bigint: true });
  if (!realPost.isDirectory() || realPost.dev !== destPost.dev || realPost.ino !== destPost.ino) {
    return { ok: false, code: 'EACCES', error: 'Export destination changed during validation' };
  }
  if (redact && fs.readdirSync(realDest).length > 0) {
    return {
      ok: false,
      code: 'EEXIST',
      error: 'Refused redacted export into non-empty directory; choose an empty or new destination directory so no unredacted files remain.',
    };
  }
  return { ok: true, realDest };
}

/**
 * Async variant of `ensureCleanExportDestination`.
 *
 * @param {string} absDest
 * @param {{ redact?: boolean }} [opts]
 * @returns {Promise<{ ok: true, realDest: string, anchor: { path: string, dev: string, ino: string } } | { ok: false, code: string, error: string }>}
 */
export async function ensureCleanExportDestinationAsync(absDest, opts = {}) {
  const redact = Boolean(opts.redact);
  try {
    const pre = await fs.promises.lstat(absDest);
    if (pre.isSymbolicLink() || !pre.isDirectory()) {
      return { ok: false, code: 'EACCES', error: 'Export destination must be a non-symlink directory' };
    }
    if (redact && (await fs.promises.readdir(absDest)).length > 0) {
      return {
        ok: false,
        code: 'EEXIST',
        error: 'Refused redacted export into non-empty directory; choose an empty or new destination directory so no unredacted files remain.',
      };
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
    }
  }
  await fs.promises.mkdir(absDest, { recursive: true, mode: 0o700 });
  const destPost = await fs.promises.lstat(absDest, { bigint: true });
  if (destPost.isSymbolicLink() || !destPost.isDirectory()) {
    return { ok: false, code: 'EACCES', error: 'Export destination must be a non-symlink directory' };
  }
  const realDest = await fs.promises.realpath(absDest);
  const realPost = await fs.promises.lstat(realDest, { bigint: true });
  if (!realPost.isDirectory() || realPost.dev !== destPost.dev || realPost.ino !== destPost.ino) {
    return { ok: false, code: 'EACCES', error: 'Export destination changed during validation' };
  }
  if (redact && (await fs.promises.readdir(realDest)).length > 0) {
    return {
      ok: false,
      code: 'EEXIST',
      error: 'Refused redacted export into non-empty directory; choose an empty or new destination directory so no unredacted files remain.',
    };
  }
  return { ok: true, realDest, anchor: { path: realDest, dev: String(realPost.dev), ino: String(realPost.ino) } };
}

/**
 * Non-blocking async snapshot export under an already-held async store lock (#645).
 * Yields between entries and uses async blob reads + atomic writes so the TUI event loop stays responsive.
 *
 * @feature backup-store
 * @boundary Exports snapshot blobs asynchronously into a validated local directory, checking symlink escapes and optional redaction before atomic 0600 writes.
 */
export async function exportBackupSnapshotUnlockedAsync(dirs, id, destDir, opts, h) {
  const signal = opts.signal || null;
  const redact = Boolean(opts.redact);
  const absDest = opts.absDest;
  const homeDir = opts.homeDir;
  const configDir = opts.configDir;
  const resolved = await h.resolveRefInStoreAsync(dirs, id, h.loadAllSnapshotsDetailedAsync, { ...opts, signal });
  if (!resolved.ok) return resolved;
  const snapId = resolved.id;
  const got = await h.readSnapshotManifestFileAsync(dirs.snapshotsDir, snapId);
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup export cancelled' };
  if (!got.ok) return got;
  const { snapshot } = got;
  const plan = [];
  const skipped = [];
  const seenExportPaths = new Set();
  for (const entry of snapshot.entries || []) {
    await h.yieldAsyncTick(signal);
    if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup export cancelled' };
    if (entry.kind !== 'file') {
      skipped.push({ path: entry.path, reason: 'symlink-not-exported' });
      continue;
    }
    const verified = await h.readAndVerifyBlobAsync(dirs.storeDir, entry.sha256, h.maxFileBytes, { keepBuffer: false });
    if (!verified.ok) return { ok: false, code: 'ECORRUPT', error: `Export aborted: ${verified.error}`, corruptedPath: entry.path };
    const relPath = mapEntryToExportRelPath(entry.path, { homeDir, configDir, platform: snapshot.platform || process.platform, isPathInsideOrEqual: h.isPathInsideOrEqual });
    const outPath = path.resolve(absDest, relPath);
    if (isWriteLockPath(outPath)) return { ok: false, code: 'EINVAL', error: 'Export target is reserved for the atomic write lock.', path: outPath };
    if (!h.isPathInsideOrEqual(outPath, absDest) || h.exactFsKey(outPath) === h.exactFsKey(absDest)) {
      return { ok: false, code: 'EACCES', error: `Export path traversal blocked for "${entry.path}"` };
    }
    const exportKey = h.exactFsKey(outPath);
    if (seenExportPaths.has(exportKey)) return { ok: false, code: 'ECOLLISION', error: `Export filename collision at "${relPath}" for "${entry.path}"` };
    seenExportPaths.add(exportKey);
    plan.push({ originalPath: entry.path, relPath, sha256: entry.sha256, mode: (Number(entry.mode) & 0o777) || 0o600, category: entry.category || null });
  }
  const destCheck = await ensureCleanExportDestinationAsync(absDest, { redact });
  if (!destCheck.ok) return destCheck;
  const { realDest, anchor } = destCheck;
  const exported = [];
  const exportFiles = [];
  for (const item of plan) {
    await h.yieldAsyncTick(signal);
    if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup export cancelled' };
    const blob = await h.readAndVerifyBlobAsync(dirs.storeDir, item.sha256, h.maxFileBytes, { keepBuffer: true });
    if (!blob.ok) return { ok: false, code: 'ECORRUPT', error: `Export aborted during write: ${blob.error}`, corruptedPath: item.originalPath };
    let outBuf = blob.buffer;
    let wasRedacted = false;
    if (redact) {
      const red = redactExportBuffer(blob.buffer, item.originalPath, homeDir, h.isBinaryBuffer, item.category);
      if (red.ok === false) {
        skipped.push({ path: item.originalPath, reason: red.reason });
        continue;
      }
      outBuf = red.buffer;
      wasRedacted = red.redacted;
    }
    const parts = item.relPath.split(/[\\/]+/).filter(Boolean);
    try {
      await runRestoreWorker({ anchor, parts, mode: item.mode & 0o700 || 0o600, ...(redact ? { createOnly: true } : { replaceFile: true }) }, outBuf, true);
    } catch (err) {
      return { ok: false, code: err?.code || 'EACCES', error: err?.message || String(err) };
    }
    const outPath = path.resolve(realDest, item.relPath);
    exported.push({ originalPath: item.originalPath, exportedPath: outPath, sizeBytes: outBuf.length, ...(redact ? { redacted: wasRedacted } : {}) });
    exportFiles.push({ path: redact ? tildeHomePath(item.originalPath, homeDir) : item.originalPath, relPath: item.relPath.split(path.sep).join('/'), sha256: crypto.createHash('sha256').update(outBuf).digest('hex') });
  }
  const manifestOut = path.join(realDest, 'manifest.json');
  const exportInfo = { formatVersion: EXPORT_FORMAT_VERSION, redacted: redact, files: exportFiles };
  const manifestPayload = redact
    ? { schema: snapshot.schema, id: snapshot.id, createdAt: snapshot.createdAt, trigger: snapshot.trigger, platform: snapshot.platform, hmVersion: snapshot.hmVersion, entries: (snapshot.entries || []).map((e) => ({ path: tildeHomePath(e.path, homeDir), kind: e.kind })), export: exportInfo }
    : { ...snapshot, export: exportInfo };
  try {
    await runRestoreWorker(
      { anchor, parts: ['manifest.json'], mode: 0o600, ...(redact ? { createOnly: true } : { replaceFile: true }) },
      Buffer.from(JSON.stringify(manifestPayload, null, 2) + '\n', 'utf8'),
      true
    );
  } catch (err) {
    return { ok: false, code: err?.code || 'EACCES', error: err?.message || String(err) };
  }
  return {
    ok: true,
    snapshotId: snapId,
    destDir: realDest,
    manifestPath: manifestOut,
    redacted: redact,
    ...(redact ? {} : { warning: 'Exported files are unredacted plaintext and can contain API keys, tokens and other secrets. Use --redact for a copy you can share.' }),
    exported,
    skipped,
  };
}

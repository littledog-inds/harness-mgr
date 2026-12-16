#!/usr/bin/env node
// Standalone advisory visual outlier checker for `ux:gallery` / TUI PNGs with Jev jev-1.14.0 (#845).
// Runs deterministic geometry + `findTightPuaGlyphs` first, enforces 280–1568 px PNG bounds
// (auto-downscaling oversized PNGs in memory), and sends PNGs to TypeSafe Jev with
// `TypeSafe-Danger-Zone-Images: true`. Strictly advisory: always fails open (exit 0 with warning)
// on missing TYPESAFE_API_KEY, dimension/resize error, timeout (15s), non-200, disabled-image HTTP
// errors (with hint to console.typesafe.ai/usage), or malformed JSON.
// Zero runtime npm dependencies (Node >= 20, ESM, shell: false).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from '../src/fs-safe.js';
import { BUILTIN_THEMES } from '../src/themes.js';
import { redactSmokeText } from './lib/smoke-remote-core.mjs';
import {
  JEV_IMAGE_TIMEOUT_MS,
  JEV_MAX_IMAGE_BYTES,
  evaluateVisualFrames,
  formatOutlierSummary,
  runDeterministicFrameChecks,
} from './lib/ux-gallery-jev-core.mjs';
import { runSeededEvaluation } from './lib/ux-gallery-jev-eval.mjs';
import { UX_SURFACES } from './lib/ux-surfaces.mjs';

const SURFACE_MODAL_MAP = new Map(UX_SURFACES.map((s) => [s.id, Boolean(s.modal || s.modalId || s.seedModal)]));
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

const usage = (message) => Object.assign(new Error(message), { code: 'USAGE', exitCode: 2 });

export const HELP = `Usage:
  node scripts/ux-gallery-jev.mjs --gallery <dir> [--out <file>] [--timeout-ms <ms>] [--json]
  node scripts/ux-gallery-jev.mjs --png <file> [--png <file> ...] [--out <file>] [--timeout-ms <ms>] [--json]
  node scripts/ux-gallery-jev.mjs eval [--out <dir>] [--timeout-ms <ms>] [--json]

Advisory visual outlier checks for TUI screenshots using TypeSafe Jev (jev-1.14.0).
Always fails open (exit 0 with warning) on missing TYPESAFE_API_KEY, dimension/resize error,
timeout (default ${JEV_IMAGE_TIMEOUT_MS}ms), non-200, disabled-image account error, or malformed JSON.

Options:
  --gallery <dir>      Existing ux-gallery directory (reads manifest.json + frames/*.png)
  --png <file>         Standalone PNG screenshot path (repeatable; sibling .txt/.geometry.json optional)
  --out <path>         Write JSON report atomically (mode 0600), or output dir for \`eval\`
  --timeout-ms <ms>    Per-request Jev timeout in ms (default: ${JEV_IMAGE_TIMEOUT_MS})
  --no-resize          Reject oversized PNGs instead of downscaling to <=1568px
  --json               Print JSON report to stdout
  -h, --help           Show this help

Exit codes: 0 advisory run completed (including fail-open skips/warnings), 2 usage error.`;

/**
 * Read a regular file through a single open descriptor across POSIX (`O_NOFOLLOW | O_NONBLOCK`)
 * and Windows (canonical-path & symlink verification against the SAME open descriptor's bigint
 * `(dev, ino)` identity). Verifies exact read length, EOF, and post-read `fstatSync` metadata so
 * truncations, appends, or in-place rewrites during the read fail closed as `'unreadable'`.
 * Distinguishes `'missing'` (`ENOENT`) from `'unreadable'` (oversized, symlink, FIFO, or I/O error)
 * so callers never silently skip checking a present redaction sidecar.
 * @param {string} filePath
 * @param {number} maxBytes
 * @param {Pick<typeof fs, 'constants' | 'openSync' | 'fstatSync' | 'lstatSync' | 'readSync' | 'closeSync' | 'realpathSync'>} [fsOps]
 * @returns {{ status: 'ok', bytes: Buffer, dev: bigint, ino: bigint, size: bigint, mtimeNs: bigint, ctimeNs: bigint } | { status: 'missing' | 'unreadable' }}
 */
export function readRegularBufferNoFollowDetailed(filePath, maxBytes, fsOps = fs) {
  let fd;
  try {
    const noFollow = fsOps.constants.O_NOFOLLOW || 0;
    const flags = fsOps.constants.O_RDONLY | noFollow | (fsOps.constants.O_NONBLOCK || 0);
    fd = fsOps.openSync(filePath, flags, 0o600);
    const st = fsOps.fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.size > BigInt(maxBytes)) return { status: 'unreadable' };
    if (!noFollow) {
      // Windows lacks O_NOFOLLOW: verify non-symlink, canonical target, and matching (dev, ino)
      // on the exact open descriptor before reading bytes.
      const entry = fsOps.lstatSync(filePath, { bigint: true });
      if (entry.isSymbolicLink() || !entry.isFile()) return { status: 'unreadable' };
      if (st.ino !== 0n && (entry.dev !== st.dev || entry.ino !== st.ino)) return { status: 'unreadable' };
      const expected = path.join(fsOps.realpathSync.native(path.dirname(filePath)), path.basename(filePath)).toLowerCase();
      if (fsOps.realpathSync.native(filePath).toLowerCase() !== expected) return { status: 'unreadable' };
    }
    const len = Number(st.size);
    const buf = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const n = fsOps.readSync(fd, buf, offset, len - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset !== len) return { status: 'unreadable' };
    // Confirm EOF (no bytes appended past `len`) and re-fstat the SAME open descriptor after reading
    // so an in-place rewrite or truncation during the read cannot pass with pre-read metadata.
    const extraProbe = Buffer.allocUnsafe(1);
    if (fsOps.readSync(fd, extraProbe, 0, 1, offset) > 0) return { status: 'unreadable' };
    const stAfter = fsOps.fstatSync(fd, { bigint: true });
    if (
      !stAfter.isFile() ||
      stAfter.dev !== st.dev ||
      stAfter.ino !== st.ino ||
      stAfter.size !== st.size ||
      stAfter.mtimeNs !== st.mtimeNs ||
      stAfter.ctimeNs !== st.ctimeNs
    ) {
      return { status: 'unreadable' };
    }
    return {
      status: 'ok',
      bytes: buf,
      dev: stAfter.dev,
      ino: stAfter.ino,
      size: stAfter.size,
      mtimeNs: stAfter.mtimeNs,
      ctimeNs: stAfter.ctimeNs,
    };
  } catch (err) {
    if (/** @type {any} */ (err)?.code === 'ENOENT') {
      // On Windows without O_NOFOLLOW, opening a dangling symlink can return ENOENT.
      // Return 'missing' only if lstatSync also confirms no directory entry exists.
      try {
        fsOps.lstatSync(filePath);
        return { status: 'unreadable' };
      } catch (statErr) {
        if (/** @type {any} */ (statErr)?.code === 'ENOENT') return { status: 'missing' };
        return { status: 'unreadable' };
      }
    }
    return { status: 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try {
        fsOps.closeSync(fd);
      } catch {
        // Ignore close error on cleanup.
      }
    }
  }
}

/**
 * @param {string} filePath
 * @param {number} maxBytes
 * @returns {{ status: 'ok', text: string, hash: string } | { status: 'missing' | 'unreadable' }}
 */
function readRegularTextWithStatus(filePath, maxBytes = 2 * 1024 * 1024) {
  const res = readRegularBufferNoFollowDetailed(filePath, maxBytes);
  if (res.status !== 'ok') return { status: res.status };
  return { status: 'ok', text: res.bytes.toString('utf8'), hash: sha256(res.bytes) };
}

/**
 * @param {string} filePath
 * @param {number} maxBytes
 * @returns {string | null}
 */
function readRegularTextNoFollow(filePath, maxBytes = 2 * 1024 * 1024) {
  const res = readRegularTextWithStatus(filePath, maxBytes);
  return res.status === 'ok' ? res.text : null;
}

/**
 * Verify that `childPath` resolves strictly inside `rootDir` (defense-in-depth against linked dirs).
 * @param {string} childPath
 * @param {string} rootDir
 */
function isPathInsideDir(childPath, rootDir) {
  const normChild = process.platform === 'win32' || process.platform === 'darwin' ? childPath.toLowerCase() : childPath;
  const normRoot = process.platform === 'win32' || process.platform === 'darwin' ? rootDir.toLowerCase() : rootDir;
  const rel = path.relative(normRoot, normChild);
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Validate that a gallery directory and its `frames` subdirectory are real directories (not symlinks)
 * and return their canonical real paths plus pinned directory identity.
 * @param {string} galleryDir
 * @returns {{ realGalleryDir: string, realFramesDir: string, framesDev: bigint, framesIno: bigint }}
 */
function validateGalleryDirsNoSymlink(galleryDir) {
  const galleryStat = fs.lstatSync(galleryDir);
  if (galleryStat.isSymbolicLink() || !galleryStat.isDirectory()) {
    throw new Error(`Refusing symlinked or non-directory gallery path: ${galleryDir}`);
  }
  const realGalleryDir = fs.realpathSync.native(galleryDir);
  const framesDir = path.join(realGalleryDir, 'frames');
  const framesStat = fs.lstatSync(framesDir, { bigint: true });
  if (framesStat.isSymbolicLink() || !framesStat.isDirectory()) {
    throw new Error(`Refusing symlinked or non-directory frames directory: ${framesDir}`);
  }
  const realFramesDir = fs.realpathSync.native(framesDir);
  if (!isPathInsideDir(realFramesDir, realGalleryDir)) {
    throw new Error(`Gallery frames directory resolves outside gallery root: ${framesDir}`);
  }
  return {
    realGalleryDir,
    realFramesDir,
    framesDev: framesStat.dev,
    framesIno: framesStat.ino,
  };
}

/**
 * Read a regular file inside `pinned.realFramesDir`, verifying symlink safety across POSIX & Windows
 * and confirming the pinned directory and opened file identity did not change across the read.
 * @param {{ realFramesDir: string, framesDev: bigint, framesIno: bigint }} pinned
 * @param {string} relName
 * @param {number} maxBytes
 * @returns {{ status: 'ok', bytes: Buffer } | { status: 'missing' | 'unreadable' }}
 */
function readGalleryFrameAssetWithStatus(pinned, relName, maxBytes) {
  if (typeof relName !== 'string' || !relName.trim()) return { status: 'missing' };
  const safeName = path.basename(relName);
  if (!safeName || safeName === '.' || safeName === '..') return { status: 'unreadable' };
  const candidate = path.join(pinned.realFramesDir, safeName);
  if (!isPathInsideDir(candidate, pinned.realFramesDir)) return { status: 'unreadable' };
  const readRes = readRegularBufferNoFollowDetailed(candidate, maxBytes);
  if (readRes.status !== 'ok') return { status: readRes.status };
  try {
    // Re-verify after opening that `frames` was not swapped for a symlink or another directory
    // and that the path still resolves inside `pinned.realFramesDir` to the exact same file.
    const dirStat = fs.lstatSync(pinned.realFramesDir, { bigint: true });
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { status: 'unreadable' };
    if (pinned.framesIno !== 0n && (dirStat.dev !== pinned.framesDev || dirStat.ino !== pinned.framesIno)) {
      return { status: 'unreadable' };
    }
    const realCandidate = fs.realpathSync.native(candidate);
    if (!isPathInsideDir(realCandidate, pinned.realFramesDir)) return { status: 'unreadable' };
    const fileStat = fs.lstatSync(candidate, { bigint: true });
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return { status: 'unreadable' };
    if (
      (readRes.ino !== 0n && fileStat.ino !== 0n && (fileStat.dev !== readRes.dev || fileStat.ino !== readRes.ino)) ||
      fileStat.size !== readRes.size ||
      fileStat.mtimeNs !== readRes.mtimeNs ||
      fileStat.ctimeNs !== readRes.ctimeNs
    ) {
      return { status: 'unreadable' };
    }
  } catch {
    return { status: 'unreadable' };
  }
  return { status: 'ok', bytes: readRes.bytes };
}

/**
 * @param {{ realFramesDir: string, framesDev: bigint, framesIno: bigint }} pinned
 * @param {string} relName
 * @param {number} maxBytes
 * @returns {Buffer | null}
 */
function readGalleryFrameAsset(pinned, relName, maxBytes) {
  const res = readGalleryFrameAssetWithStatus(pinned, relName, maxBytes);
  return res.status === 'ok' ? res.bytes : null;
}

/** @param {string | null | undefined} themeId @param {boolean} [noColor] */
function resolveThemeMode(themeId, noColor = false) {
  if (noColor) return 'no-color';
  if (!themeId) return 'unknown';
  return BUILTIN_THEMES.find((t) => t.id === themeId)?.mode || 'unknown';
}

/**
 * Load frames from an existing `ux-gallery` output directory.
 * Rejects symlinked gallery / `frames` directories and loads PNGs lazily inside workers.
 * @param {string} galleryDir
 * @param {{ extraSecretTokens?: string[], warnings?: string[] }} [opts]
 */
export function loadGalleryFrames(galleryDir, opts = {}) {
  const pinned = validateGalleryDirsNoSymlink(galleryDir);
  const manifestText = readRegularTextNoFollow(path.join(pinned.realGalleryDir, 'manifest.json'), 32 * 1024 * 1024);
  if (!manifestText) {
    throw new Error(`Could not read manifest.json in ${galleryDir}`);
  }
  const manifest = JSON.parse(manifestText);
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.frames)) {
    throw new Error(`Invalid manifest.json in ${galleryDir}: expected a frames array`);
  }
  const rawFrames = manifest.frames;
  const invalidCount = rawFrames.filter((f) => !(f && typeof f === 'object' && !Array.isArray(f))).length;
  if (invalidCount > 0 && Array.isArray(opts.warnings)) {
    opts.warnings.push(`Skipped ${invalidCount} malformed entry/entries in manifest.json frames array.`);
  }
  const MODAL_KINDS = new Set(['modal', 'action-menu', 'submenu', 'picker', 'confirm', 'detail-popup']);

  return rawFrames
    .filter((f) => Boolean(f && typeof f === 'object' && !Array.isArray(f)))
    .map((f, index) => {
      const files = f.files && typeof f.files === 'object' && !Array.isArray(f.files) ? f.files : {};
      const pngRel = typeof files.png === 'string' && files.png.trim() ? files.png : null;
      const textDeclared = Object.hasOwn(files, 'text') && files.text !== undefined && files.text !== null;
      const textRel = typeof files.text === 'string' && files.text.trim() ? files.text : null;
      const geomRel = typeof files.geometry === 'string' && files.geometry.trim() ? files.geometry : null;
      const pngName = pngRel ? path.basename(pngRel) : null;
      const pngPath = pngName ? path.join(pinned.realFramesDir, pngName) : null;
      const rawPngHash = f?.sha256?.png;
      const hasInvalidPngHash = rawPngHash !== undefined && !(typeof rawPngHash === 'string' && /^[0-9a-f]{64}$/i.test(rawPngHash));
      const expectedPngHash = typeof rawPngHash === 'string' && /^[0-9a-f]{64}$/i.test(rawPngHash) ? rawPngHash.toLowerCase() : null;
      const rawTextHash = f?.sha256?.text;
      const textHashDeclared = rawTextHash !== undefined && rawTextHash !== null;
      const hasInvalidTextHash = textHashDeclared && !(typeof rawTextHash === 'string' && /^[0-9a-f]{64}$/i.test(rawTextHash));
      const expectedTextHash = typeof rawTextHash === 'string' && /^[0-9a-f]{64}$/i.test(rawTextHash) ? rawTextHash.toLowerCase() : null;
      // Require a declared text sidecar to match the PNG's own `.txt` stem so a manifest cannot
      // pair one frame's PNG with another frame's clean text file. When omitted, still inspect the
      // PNG's matching sibling `.txt` file on disk.
      const expectedTextName = pngName ? `${pngName.replace(/\.png$/i, '')}.txt` : null;
      const declaredTextName = textRel ? path.basename(textRel) : null;
      const textStemMismatch = Boolean(declaredTextName && expectedTextName && declaredTextName !== expectedTextName);
      const implicitTextName = !textDeclared && !textHashDeclared ? expectedTextName : null;
      const effectiveTextName = declaredTextName && !textStemMismatch ? declaredTextName : implicitTextName;
      const textRes = effectiveTextName
        ? readGalleryFrameAssetWithStatus(pinned, effectiveTextName, 2 * 1024 * 1024)
        : /** @type {{ status: 'missing' }} */ ({ status: 'missing' });
      const textHashMismatch = Boolean(
        textRel &&
          textRes.status === 'ok' &&
          (hasInvalidTextHash || (expectedTextHash && sha256(textRes.bytes) !== expectedTextHash))
      );
      const plainText = textRes.status === 'ok' && !textHashMismatch && !textStemMismatch ? textRes.bytes.toString('utf8') : null;
      const pinnedTextHash = textRes.status === 'ok' && !textHashMismatch && !textStemMismatch ? sha256(textRes.bytes) : null;
      // Pin PNG file identity at text-check time so legacy/hashless gallery frames cannot be swapped before upload.
      /** @type {{ dev: bigint, ino: bigint, size: bigint, mtimeNs: bigint, ctimeNs: bigint } | null} */
      let pinnedPngStat = null;
      if (pngPath) {
        try {
          const st = fs.lstatSync(pngPath, { bigint: true });
          if (!st.isSymbolicLink() && st.isFile()) {
            pinnedPngStat = { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs };
          }
        } catch {
          pinnedPngStat = null;
        }
      }
      // Fail closed whenever a declared text sidecar/hash is malformed, mismatched to the PNG stem,
      // missing, unreadable, or fails hash verification, or an implicit sibling `.txt` is unreadable.
      const sidecarBlocked = Boolean(
        (textDeclared && !textRel) ||
          (textHashDeclared && !textRel) ||
          textStemMismatch ||
          (textRel && (textRes.status !== 'ok' || textHashMismatch)) ||
          (implicitTextName && textRes.status === 'unreadable')
      );
      const rawGeomHash = f?.sha256?.geometry;
      const hasInvalidGeomHash =
        rawGeomHash !== undefined && !(typeof rawGeomHash === 'string' && /^[0-9a-f]{64}$/i.test(rawGeomHash));
      const expectedGeomHash =
        typeof rawGeomHash === 'string' && /^[0-9a-f]{64}$/i.test(rawGeomHash) ? rawGeomHash.toLowerCase() : null;
      let geometry = null;
      if (geomRel && !hasInvalidGeomHash) {
        const gBuf = readGalleryFrameAsset(pinned, geomRel, 2 * 1024 * 1024);
        if (gBuf && (!expectedGeomHash || sha256(gBuf) === expectedGeomHash)) {
          try {
            geometry = JSON.parse(gBuf.toString('utf8'));
          } catch {
            // Ignore malformed geometry file; deterministic check will re-analyze plainText.
          }
        }
      }
      let viewportObj;
      if (typeof f?.viewport === 'string') {
        const m = /^(\d+)x(\d+)$/.exec(f.viewport);
        if (m) viewportObj = { cols: Number(m[1]), rows: Number(m[2]) };
      }
      // Compute deterministic check now so large text/geometry sidecars are not retained in memory.
      const deterministic = runDeterministicFrameChecks({
        plainText,
        geometry,
        tightPuaGlyphs: Array.isArray(geometry?.tightPuaGlyphs) ? geometry.tightPuaGlyphs : f?.tightPuaGlyphs,
        viewport: viewportObj,
        invariantViolations: Array.isArray(f?.violations) ? f.violations : [],
        colorLeak: Boolean(f?.colorLeak),
        redactionLeak: Boolean(f?.redactionDegraded) || sidecarBlocked,
        extraSecretTokens: opts.extraSecretTokens,
      });
      const hasModal =
        typeof f?.hasModal === 'boolean'
          ? f.hasModal
          : typeof f?.screen === 'string' && SURFACE_MODAL_MAP.has(f.screen)
            ? Boolean(SURFACE_MODAL_MAP.get(f.screen))
            : MODAL_KINDS.has(String(f?.kind || ''));
      const frameId = typeof f.id === 'string' && f.id.trim() ? f.id : path.basename(pngPath || `frame-${index + 1}`);
      return {
        id: frameId,
        loadPngBuffer:
          pngName && !hasInvalidPngHash
            ? () => {
                if (!pinnedPngStat) return null;
                const pngCandidate = path.join(pinned.realFramesDir, pngName);
                if (!isPathInsideDir(pngCandidate, pinned.realFramesDir)) return null;
                const readRes = readRegularBufferNoFollowDetailed(pngCandidate, JEV_MAX_IMAGE_BYTES + 1);
                if (readRes.status !== 'ok') return null;
                try {
                  const dirStat = fs.lstatSync(pinned.realFramesDir, { bigint: true });
                  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
                  if (pinned.framesIno !== 0n && (dirStat.dev !== pinned.framesDev || dirStat.ino !== pinned.framesIno)) {
                    return null;
                  }
                  const realCandidate = fs.realpathSync.native(pngCandidate);
                  if (!isPathInsideDir(realCandidate, pinned.realFramesDir)) return null;
                  const fileStat = fs.lstatSync(pngCandidate, { bigint: true });
                  if (fileStat.isSymbolicLink() || !fileStat.isFile()) return null;
                  if (
                    (readRes.ino !== 0n && fileStat.ino !== 0n && (fileStat.dev !== readRes.dev || fileStat.ino !== readRes.ino)) ||
                    fileStat.size !== readRes.size ||
                    fileStat.mtimeNs !== readRes.mtimeNs ||
                    fileStat.ctimeNs !== readRes.ctimeNs
                  ) {
                    return null;
                  }
                } catch {
                  return null;
                }
                if (
                  (pinnedPngStat.ino !== 0n && (readRes.dev !== pinnedPngStat.dev || readRes.ino !== pinnedPngStat.ino)) ||
                  readRes.size !== pinnedPngStat.size ||
                  readRes.mtimeNs !== pinnedPngStat.mtimeNs ||
                  readRes.ctimeNs !== pinnedPngStat.ctimeNs
                ) {
                  return null;
                }
                if (expectedPngHash && sha256(readRes.bytes) !== expectedPngHash) return null;
                // Re-verify text sidecar matches what passed the redaction check.
                if (effectiveTextName) {
                  const curText = readGalleryFrameAssetWithStatus(pinned, effectiveTextName, 2 * 1024 * 1024);
                  if (pinnedTextHash !== null) {
                    if (curText.status !== 'ok' || sha256(curText.bytes) !== pinnedTextHash) return null;
                  } else if (curText.status !== 'missing') {
                    return null;
                  }
                }
                return readRes.bytes;
              }
            : undefined,
        pngPath,
        deterministic,
        viewport: f?.viewport || null,
        theme: f?.theme || null,
        themeMode: resolveThemeMode(f?.theme, Boolean(f?.noColor)),
        screen: f?.screen || null,
        hasModal,
      };
    });
}

/**
 * Load standalone PNG file paths (with optional sibling `.txt` / `.geometry.json` files).
 * PNG buffers are loaded lazily inside workers. Duplicate filenames get distinct local report IDs,
 * and a present but unreadable `.txt` sidecar blocks upload (fail-closed on redaction uncertainty).
 * @param {string[]} pngPaths
 */
export function loadStandalonePngFrames(pngPaths) {
  const entries = pngPaths.map((p) => {
    const resolved = path.resolve(p);
    const stem = resolved.replace(/\.png$/i, '');
    const baseId = path.basename(resolved, path.extname(resolved));
    return { resolved, stem, baseId };
  });

  /** @type {Map<string, number>} */
  const baseCounts = new Map();
  for (const e of entries) {
    baseCounts.set(e.baseId, (baseCounts.get(e.baseId) || 0) + 1);
  }
  /** @type {Set<string>} */
  const assignedIds = new Set();

  return entries.map(({ resolved, stem, baseId }) => {
    let baseCandidate = baseId;
    if ((baseCounts.get(baseId) || 0) > 1) {
      const parent = path.basename(path.dirname(resolved));
      baseCandidate = parent ? `${parent}/${baseId}` : baseId;
    }
    let id = baseCandidate;
    let suffix = 1;
    while (assignedIds.has(id)) {
      suffix++;
      id = `${baseCandidate}#${suffix}`;
    }
    assignedIds.add(id);

    const txtPath = `${stem}.txt`;
    const textRes = readRegularTextWithStatus(txtPath, 2 * 1024 * 1024);
    const plainText = textRes.status === 'ok' ? textRes.text : null;
    const pinnedTextHash = textRes.status === 'ok' ? textRes.hash : null;
    // Pin the PNG file identity at sidecar-check time so a concurrent replacement of both files
    // before the worker reads the PNG is rejected instead of uploading an unchecked screenshot.
    /** @type {{ dev: bigint, ino: bigint, size: bigint, mtimeNs: bigint, ctimeNs: bigint } | null} */
    let pinnedPngStat = null;
    try {
      const st = fs.lstatSync(resolved, { bigint: true });
      if (!st.isSymbolicLink() && st.isFile()) {
        pinnedPngStat = { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs };
      }
    } catch {
      pinnedPngStat = null;
    }
    // Fail closed on redaction check when a sibling .txt sidecar exists but could not be read.
    const redactionLeak = textRes.status === 'unreadable';
    let geometry = null;
    const geomText = readRegularTextNoFollow(`${stem}.geometry.json`);
    if (geomText) {
      try {
        geometry = JSON.parse(geomText);
      } catch {
        // Ignore malformed sibling geometry file.
      }
    }
    return {
      id,
      loadPngBuffer: () => {
        if (!pinnedPngStat) return null;
        const pngRes = readRegularBufferNoFollowDetailed(resolved, JEV_MAX_IMAGE_BYTES + 1);
        if (pngRes.status !== 'ok') return null;
        if (
          (pinnedPngStat.ino !== 0n && (pngRes.dev !== pinnedPngStat.dev || pngRes.ino !== pinnedPngStat.ino)) ||
          pngRes.size !== pinnedPngStat.size ||
          pngRes.mtimeNs !== pinnedPngStat.mtimeNs ||
          pngRes.ctimeNs !== pinnedPngStat.ctimeNs
        ) {
          return null;
        }
        // Re-verify sidecar state matches what passed the redaction check.
        const currentText = readRegularTextWithStatus(txtPath, 2 * 1024 * 1024);
        if (pinnedTextHash !== null) {
          if (currentText.status !== 'ok' || currentText.hash !== pinnedTextHash) return null;
        } else if (currentText.status !== 'missing') {
          return null;
        }
        return pngRes.bytes;
      },
      pngPath: resolved,
      plainText,
      geometry,
      redactionLeak,
      viewport: geometry?.cols && geometry?.rows ? `${geometry.cols}x${geometry.rows}` : null,
      theme: null,
      themeMode: 'unknown',
      // Keep local filenames out of outbound Jev API requests.
      screen: null,
      hasModal: false,
    };
  });
}

/**
 * Parse CLI arguments for `scripts/ux-gallery-jev.mjs`.
 * @param {string[]} argv
 */
export function parseJevArgs(argv) {
  const isEval = argv[0] === 'eval';
  const start = isEval ? 1 : 0;
  /** @type {string[]} */
  const pngs = [];
  let gallery = null;
  let out = null;
  let timeoutMs = JEV_IMAGE_TIMEOUT_MS;
  let json = false;
  let allowResize = true;

  for (let i = start; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') return { help: true };
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--no-resize') {
      allowResize = false;
      continue;
    }
    if (arg === '--gallery' || arg === '--png' || arg === '--out' || arg === '--timeout-ms') {
      const val = argv[++i];
      if (val === undefined || val.startsWith('--')) throw usage(`${arg} requires a value.`);
      if (arg === '--gallery') gallery = path.resolve(val);
      else if (arg === '--png') pngs.push(path.resolve(val));
      else if (arg === '--out') out = path.resolve(val);
      else if (arg === '--timeout-ms') {
        const parsed = Number(val);
        if (!Number.isFinite(parsed) || parsed < 1 || parsed > 120_000) {
          throw usage(`Invalid --timeout-ms "${val}". Expected a number between 1 and 120000.`);
        }
        timeoutMs = Math.round(parsed);
      }
      continue;
    }
    throw usage(`Unknown argument "${arg}".`);
  }

  if (isEval) {
    if (gallery || pngs.length > 0) throw usage('`eval` cannot be combined with --gallery or --png.');
    return { command: 'eval', out, timeoutMs, json, allowResize };
  }
  if (!gallery && pngs.length === 0) {
    throw usage('Provide --gallery <dir>, at least one --png <file>, or `eval`.');
  }
  if (gallery && pngs.length > 0) {
    throw usage('Use either --gallery <dir> or --png <file>, not both.');
  }
  return { command: 'check', gallery, pngs, out, timeoutMs, json, allowResize };
}

/**
 * Execute the CLI command. Always fails open (returns exit code 0) on runtime/API/dimension errors.
 * Only invalid CLI usage throws/returns exit code 2.
 *
 * @param {string[]} argv
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   fetchImpl?: typeof fetch,
 *   renderPng?: any,
 *   stdout?: (s: string) => void,
 *   stderr?: (s: string) => void,
 * }} [deps]
 * @returns {Promise<number>}
 */
export async function runJevCli(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((s) => process.stdout.write(s));
  const stderr = deps.stderr ?? ((s) => process.stderr.write(s));

  let opts;
  try {
    opts = parseJevArgs(argv);
  } catch (err) {
    const msg = redactSmokeText(err instanceof Error ? err.message : String(err));
    stderr(`${msg}\n`);
    return /** @type {any} */ (err)?.exitCode || 2;
  }

  if (opts.help) {
    stdout(`${HELP}\n`);
    return 0;
  }

  const apiKey = env.TYPESAFE_API_KEY;

  if (opts.command === 'eval') {
    const outDir = opts.out || fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ux-jev-eval-'));
    try {
      const res = await runSeededEvaluation({
        outDir,
        apiKey,
        fetchImpl: deps.fetchImpl,
        renderPng: deps.renderPng,
        timeoutMs: opts.timeoutMs,
        log: (line) => stderr(`${line}\n`),
      });
      for (const w of res.report.warnings) stderr(`warning: ${w}\n`);
      if (opts.json) {
        stdout(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        stdout(formatOutlierSummary(res.report));
        const c = res.comparison;
        stdout(
          `Seeded eval (${c.sampleCount} frames): BEFORE det P=${c.beforeDeterministic.precision} R=${c.beforeDeterministic.recall} · AFTER combined P=${c.afterCombined.precision} R=${c.afterCombined.recall} · Jev-only catches: ${c.jevOnlyCatches.length} · Dimmed backdrop FP: ${c.dimmedBackdropFalsePositives.length} · Output: ${path.join(outDir, 'seeded-eval.json')}\n`
        );
      }
    } catch (err) {
      const safe = redactSmokeText(err instanceof Error ? err.message : String(err), {
        extraTokens: apiKey ? [apiKey] : [],
      });
      stderr(`warning: seeded evaluation failed open: ${safe}\n`);
    }
    return 0;
  }

  let frames;
  /** @type {string[]} */
  const loadWarnings = [];
  try {
    const extraSecretTokens = typeof apiKey === 'string' && apiKey.length >= 4 ? [apiKey] : [];
    frames = opts.gallery
      ? loadGalleryFrames(opts.gallery, { extraSecretTokens, warnings: loadWarnings })
      : loadStandalonePngFrames(opts.pngs);
  } catch (err) {
    const safe = redactSmokeText(err instanceof Error ? err.message : String(err), {
      extraTokens: apiKey ? [apiKey] : [],
    });
    const warnMsg = `failed to load input frames (fail-open): ${safe}`;
    stderr(`warning: ${warnMsg}\n`);
    const emptyReport = await evaluateVisualFrames([], { apiKey });
    emptyReport.warnings = [warnMsg];
    if (opts.out) {
      try {
        fs.mkdirSync(path.dirname(opts.out), { recursive: true, mode: 0o700 });
        writeFileAtomic(opts.out, `${JSON.stringify(emptyReport, null, 2)}\n`, { mode: 0o600, tmpPrefix: '.hm-ux-jev' });
      } catch (writeErr) {
        const safeWrite = redactSmokeText(writeErr instanceof Error ? writeErr.message : String(writeErr), {
          extraTokens: apiKey ? [apiKey] : [],
        });
        stderr(`warning: could not write report to ${opts.out} (fail-open): ${safeWrite}\n`);
      }
    }
    if (opts.json) stdout(`${JSON.stringify(emptyReport, null, 2)}\n`);
    else stdout(formatOutlierSummary(emptyReport));
    return 0;
  }

  const report = await evaluateVisualFrames(frames, {
    apiKey,
    fetchImpl: deps.fetchImpl,
    timeoutMs: opts.timeoutMs,
    allowResize: opts.allowResize,
  });
  if (loadWarnings.length > 0) {
    report.warnings = [...loadWarnings, ...report.warnings];
  }

  if (opts.out) {
    try {
      fs.mkdirSync(path.dirname(opts.out), { recursive: true, mode: 0o700 });
      writeFileAtomic(opts.out, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, tmpPrefix: '.hm-ux-jev' });
    } catch (err) {
      const safe = redactSmokeText(err instanceof Error ? err.message : String(err), {
        extraTokens: apiKey ? [apiKey] : [],
      });
      stderr(`warning: could not write report to ${opts.out} (fail-open): ${safe}\n`);
    }
  }

  for (const w of report.warnings) stderr(`warning: ${w}\n`);
  if (opts.json) stdout(`${JSON.stringify(report, null, 2)}\n`);
  else stdout(formatOutlierSummary(report));
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  runJevCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const apiKey = process.env.TYPESAFE_API_KEY;
      const safeErr = redactSmokeText(err?.message || String(err), {
        extraTokens: apiKey ? [apiKey] : [],
      }).replace(/[\r\n\x00-\x1f\x7f-\x9f]+/g, ' ');
      process.stderr.write(`warning: Jev visual check failed open: ${safeErr}\n`);
      process.exitCode = 0;
    }
  );
}

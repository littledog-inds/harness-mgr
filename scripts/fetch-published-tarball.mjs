#!/usr/bin/env node
/**
 * Fetch, SHA-512 verify, and safely extract the latest published `harness-mgr`
 * npm tarball without invoking `npm install` or running lifecycle scripts.
 *
 * Used by `.github/workflows/nightly-qa.yml` (`upgrade-rollback` matrix) so the
 * workflow stays free of unpinned `npm install` commands (Scorecard #928 / #1056).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const PACKAGE_NAME = 'harness-mgr';
const REGISTRY_ORIGIN = 'https://registry.npmjs.org';
const METADATA_URL = `${REGISTRY_ORIGIN}/${PACKAGE_NAME}/latest`;
const TARBALL_PATH_RE = /^\/harness-mgr\/-\/harness-mgr-[0-9A-Za-z._-]+\.tgz$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA512_SRI_RE = /^sha512-([A-Za-z0-9+/=]{88})$/;

const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const MAX_TARBALL_BYTES = 20 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 50 * 1024 * 1024;
const MAX_EXTRACTED_FILES = 2000;
const MAX_MEMBER_PATH_LENGTH = 4096;
const FETCH_TIMEOUT_MS = 60_000;

/**
 * Read a Fetch API response body up to `maxBytes` without buffering unbounded data.
 *
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
async function readBoundedBytes(response, maxBytes) {
  const contentLength = Number(response.headers?.get?.('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`Response content-length ${contentLength} exceeds cap ${maxBytes}`);
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(`Response body ${buf.length} exceeds cap ${maxBytes}`);
    return buf;
  }
  const reader = response.body.getReader();
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      total += chunk.length;
      if (total > maxBytes) {
        await reader.cancel('Response exceeded byte limit');
        throw new Error(`Response body exceeded cap ${maxBytes}`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/**
 * Validate npm registry metadata for `harness-mgr@latest`.
 *
 * @param {unknown} raw
 * @returns {{ version: string, tarballUrl: string, expectedSha512: Buffer }}
 */
export function validateRegistryMetadata(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Registry metadata must be a JSON object');
  }
  const meta = /** @type {Record<string, any>} */ (raw);
  if (meta.name !== PACKAGE_NAME) {
    throw new Error(`Unexpected package name: ${String(meta.name)}`);
  }
  if (typeof meta.version !== 'string' || !SEMVER_RE.test(meta.version)) {
    throw new Error(`Invalid package version: ${String(meta.version)}`);
  }
  if (meta.dependencies && typeof meta.dependencies === 'object' && Object.keys(meta.dependencies).length > 0) {
    throw new Error('Refusing tarball with unexpected runtime dependencies');
  }
  const tarballRaw = meta.dist?.tarball;
  if (typeof tarballRaw !== 'string') {
    throw new Error('Missing dist.tarball in registry metadata');
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(tarballRaw);
  } catch {
    throw new Error(`Invalid dist.tarball URL: ${tarballRaw}`);
  }
  if (
    parsedUrl.origin !== REGISTRY_ORIGIN ||
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.search ||
    parsedUrl.hash ||
    parsedUrl.pathname.includes('..') ||
    !TARBALL_PATH_RE.test(parsedUrl.pathname)
  ) {
    throw new Error(`Disallowed tarball URL: ${parsedUrl.href}`);
  }
  const integrity = meta.dist?.integrity;
  const sriMatch = typeof integrity === 'string' ? SHA512_SRI_RE.exec(integrity) : null;
  if (!sriMatch) {
    throw new Error('Missing or invalid sha512 dist.integrity in registry metadata');
  }
  const expectedSha512 = Buffer.from(sriMatch[1], 'base64');
  if (expectedSha512.length !== 64) {
    throw new Error('Decoded sha512 dist.integrity must be 64 bytes');
  }
  return {
    version: meta.version,
    tarballUrl: parsedUrl.href,
    expectedSha512,
  };
}

/**
 * Verify a tarball buffer against its expected 64-byte SHA-512 digest.
 *
 * @param {Buffer} tgzBytes
 * @param {Buffer} expectedSha512
 */
export function verifyTarballSha512(tgzBytes, expectedSha512) {
  if (!Buffer.isBuffer(tgzBytes) || !Buffer.isBuffer(expectedSha512) || expectedSha512.length !== 64) {
    throw new Error('Invalid tarball or expected SHA-512 digest');
  }
  const actual = crypto.createHash('sha512').update(tgzBytes).digest();
  if (actual.length !== expectedSha512.length || !crypto.timingSafeEqual(actual, expectedSha512)) {
    throw new Error(
      `SHA-512 integrity mismatch: expected sha512-${expectedSha512.toString('base64')}, got sha512-${actual.toString('base64')}`,
    );
  }
}

/**
 * Parse a PAX extended header payload (`<len> <key>=<value>\n`).
 *
 * @param {Buffer} data
 * @returns {Record<string, string>}
 */
function parsePaxHeader(data) {
  /** @type {Record<string, string>} */
  const out = {};
  let pos = 0;
  while (pos < data.length) {
    const sp = data.indexOf(0x20, pos);
    if (sp === -1) break;
    const lenText = data.subarray(pos, sp).toString('ascii');
    if (!/^\d+$/.test(lenText)) break;
    const len = Number.parseInt(lenText, 10);
    if (!Number.isInteger(len) || len <= sp - pos + 2 || pos + len > data.length || data[pos + len - 1] !== 0x0a) break;
    const rec = data.subarray(sp + 1, pos + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) {
      out[rec.slice(0, eq)] = rec.slice(eq + 1);
    }
    pos += len;
  }
  return out;
}

/**
 * Parse a TAR octal (or base-256) numeric field.
 *
 * @param {Buffer} field
 * @returns {number}
 */
function parseTarNumber(field) {
  if (field.length > 0 && (field[0] & 0x80) !== 0) {
    let val = 0;
    for (let i = 1; i < field.length; i++) {
      val = val * 256 + field[i];
    }
    return val;
  }
  const text = field.toString('ascii').replace(/\0.*$/, '').trim();
  if (!text) return 0;
  const parsed = Number.parseInt(text, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid TAR numeric field: ${text}`);
  }
  return parsed;
}

/**
 * Verify the standard 512-byte TAR header checksum (unsigned or signed byte sum).
 *
 * @param {Buffer} header
 */
function verifyTarHeaderChecksum(header) {
  const stored = parseTarNumber(header.subarray(148, 156));
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i++) {
    const b = i >= 148 && i < 156 ? 0x20 : header[i];
    unsignedSum += b;
    signedSum += b > 127 ? b - 256 : b;
  }
  if (stored !== unsignedSum && stored !== signedSum) {
    throw new Error(`Invalid TAR header checksum (stored=${stored}, computed=${unsignedSum})`);
  }
}

/**
 * Validate and strip the leading `package/` prefix from a TAR member path.
 *
 * @param {string} rawPath
 * @returns {string | null} Relative POSIX path inside `package/`, or `null` for the root `package/` dir itself.
 */
function sanitizeTarMemberPath(rawPath) {
  if (
    typeof rawPath !== 'string' ||
    !rawPath ||
    rawPath.length > MAX_MEMBER_PATH_LENGTH ||
    rawPath.includes('\0') ||
    rawPath.includes('\\')
  ) {
    throw new Error(`Unsafe TAR member path: ${JSON.stringify(typeof rawPath === 'string' ? rawPath.slice(0, 120) : rawPath)}`);
  }
  let p = rawPath;
  while (p.startsWith('./')) p = p.slice(2);
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) {
    throw new Error(`Absolute TAR member path rejected: ${rawPath}`);
  }
  let end = p.length;
  while (end > 0 && p.charCodeAt(end - 1) === 47) end -= 1;
  p = p.slice(0, end);
  if (p === 'package') return null;
  if (!p.startsWith('package/')) {
    throw new Error(`TAR member outside package/ prefix rejected: ${rawPath}`);
  }
  const rel = p.slice('package/'.length);
  const parts = rel.split('/');
  if (parts.length === 0 || parts.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes(':'))) {
    throw new Error(`Unsafe or traversal segment in TAR member rejected: ${rawPath}`);
  }
  return parts.join('/');
}

/**
 * Safely extract a verified npm `.tgz` buffer's `package/` contents into `destDir`.
 * Rejects symlinks, hardlinks, special devices, traversal segments, and zip bombs.
 *
 * @param {Buffer} tgzBytes
 * @param {string} destDir
 * @returns {{ filesExtracted: number, bytesExtracted: number }}
 */
export function extractVerifiedTarball(tgzBytes, destDir) {
  const tarBuf = zlib.gunzipSync(tgzBytes, { maxOutputLength: MAX_EXTRACTED_BYTES });
  const resolvedDest = path.resolve(destDir);
  if (fs.lstatSync(resolvedDest, { throwIfNoEntry: false })) {
    throw new Error(`Extraction destination already exists (refusing to overwrite): ${resolvedDest}`);
  }
  const parentDir = path.dirname(resolvedDest);
  fs.mkdirSync(parentDir, { recursive: true });

  const stagingDir = path.join(parentDir, `.hm-tarball-stage-${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(stagingDir, { mode: 0o700 });

  let offset = 0;
  let filesExtracted = 0;
  let bytesExtracted = 0;
  /** @type {Set<string>} */
  const createdDirs = new Set();
  /** @type {Record<string, string> | null} */
  let paxNext = null;
  /** @type {string | null} */
  let gnuLongName = null;

  /** @param {string} targetPath @param {string} label */
  const assertWithinStaging = (targetPath, label) => {
    const relCheck = path.relative(stagingDir, targetPath);
    if (!relCheck || relCheck === '..' || relCheck.startsWith(`..${path.sep}`) || path.isAbsolute(relCheck)) {
      throw new Error(`TAR member escaped staging directory: ${label}`);
    }
  };

  /** @param {string} relDirPosix */
  const ensureDirBounded = (relDirPosix) => {
    if (!relDirPosix) return;
    const parts = relDirPosix.split('/');
    let cur = '';
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      if (!createdDirs.has(cur)) {
        if (filesExtracted + createdDirs.size + 1 > MAX_EXTRACTED_FILES) {
          throw new Error(`TAR archive exceeded entry limit (${MAX_EXTRACTED_FILES})`);
        }
        const dirPath = path.resolve(stagingDir, ...cur.split('/'));
        assertWithinStaging(dirPath, cur);
        createdDirs.add(cur);
        fs.mkdirSync(dirPath, { mode: 0o755 });
      }
    }
  };

  try {
    while (offset < tarBuf.length) {
      if (offset + 512 > tarBuf.length) {
        throw new Error('Truncated TAR header at end of archive');
      }
      const header = tarBuf.subarray(offset, offset + 512);
      offset += 512;
      if (header.every((b) => b === 0)) {
        break;
      }
      verifyTarHeaderChecksum(header);

      const nameField = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
      const prefixField = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
      const rawType = header[156];
      const typeFlag = rawType === 0 ? '0' : String.fromCharCode(rawType);
      const mode = parseTarNumber(header.subarray(100, 108));
      let size = parseTarNumber(header.subarray(124, 136));
      if (paxNext && paxNext.size !== undefined) {
        if (!/^\d+$/.test(paxNext.size)) {
          throw new Error(`Invalid PAX size field: ${paxNext.size}`);
        }
        size = Number.parseInt(paxNext.size, 10);
      }

      const paddedSize = Math.ceil(size / 512) * 512;
      if (offset + paddedSize > tarBuf.length) {
        throw new Error('Truncated TAR member payload or padding');
      }
      const payload = tarBuf.subarray(offset, offset + size);
      offset += paddedSize;

      if (typeFlag === 'x') {
        paxNext = parsePaxHeader(payload);
        continue;
      }
      if (typeFlag === 'g') {
        const globalPax = parsePaxHeader(payload);
        for (const attr of ['path', 'size', 'linkpath']) {
          if (globalPax[attr] !== undefined) {
            throw new Error(`Unsupported global PAX attribute "${attr}"`);
          }
        }
        continue;
      }
      if (typeFlag === 'L') {
        if (payload.length > MAX_MEMBER_PATH_LENGTH + 1) {
          throw new Error(`GNU long name exceeds maximum length (${MAX_MEMBER_PATH_LENGTH})`);
        }
        gnuLongName = payload.toString('utf8').replace(/\0.*$/, '');
        continue;
      }

      const memberName = paxNext?.path ?? gnuLongName ?? (prefixField ? `${prefixField}/${nameField}` : nameField);
      paxNext = null;
      gnuLongName = null;

      if (typeFlag !== '0' && typeFlag !== '5') {
        throw new Error(`Unsupported or unsafe TAR entry type "${typeFlag}" for ${memberName}`);
      }

      const relPosix = sanitizeTarMemberPath(memberName);
      if (relPosix === null) continue;

      const outPath = path.resolve(stagingDir, ...relPosix.split('/'));
      assertWithinStaging(outPath, memberName);

      if (typeFlag === '5') {
        ensureDirBounded(relPosix);
        continue;
      }

      const relParent = relPosix.includes('/') ? relPosix.slice(0, relPosix.lastIndexOf('/')) : '';
      ensureDirBounded(relParent);

      filesExtracted += 1;
      bytesExtracted += size;
      if (filesExtracted + createdDirs.size > MAX_EXTRACTED_FILES) {
        throw new Error(`TAR archive exceeded entry limit (${MAX_EXTRACTED_FILES})`);
      }
      if (bytesExtracted > MAX_EXTRACTED_BYTES) {
        throw new Error(`TAR archive exceeded extracted byte limit (${MAX_EXTRACTED_BYTES})`);
      }

      const safeMode = (mode & 0o111) !== 0 ? 0o755 : 0o644;
      fs.writeFileSync(outPath, payload, { mode: safeMode, flag: 'wx' });
    }

    const hmBin = path.join(stagingDir, 'bin', 'hm.js');
    const hmBinStat = fs.lstatSync(hmBin, { throwIfNoEntry: false });
    if (!hmBinStat?.isFile()) {
      throw new Error('Extracted tarball is missing expected regular file bin/hm.js entrypoint');
    }

    if (fs.lstatSync(resolvedDest, { throwIfNoEntry: false })) {
      throw new Error(`Extraction destination already exists (refusing to overwrite): ${resolvedDest}`);
    }
    fs.renameSync(stagingDir, resolvedDest);
    return { filesExtracted, bytesExtracted };
  } catch (err) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Fetch `harness-mgr@latest` metadata, download its tarball, verify SHA-512, and extract into `destDir`.
 *
 * @param {{ destDir: string, fetchImpl?: typeof fetch }} opts
 * @returns {Promise<{ version: string, tarballUrl: string, filesExtracted: number, bytesExtracted: number }>}
 */
export async function installPublishedLatest({ destDir, fetchImpl = fetch }) {
  const metaRes = await fetchImpl(METADATA_URL, {
    redirect: 'error',
    headers: { Accept: 'application/json', 'User-Agent': 'harness-mgr-nightly-qa' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!metaRes.ok) {
    throw new Error(`Failed to fetch npm metadata (${metaRes.status})`);
  }
  const metaBytes = await readBoundedBytes(metaRes, MAX_METADATA_BYTES);
  const { version, tarballUrl, expectedSha512 } = validateRegistryMetadata(JSON.parse(metaBytes.toString('utf8')));

  const tgzRes = await fetchImpl(tarballUrl, {
    redirect: 'error',
    headers: { 'User-Agent': 'harness-mgr-nightly-qa' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!tgzRes.ok) {
    throw new Error(`Failed to download tarball (${tgzRes.status})`);
  }
  const tgzBytes = await readBoundedBytes(tgzRes, MAX_TARBALL_BYTES);
  verifyTarballSha512(tgzBytes, expectedSha512);
  const { filesExtracted, bytesExtracted } = extractVerifiedTarball(tgzBytes, destDir);
  return { version, tarballUrl, filesExtracted, bytesExtracted };
}

async function main() {
  const args = process.argv.slice(2);
  let destDir = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dest' && args[i + 1]) {
      destDir = args[++i];
    }
  }
  if (!destDir) {
    console.error('Usage: node scripts/fetch-published-tarball.mjs --dest <dir>');
    process.exit(2);
  }
  const result = await installPublishedLatest({ destDir });
  console.log(
    `[fetch-published-tarball] Installed harness-mgr@${result.version} (${result.filesExtracted} files, ${result.bytesExtracted} bytes, SHA-512 verified) -> ${path.resolve(destDir)}`,
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(`[fetch-published-tarball] ${err?.message || err}`);
    process.exit(1);
  });
}

import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { PLACEHOLDER_VERSION_RE, readBoundedFileBuffer, sanitizeVersion } from './shared.js';

const MAX_PLIST_BYTES = 2 * 1024 * 1024;
const MAX_BPLIST_OBJECTS = 100000;
const MAX_BPLIST_PAIRS = 4096;
const MAX_BPLIST_DECODED_CHARS = 256 * 1024;

function decodeXmlEntities(text) {
  if (typeof text !== 'string' || !text.includes('&')) return text || '';
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const cp = Number.parseInt(entity.slice(2), 16);
      if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) return String.fromCodePoint(cp);
      return match;
    }
    if (entity.startsWith('#')) {
      const cp = Number.parseInt(entity.slice(1), 10);
      if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) return String.fromCodePoint(cp);
      return match;
    }
    return match;
  });
}

function readXmlElementText(xml, startIdx, closeTagLower) {
  let i = startIdx;
  let out = '';
  const len = xml.length;
  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) return null;
    if (lt > i) {
      out += decodeXmlEntities(xml.slice(i, lt));
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const cdataEnd = xml.indexOf(']]>', lt + 9);
      if (cdataEnd === -1) return null;
      // Preserve CDATA text verbatim without XML entity decoding
      out += xml.slice(lt + 9, cdataEnd);
      i = cdataEnd + 3;
      continue;
    }
    if (xml.startsWith('<!--', lt)) {
      const commentEnd = xml.indexOf('-->', lt + 4);
      if (commentEnd === -1) return null;
      i = commentEnd + 3;
      continue;
    }
    const gt = xml.indexOf('>', lt + 1);
    if (gt === -1) return null;
    const rawTag = xml.slice(lt + 1, gt).trim().toLowerCase();
    if (rawTag === closeTagLower) {
      return { text: out, nextIdx: gt + 1 };
    }
    return null;
  }
  return null;
}

/**
 * Linear, ReDoS-safe parser for top-level `<dict>` scalar entries in an Apple XML Info.plist.
 */
export function parseXmlPlist(xmlText) {
  if (typeof xmlText !== 'string' || !xmlText.includes('<dict')) return null;
  const result = {};
  let sawTopDict = false;
  let dictDepth = 0;
  let arrayDepth = 0;
  let pendingKey = null;
  let i = 0;
  const len = xmlText.length;

  while (i < len) {
    const lt = xmlText.indexOf('<', i);
    if (lt === -1) break;

    if (xmlText.startsWith('<!--', lt)) {
      const end = xmlText.indexOf('-->', lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    if (xmlText.startsWith('<![CDATA[', lt)) {
      const end = xmlText.indexOf(']]>', lt + 9);
      if (end === -1) break;
      i = end + 3;
      continue;
    }

    const gt = xmlText.indexOf('>', lt + 1);
    if (gt === -1) break;
    i = gt + 1;

    const rawTag = xmlText.slice(lt + 1, gt).trim();
    if (!rawTag || rawTag.startsWith('?') || rawTag.startsWith('!')) continue;

    const isClose = rawTag.startsWith('/');
    const isSelfClose = !isClose && rawTag.endsWith('/');
    const namePart = (isClose ? rawTag.slice(1) : isSelfClose ? rawTag.slice(0, -1) : rawTag)
      .trim()
      .split(/\s+/)[0]
      .toLowerCase();

    if (namePart === 'dict') {
      if (isClose) {
        if (dictDepth > 0) dictDepth--;
      } else if (!isSelfClose) {
        if (dictDepth === 1 && arrayDepth === 0) pendingKey = null;
        dictDepth++;
        if (dictDepth === 1 && arrayDepth === 0) sawTopDict = true;
      } else if (dictDepth === 1 && arrayDepth === 0) {
        pendingKey = null;
      }
      continue;
    }

    if (namePart === 'array') {
      if (isClose) {
        if (arrayDepth > 0) arrayDepth--;
      } else if (!isSelfClose) {
        if (dictDepth === 1 && arrayDepth === 0) pendingKey = null;
        arrayDepth++;
      } else if (dictDepth === 1 && arrayDepth === 0) {
        pendingKey = null;
      }
      continue;
    }

    if (dictDepth !== 1 || arrayDepth !== 0 || isClose) continue;

    if (namePart === 'key') {
      if (isSelfClose) {
        pendingKey = null;
        continue;
      }
      const parsed = readXmlElementText(xmlText, i, '/key');
      if (!parsed) return null;
      i = parsed.nextIdx;
      const keyName = parsed.text.trim();
      pendingKey = keyName || null;
      continue;
    }

    if (pendingKey !== null) {
      if (namePart === 'string' || namePart === 'integer' || namePart === 'real') {
        if (isSelfClose) {
          result[pendingKey] = '';
          pendingKey = null;
          continue;
        }
        const parsed = readXmlElementText(xmlText, i, `/${namePart}`);
        if (!parsed) return null;
        i = parsed.nextIdx;
        result[pendingKey] = parsed.text.trim();
        pendingKey = null;
        continue;
      }
      // Non-string scalar value (<true/>, <false/>, <data>, <date>): consume key cleanly
      pendingKey = null;
    }
  }

  return sawTopDict ? result : null;
}

function readBplistUIntBE(buf, pos, size) {
  if (pos < 0 || pos + size > buf.length) return null;
  if (size === 1) return buf.readUInt8(pos);
  if (size === 2) return buf.readUInt16BE(pos);
  if (size === 4) return buf.readUInt32BE(pos);
  if (size === 8) {
    const big = buf.readBigUInt64BE(pos);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(big);
  }
  return null;
}

function readBplistLength(buf, pos, info, limit) {
  if (info !== 0x0f) {
    return { count: info, nextPos: pos + 1 };
  }
  if (pos + 2 > limit) return null;
  const intMarker = buf[pos + 1];
  if ((intMarker >> 4) !== 0x1) return null;
  const pow = intMarker & 0x0f;
  if (pow > 3) return null;
  const intSize = 1 << pow;
  if (pos + 2 + intSize > limit) return null;
  const count = readBplistUIntBE(buf, pos + 2, intSize);
  if (count === null) return null;
  return { count, nextPos: pos + 2 + intSize };
}

function readBplistScalar(buf, objIdx, offsetTableOffset, offsetIntSize, numObjects) {
  if (objIdx === null || objIdx < 0 || objIdx >= numObjects) return null;
  const pos = readBplistUIntBE(buf, offsetTableOffset + objIdx * offsetIntSize, offsetIntSize);
  if (pos === null || pos < 8 || pos >= offsetTableOffset) return null;

  const marker = buf[pos];
  const type = marker >> 4;
  const info = marker & 0x0f;

  // ASCII string (0x5)
  if (type === 0x5) {
    const lenInfo = readBplistLength(buf, pos, info, offsetTableOffset);
    if (!lenInfo || lenInfo.count > MAX_BPLIST_DECODED_CHARS || lenInfo.nextPos + lenInfo.count > offsetTableOffset) {
      return null;
    }
    return buf.toString('latin1', lenInfo.nextPos, lenInfo.nextPos + lenInfo.count);
  }

  // UTF-16BE string (0x6)
  if (type === 0x6) {
    const lenInfo = readBplistLength(buf, pos, info, offsetTableOffset);
    if (!lenInfo || lenInfo.count > MAX_BPLIST_DECODED_CHARS) return null;
    const byteLen = lenInfo.count * 2;
    if (lenInfo.nextPos + byteLen > offsetTableOffset) return null;
    const swapped = Buffer.allocUnsafe(byteLen);
    for (let j = 0; j < byteLen; j += 2) {
      swapped[j] = buf[lenInfo.nextPos + j + 1];
      swapped[j + 1] = buf[lenInfo.nextPos + j];
    }
    return swapped.toString('utf16le');
  }

  // Integer (0x1)
  if (type === 0x1) {
    if (info > 3) return null;
    const byteLen = 1 << info;
    if (pos + 1 + byteLen > offsetTableOffset) return null;
    if (byteLen === 8) return buf.readBigInt64BE(pos + 1).toString();
    const n = readBplistUIntBE(buf, pos + 1, byteLen);
    return n === null ? null : String(n);
  }

  return null;
}

/**
 * Pure-Node, bounds-checked reader for top-level string/integer entries of Apple `bplist00` binary plists.
 */
export function parseBinaryPlist(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 40) return null;
  if (buf.subarray(0, 8).toString('ascii') !== 'bplist00') return null;

  const trailerOff = buf.length - 32;
  const offsetIntSize = buf[trailerOff + 6];
  const objectRefSize = buf[trailerOff + 7];
  const validSizes = new Set([1, 2, 4, 8]);
  if (!validSizes.has(offsetIntSize) || !validSizes.has(objectRefSize)) return null;

  const numObjects = readBplistUIntBE(buf, trailerOff + 8, 8);
  const topObject = readBplistUIntBE(buf, trailerOff + 16, 8);
  const offsetTableOffset = readBplistUIntBE(buf, trailerOff + 24, 8);
  if (
    numObjects === null ||
    topObject === null ||
    offsetTableOffset === null ||
    numObjects < 1 ||
    numObjects > MAX_BPLIST_OBJECTS ||
    topObject >= numObjects ||
    offsetTableOffset < 8 ||
    offsetTableOffset + numObjects * offsetIntSize > trailerOff
  ) {
    return null;
  }

  const topPos = readBplistUIntBE(buf, offsetTableOffset + topObject * offsetIntSize, offsetIntSize);
  if (topPos === null || topPos < 8 || topPos >= offsetTableOffset) return null;

  const marker = buf[topPos];
  if ((marker >> 4) !== 0xd) return null; // Top object must be a dict
  const lenInfo = readBplistLength(buf, topPos, marker & 0x0f, offsetTableOffset);
  if (!lenInfo) return null;

  const pairCount = lenInfo.count;
  const refsBytes = pairCount * 2 * objectRefSize;
  if (pairCount > numObjects || pairCount > MAX_BPLIST_PAIRS || lenInfo.nextPos + refsBytes > offsetTableOffset) {
    return null;
  }

  const scalarCache = new Map();
  let totalDecodedChars = 0;
  const getCachedScalar = (objIdx) => {
    if (objIdx === null) return null;
    if (scalarCache.has(objIdx)) return scalarCache.get(objIdx);
    const rawVal = readBplistScalar(buf, objIdx, offsetTableOffset, offsetIntSize, numObjects);
    const val = typeof rawVal === 'string' ? rawVal.trim() : rawVal;
    if (typeof val === 'string') {
      totalDecodedChars += val.length;
      if (totalDecodedChars > MAX_BPLIST_DECODED_CHARS) return undefined;
    }
    scalarCache.set(objIdx, val);
    return val;
  };

  const result = {};
  for (let i = 0; i < pairCount; i++) {
    const keyRef = readBplistUIntBE(buf, lenInfo.nextPos + i * objectRefSize, objectRefSize);
    const valRef = readBplistUIntBE(buf, lenInfo.nextPos + (pairCount + i) * objectRefSize, objectRefSize);
    const key = getCachedScalar(keyRef);
    if (key === undefined) return null;
    if (typeof key !== 'string' || !key) continue;
    const val = getCachedScalar(valRef);
    if (val === undefined) return null;
    if (typeof val === 'string') {
      result[key] = val;
    }
  }
  return result;
}

/**
 * Parse a macOS `.app/Contents/Info.plist` file (supports XML and binary `bplist00` natively,
 * with a safe `/usr/bin/plutil` fallback on macOS for exotic formats).
 * @feature subprocess
 * @boundary Runs the system plist converter with shell: false when a macOS Info.plist cannot be parsed natively.
 */
export function parseInfoPlist(plistPath, opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return null;
  if (!plistPath || typeof plistPath !== 'string') return null;
  const fsOps = opts.fs || fs;
  const platform = opts.platform || process.platform;
  const runSync = typeof opts.spawnSync === 'function' ? opts.spawnSync : spawnSync;

  const buf = readBoundedFileBuffer(plistPath, MAX_PLIST_BYTES, fsOps);
  if (!buf || signal?.aborted) return null;

  let dict = null;
  let fromBoundedBytes = false;
  if (buf.length >= 8 && buf.subarray(0, 8).toString('ascii') === 'bplist00') {
    dict = parseBinaryPlist(buf);
    if (dict) fromBoundedBytes = true;
  } else {
    dict = parseXmlPlist(buf.toString('utf8'));
    if (dict) fromBoundedBytes = true;
  }

  if (!dict && platform === 'darwin' && !signal?.aborted) {
    try {
      if (fsOps.existsSync('/usr/bin/plutil')) {
        const res = opts.strictSingleRead
          ? runSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '--', '-'], {
              input: buf,
              encoding: 'utf8',
              timeout: 2000,
              shell: false,
              stdio: ['pipe', 'pipe', 'ignore'],
            })
          : runSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '--', plistPath], {
              encoding: 'utf8',
              timeout: 2000,
              shell: false,
              stdio: ['ignore', 'pipe', 'ignore'],
            });
        if (!res?.error && res?.status === 0 && res.stdout) {
          dict = parseXmlPlist(res.stdout);
          if (dict && opts.strictSingleRead) fromBoundedBytes = true;
        }
      }
    } catch { /* ignore unavailable or failing plutil fallback */ }
  }

  if (!dict || typeof dict !== 'object') return null;

  const rawShort = sanitizeVersion(dict.CFBundleShortVersionString);
  const rawBundle = sanitizeVersion(dict.CFBundleVersion);
  const shortVersion = rawShort && !PLACEHOLDER_VERSION_RE.test(rawShort) ? rawShort : null;
  const bundleVersion = rawBundle && !PLACEHOLDER_VERSION_RE.test(rawBundle) ? rawBundle : null;
  const placeholderVersion = Boolean(!shortVersion && !bundleVersion && (rawShort || rawBundle));
  const executable =
    typeof dict.CFBundleExecutable === 'string' && dict.CFBundleExecutable.trim()
      ? dict.CFBundleExecutable.trim()
      : null;
  const bundleId =
    typeof dict.CFBundleIdentifier === 'string' && dict.CFBundleIdentifier.trim()
      ? dict.CFBundleIdentifier.trim()
      : null;

  return {
    version: shortVersion || bundleVersion || null,
    shortVersion,
    bundleVersion,
    placeholderVersion,
    executable,
    bundleId,
    fromBoundedBytes,
  };
}

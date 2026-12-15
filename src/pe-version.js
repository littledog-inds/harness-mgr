// @ts-check
// Pure-Node read-only Windows PE VS_VERSIONINFO reader (ProductVersion / FileVersion) (#1018).
// Extracts version strings directly from PE `.rsrc` RT_VERSION resources without executing the binary.

import fs from 'node:fs';
import { isUncPathEntry } from './rex-sandbox.js';

const RT_VERSION = 16;
const VS_FFI_SIGNATURE = 0xfeef04bd;
const MAX_PE_OFFSET = 1024 * 1024;
const MAX_SECTIONS = 96;
const MAX_RSRC_ENTRIES = 512;
const MAX_VERSION_RESOURCE_BYTES = 256 * 1024;

function sanitizePeVersion(raw) {
  if (!raw) return null;
  const cleaned = String(raw)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .trim()
    .replace(/^v(?=\d)/i, '')
    .slice(0, 64);
  return cleaned && !/^0+(?:\.0+)*$/.test(cleaned) ? cleaned : null;
}

function align4(n) {
  return (n + 3) & ~3;
}

function readUtf16Z(buf, start, end) {
  let pos = start;
  while (pos + 1 < end) {
    if (buf[pos] === 0 && buf[pos + 1] === 0) {
      return {
        text: buf.subarray(start, pos).toString('utf16le'),
        next: pos + 2,
      };
    }
    pos += 2;
  }
  return {
    text: buf.subarray(start, end).toString('utf16le'),
    next: end,
  };
}

function readVersionBlockHeader(buf, offset, limit) {
  if (offset < 0 || offset + 6 > limit) return null;
  const wLength = buf.readUInt16LE(offset);
  const wValueLength = buf.readUInt16LE(offset + 2);
  const wType = buf.readUInt16LE(offset + 4);
  if (wLength < 6) return null;
  const blockEnd = Math.min(limit, offset + wLength);
  if (blockEnd <= offset + 6) return null;
  const key = readUtf16Z(buf, offset + 6, blockEnd);
  const valueStart = align4(key.next);
  return {
    wLength,
    wValueLength,
    wType,
    key: key.text,
    valueStart,
    blockEnd,
  };
}

function parseVersionInfoResource(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 40) return null;
  const root = readVersionBlockHeader(buf, 0, buf.length);
  if (!root || root.key !== 'VS_VERSION_INFO') return null;

  let fixedProductVer = null;
  let fixedFileVer = null;
  if (root.wValueLength >= 52 && root.valueStart + 52 <= root.blockEnd) {
    const sig = buf.readUInt32LE(root.valueStart);
    if (sig === VS_FFI_SIGNATURE) {
      const fMs = buf.readUInt32LE(root.valueStart + 8);
      const fLs = buf.readUInt32LE(root.valueStart + 12);
      const pMs = buf.readUInt32LE(root.valueStart + 16);
      const pLs = buf.readUInt32LE(root.valueStart + 20);
      fixedProductVer = sanitizePeVersion(`${pMs >>> 16}.${pMs & 0xffff}.${pLs >>> 16}.${pLs & 0xffff}`);
      fixedFileVer = sanitizePeVersion(`${fMs >>> 16}.${fMs & 0xffff}.${fLs >>> 16}.${fLs & 0xffff}`);
    }
  }

  let productVersion = null;
  let fileVersion = null;
  let pos = align4(root.valueStart + root.wValueLength);
  while (pos + 6 <= root.blockEnd) {
    const child = readVersionBlockHeader(buf, pos, root.blockEnd);
    if (!child) break;
    if (child.key === 'StringFileInfo') {
      let tblPos = child.valueStart;
      while (tblPos + 6 <= child.blockEnd) {
        const tbl = readVersionBlockHeader(buf, tblPos, child.blockEnd);
        if (!tbl) break;
        let strPos = tbl.valueStart;
        while (strPos + 6 <= tbl.blockEnd) {
          const str = readVersionBlockHeader(buf, strPos, tbl.blockEnd);
          if (!str) break;
          if (str.wType === 1 && str.wValueLength > 0 && str.valueStart < str.blockEnd) {
            const valBytes = Math.min(str.wValueLength * 2, str.blockEnd - str.valueStart);
            const rawVal = buf.subarray(str.valueStart, str.valueStart + valBytes).toString('utf16le').replace(/\0+$/, '');
            const clean = sanitizePeVersion(rawVal);
            if (clean) {
              if (str.key === 'ProductVersion' && !productVersion) productVersion = clean;
              else if (str.key === 'FileVersion' && !fileVersion) fileVersion = clean;
            }
          }
          const nextStr = align4(str.blockEnd);
          if (nextStr <= strPos) break;
          strPos = nextStr;
        }
        const nextTbl = align4(tbl.blockEnd);
        if (nextTbl <= tblPos) break;
        tblPos = nextTbl;
      }
    }
    const nextChild = align4(child.blockEnd);
    if (nextChild <= pos) break;
    pos = nextChild;
  }

  return productVersion || fileVersion || fixedProductVer || fixedFileVer || null;
}

function readResourceDirEntries(readSlice, dirOffset) {
  const hdr = readSlice(dirOffset, 16);
  if (!hdr || hdr.length < 16) return null;
  const namedCount = hdr.readUInt16LE(12);
  const idCount = hdr.readUInt16LE(14);
  const total = namedCount + idCount;
  if (total <= 0 || total > MAX_RSRC_ENTRIES) return null;
  const entriesBuf = readSlice(dirOffset + 16, total * 8);
  if (!entriesBuf || entriesBuf.length < total * 8) return null;
  const entries = [];
  for (let i = 0; i < total; i++) {
    entries.push({
      isNamed: i < namedCount,
      nameOrId: entriesBuf.readUInt32LE(i * 8),
      dataOrSubdir: entriesBuf.readUInt32LE(i * 8 + 4),
    });
  }
  return entries;
}

function extractPeVersionViaReader(readSlice) {
  const dos = readSlice(0, 64);
  if (!dos || dos.length < 64 || dos[0] !== 0x4d || dos[1] !== 0x5a) return null;
  const peOffset = dos.readUInt32LE(0x3c);
  if (peOffset <= 0 || peOffset > MAX_PE_OFFSET) return null;

  const peCoff = readSlice(peOffset, 24);
  if (!peCoff || peCoff.length < 24) return null;
  if (peCoff[0] !== 0x50 || peCoff[1] !== 0x45 || peCoff[2] !== 0x00 || peCoff[3] !== 0x00) return null;
  const numberOfSections = peCoff.readUInt16LE(6);
  const sizeOfOptionalHeader = peCoff.readUInt16LE(20);
  if (numberOfSections === 0 || numberOfSections > MAX_SECTIONS || sizeOfOptionalHeader < 112) return null;

  const optOffset = peOffset + 24;
  const opt = readSlice(optOffset, Math.min(sizeOfOptionalHeader, 256));
  if (!opt || opt.length < 112) return null;
  const magic = opt.readUInt16LE(0);
  let dataDirRel;
  let numRvaOffset;
  if (magic === 0x010b) {
    numRvaOffset = 92;
    dataDirRel = 96;
  } else if (magic === 0x020b) {
    numRvaOffset = 108;
    dataDirRel = 112;
  } else {
    return null;
  }
  if (opt.length < dataDirRel + 24) return null;
  const numRva = opt.readUInt32LE(numRvaOffset);
  if (numRva < 3) return null;
  const rsrcRva = opt.readUInt32LE(dataDirRel + 16);
  const rsrcSize = opt.readUInt32LE(dataDirRel + 20);
  if (rsrcRva === 0 || rsrcSize === 0) return null;

  const secOffset = optOffset + sizeOfOptionalHeader;
  const secBuf = readSlice(secOffset, numberOfSections * 40);
  if (!secBuf || secBuf.length < numberOfSections * 40) return null;
  const sections = [];
  for (let i = 0; i < numberOfSections; i++) {
    const base = i * 40;
    sections.push({
      virtualSize: secBuf.readUInt32LE(base + 8),
      virtualAddress: secBuf.readUInt32LE(base + 12),
      sizeOfRawData: secBuf.readUInt32LE(base + 16),
      pointerToRawData: secBuf.readUInt32LE(base + 20),
    });
  }

  const rvaToFileOffset = (rva) => {
    for (const s of sections) {
      const span = Math.max(s.virtualSize, s.sizeOfRawData);
      if (rva >= s.virtualAddress && rva < s.virtualAddress + span) {
        const delta = rva - s.virtualAddress;
        if (delta < s.sizeOfRawData) return s.pointerToRawData + delta;
      }
    }
    return -1;
  };

  const rsrcBase = rvaToFileOffset(rsrcRva);
  if (rsrcBase < 0) return null;

  // Level 1: Resource Type -> RT_VERSION (16)
  const level1 = readResourceDirEntries(readSlice, rsrcBase);
  if (!level1) return null;
  const verType = level1.find((e) => !e.isNamed && e.nameOrId === RT_VERSION && (e.dataOrSubdir & 0x80000000) !== 0);
  if (!verType) return null;

  // Level 2: Resource Name/ID -> first subdir
  const level2 = readResourceDirEntries(readSlice, rsrcBase + (verType.dataOrSubdir & 0x7fffffff));
  if (!level2) return null;
  const verName = level2.find((e) => (e.dataOrSubdir & 0x80000000) !== 0);
  if (!verName) return null;

  // Level 3: Resource Language -> first data entry
  const level3 = readResourceDirEntries(readSlice, rsrcBase + (verName.dataOrSubdir & 0x7fffffff));
  if (!level3) return null;
  const verLang = level3.find((e) => (e.dataOrSubdir & 0x80000000) === 0);
  if (!verLang) return null;

  const dataEntry = readSlice(rsrcBase + verLang.dataOrSubdir, 16);
  if (!dataEntry || dataEntry.length < 16) return null;
  const dataRva = dataEntry.readUInt32LE(0);
  const dataSize = dataEntry.readUInt32LE(4);
  if (dataSize === 0 || dataSize > MAX_VERSION_RESOURCE_BYTES) return null;

  const dataFileOffset = rvaToFileOffset(dataRva);
  if (dataFileOffset < 0) return null;
  const versionBuf = readSlice(dataFileOffset, dataSize);
  if (!versionBuf || versionBuf.length < 40) return null;

  return parseVersionInfoResource(versionBuf);
}

/**
 * Parse PE `ProductVersion` / `FileVersion` from an in-memory PE buffer.
 *
 * @param {Buffer} buf
 * @returns {string | null}
 */
export function parsePeVersionBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 64) return null;
  const readSlice = (offset, length) => {
    if (offset < 0 || length <= 0 || offset >= buf.length) return null;
    const end = Math.min(buf.length, offset + length);
    return buf.subarray(offset, end);
  };
  return extractPeVersionViaReader(readSlice);
}

/**
 * Read PE `ProductVersion` (preferred) or `FileVersion` metadata from a Windows executable
 * without executing it or launching PowerShell. Rejects UNC paths before touching the filesystem.
 *
 * @param {string} filePath
 * @param {{ fs?: any }} [opts]
 * @returns {string | null}
 */
export function readPeVersion(filePath, opts = {}) {
  if (typeof filePath !== 'string' || !filePath.trim() || isUncPathEntry(filePath)) return null;
  const fsOps = opts.fs || fs;
  if (typeof fsOps.openSync === 'function' && typeof fsOps.readSync === 'function') {
    let fd = null;
    try {
      fd = fsOps.openSync(filePath, 'r');
      if (typeof fsOps.fstatSync === 'function' && !fsOps.fstatSync(fd).isFile()) return null;
      const readSlice = (offset, length) => {
        if (offset < 0 || length <= 0) return null;
        const out = Buffer.alloc(length);
        let total = 0;
        while (total < length) {
          const n = fsOps.readSync(fd, out, total, length - total, offset + total);
          if (n <= 0) break;
          total += n;
        }
        return total > 0 ? out.subarray(0, total) : null;
      };
      return extractPeVersionViaReader(readSlice);
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try { fsOps.closeSync(fd); } catch { /* ignore close error on read-only fd */ }
      }
    }
  }
  try {
    const raw = fsOps.readFileSync(filePath);
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'latin1');
    return parsePeVersionBuffer(buf);
  } catch {
    return null;
  }
}

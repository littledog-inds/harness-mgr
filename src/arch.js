import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { IS_WSL } from './platform.js';
import { nativePathEntry } from './inventory-cache.js';

let cachedMacHostArch = null;

/**
 * Determine true host OS architecture:
 * - Windows: handles Node running under WoW64/Prism emulation via PROCESSOR_ARCHITEW6432
 * - macOS: detects Rosetta 2 translation (`sysctl.proc_translated === 1`) so x64 Node
 *   running on Apple Silicon still reports `arm64`.
 * @feature subprocess
 * @boundary Runs a short host command to detect the true OS architecture under emulation.
 */
export function getHostArch(opts = {}) {
  const hasOverrides = Boolean(opts && Object.keys(opts).length > 0);
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;

  if (platform === 'win32') {
    const wow = (env.PROCESSOR_ARCHITEW6432 || '').toUpperCase();
    const proc = (env.PROCESSOR_ARCHITECTURE || '').toUpperCase();
    const raw = wow || proc;
    if (raw === 'ARM64') return 'arm64';
    if (raw === 'AMD64' || raw === 'X64') return 'x64';
    if (raw === 'X86') return 'x86';
  }

  const rawArch = opts.arch || os.arch();
  const normalized = rawArch === 'ia32' ? 'x86' : rawArch;

  if (platform === 'darwin') {
    if (!hasOverrides && cachedMacHostArch !== null) {
      return cachedMacHostArch;
    }
    let detected = normalized;
    if (detected === 'x64') {
      const runSync = typeof opts.spawnSync === 'function' ? opts.spawnSync : spawnSync;
      try {
        const res = runSync('/usr/sbin/sysctl', ['-n', 'sysctl.proc_translated'], {
          encoding: 'utf8',
          timeout: 1000,
          shell: false,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        if (!res?.error && res?.status === 0 && String(res.stdout || '').trim() === '1') {
          detected = 'arm64';
        }
      } catch {}
    }
    if (!hasOverrides) {
      cachedMacHostArch = detected;
    }
    return detected;
  }

  return normalized;
}

function readPeArchFromFd(fd, fsOps = fs) {
  const dos = Buffer.alloc(64);
  if (fsOps.readSync(fd, dos, 0, 64, 0) < 64) return null;
  if (dos[0] !== 0x4d || dos[1] !== 0x5a) return null; // 'MZ'
  const peOffset = dos.readUInt32LE(0x3c);
  if (peOffset <= 0 || peOffset > 1024 * 1024) return null;
  const pe = Buffer.alloc(6);
  if (fsOps.readSync(fd, pe, 0, 6, peOffset) < 6) return null;
  if (pe[0] !== 0x50 || pe[1] !== 0x45 || pe[2] !== 0x00 || pe[3] !== 0x00) return null; // 'PE\0\0'
  const machine = pe.readUInt16LE(4);
  if (machine === 0xaa64) return 'arm64';
  if (machine === 0x8664) return 'x64';
  if (machine === 0xa641) return 'arm64ec';
  if (machine === 0x014c) return 'x86';
  return `0x${machine.toString(16)}`;
}

export function getReadNonBlockFlags(fsOps = fs) {
  const rdonly =
    typeof fsOps?.constants?.O_RDONLY === 'number'
      ? fsOps.constants.O_RDONLY
      : typeof fs.constants?.O_RDONLY === 'number'
        ? fs.constants.O_RDONLY
        : 0;
  const nonblock =
    typeof fsOps?.constants?.O_NONBLOCK === 'number'
      ? fsOps.constants.O_NONBLOCK
      : typeof fs.constants?.O_NONBLOCK === 'number'
        ? fs.constants.O_NONBLOCK
        : 0;
  return rdonly | nonblock;
}

/**
 * Read the PE COFF Machine field of a Windows executable (.exe/.dll) in <1ms.
 */
export function readPeArch(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, getReadNonBlockFlags(fs));
    if (!fs.fstatSync(fd).isFile()) return null;
    return readPeArchFromFd(fd, fs);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function readElfArchFromFd(fd, fsOps = fs) {
  const hdr = Buffer.alloc(20);
  if (fsOps.readSync(fd, hdr, 0, 20, 0) < 20) return null;
  if (hdr[0] !== 0x7f || hdr[1] !== 0x45 || hdr[2] !== 0x4c || hdr[3] !== 0x46) return null; // \x7fELF
  const is64Bit = hdr[4] === 2;
  const isLittleEndian = hdr[5] !== 2;
  const machine = isLittleEndian ? hdr.readUInt16LE(18) : hdr.readUInt16BE(18);
  if (machine === 0x00b7) return 'arm64';   // EM_AARCH64
  if (machine === 0x003e) return 'x64';     // EM_X86_64
  if (machine === 0x0003) return 'x86';     // EM_386
  if (machine === 0x0028) return 'arm';     // EM_ARM
  if (machine === 0x00f3) return 'riscv64'; // EM_RISCV
  if (machine === 0x0015) return 'ppc64';   // EM_PPC64
  if (machine === 0x0014) return 'ppc';     // EM_PPC
  if (machine === 0x0016 && is64Bit) return 's390x';   // EM_S390 (64-bit)
  if (machine === 0x0102 && is64Bit) return 'loong64'; // EM_LOONGARCH (64-bit)
  return `0x${machine.toString(16)}`;
}

/**
 * Read the ELF e_machine field of a Linux binary in <1ms with zero dependencies.
 */
export function readElfArch(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, getReadNonBlockFlags(fs));
    if (!fs.fstatSync(fd).isFile()) return null;
    return readElfArchFromFd(fd, fs);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

const MACHO_MAX_FAT_ARCHES = 32;

function mapMachOCpuType(cpuType) {
  const u = cpuType >>> 0;
  if (u === 0x0100000c) return 'arm64';    // CPU_TYPE_ARM64
  if (u === 0x0200000c) return 'arm64_32'; // CPU_TYPE_ARM64_32
  if (u === 0x01000007) return 'x64';      // CPU_TYPE_X86_64
  if (u === 0x00000007) return 'x86';      // CPU_TYPE_X86
  if (u === 0x0000000c) return 'arm';      // CPU_TYPE_ARM
  if (u === 0x01000012) return 'ppc64';    // CPU_TYPE_POWERPC64
  if (u === 0x00000012) return 'ppc';      // CPU_TYPE_POWERPC
  return null;
}

function readMachOArchFromFd(fd, fsOps = fs) {
  const hdr = Buffer.alloc(8);
  if (fsOps.readSync(fd, hdr, 0, 8, 0) < 8) return null;
  const magicBE = hdr.readUInt32BE(0);

  // Thin Mach-O 64-bit / 32-bit little-endian (MH_CIGAM_64 / MH_CIGAM)
  if (magicBE === 0xcffaedfe || magicBE === 0xcefaedfe) {
    const cpuType = hdr.readUInt32LE(4);
    return mapMachOCpuType(cpuType) || `0x${(cpuType >>> 0).toString(16)}`;
  }

  // Thin Mach-O 64-bit / 32-bit big-endian (MH_MAGIC_64 / MH_MAGIC)
  if (magicBE === 0xfeedfacf || magicBE === 0xfeedface) {
    const cpuType = hdr.readUInt32BE(4);
    return mapMachOCpuType(cpuType) || `0x${(cpuType >>> 0).toString(16)}`;
  }

  // Universal / Fat Mach-O 32-bit or 64-bit (FAT_MAGIC / FAT_CIGAM / FAT_MAGIC_64 / FAT_CIGAM_64)
  const isFat32BE = magicBE === 0xcafebabe;
  const isFat32LE = magicBE === 0xbebafeca;
  const isFat64BE = magicBE === 0xcafebabf;
  const isFat64LE = magicBE === 0xbfbafeca;
  if (!isFat32BE && !isFat32LE && !isFat64BE && !isFat64LE) return null;

  const isLE = isFat32LE || isFat64LE;
  const entrySize = isFat64BE || isFat64LE ? 32 : 20;
  const nfat = isLE ? hdr.readUInt32LE(4) : hdr.readUInt32BE(4);
  if (nfat < 1 || nfat > MACHO_MAX_FAT_ARCHES) return null;

  const tableLen = nfat * entrySize;
  const table = Buffer.alloc(tableLen);
  if (fsOps.readSync(fd, table, 0, tableLen, 8) < tableLen) return null;

  const slices = new Set();
  for (let i = 0; i < nfat; i++) {
    const cpuType = isLE ? table.readUInt32LE(i * entrySize) : table.readUInt32BE(i * entrySize);
    const mapped = mapMachOCpuType(cpuType);
    if (!mapped) return null;
    slices.add(mapped);
  }

  const unique = [...slices];
  if (unique.length === 1) return unique[0];
  if (unique.includes('arm64') && unique.includes('x64')) return 'universal';
  return `universal(${unique.join(',')})`;
}

/**
 * Read the Mach-O architecture of a macOS thin (32/64-bit) or Universal/Fat binary in <1ms
 * with zero dependencies. Distinguishes Mach-O fat headers from Java .class files (0xcafebabe).
 */
export function readMachOArch(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, getReadNonBlockFlags(fs));
    if (!fs.fstatSync(fd).isFile()) return null;
    return readMachOArchFromFd(fd, fs);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function readNativeBinaryArchFromFd(fd, platform, fsOps = fs) {
  if (platform === 'win32') return readPeArchFromFd(fd, fsOps);
  if (platform === 'darwin') return readMachOArchFromFd(fd, fsOps);
  return readElfArchFromFd(fd, fsOps);
}

const DEFAULT_LINUX_BINFMT_DIR = '/proc/sys/fs/binfmt_misc';
const MAX_BINFMT_ENTRIES = 128;
const MAX_BINFMT_FILE_BYTES = 4096;
const LINUX_BINFMT_CACHE_TTL_MS = 5000;

/**
 * TOCTOU-safe single-FD bounded text reader.
 * Supports Linux procfs/binfmt_misc pseudo-files whose `fstatSync(fd).size` is 0.
 */
function readSmallFileSingleFd(filePath, maxBytes = MAX_BINFMT_FILE_BYTES, fsOps = fs) {
  let fd = null;
  try {
    fd = fsOps.openSync(filePath, getReadNonBlockFlags(fsOps));
    const stat = fsOps.fstatSync(fd);
    if (!stat.isFile()) return null;
    if (stat.size > maxBytes) return null;
    const chunks = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(4096, maxBytes + 1));
    while (total <= maxBytes) {
      const toRead = Math.min(chunkBuf.length, maxBytes + 1 - total);
      const n = fsOps.readSync(fd, chunkBuf, 0, toRead, null);
      if (n <= 0) break;
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
      total += n;
    }
    if (total > maxBytes) return null;
    return Buffer.concat(chunks, total).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fsOps.closeSync(fd); } catch {}
    }
  }
}

function isX86_64ElfBinfmtMagic(magicHex, maskHex, offset) {
  if (offset !== 0) return false;
  if (!magicHex || !/^[0-9a-f]+$/i.test(magicHex) || magicHex.length % 2 !== 0 || magicHex.length < 40) {
    return false;
  }
  if (maskHex && (!/^[0-9a-f]+$/i.test(maskHex) || maskHex.length % 2 !== 0)) {
    return false;
  }

  const getByte = (hex, idx) => Number.parseInt(hex.slice(idx * 2, idx * 2 + 2), 16);
  const getMask = (idx) => (maskHex && idx * 2 + 2 <= maskHex.length ? getByte(maskHex, idx) : 0xff);

  // ELF magic (\x7fELF), 64-bit (EI_CLASS=2), EM_X86_64 (0x003e LE)
  const requiredExact = [
    [0, 0x7f],
    [1, 0x45],
    [2, 0x4c],
    [3, 0x46],
    [4, 0x02],
    [18, 0x3e],
    [19, 0x00],
  ];
  for (const [idx, expected] of requiredExact) {
    const maskByte = getMask(idx);
    if (maskByte !== 0xff) return false;
    if ((getByte(magicHex, idx) & maskByte) !== expected) return false;
  }

  // EI_DATA (byte 5): accept ELFDATA2LSB (0x01) and reject ELFDATA2MSB (0x02).
  // Upstream qemu-user-static/binfmt registrations commonly use mask 0xfe on byte 5
  // (0x01 & 0xfe === 0x00, while 0x02 & 0xfe === 0x02 !== 0x00).
  const dataByte = getByte(magicHex, 5);
  const dataMask = getMask(5);
  const matchesLittleEndian = (0x01 & dataMask) === (dataByte & dataMask);
  const rejectsBigEndian = (0x02 & dataMask) !== (dataByte & dataMask);
  if (!matchesLittleEndian || !rejectsBigEndian) return false;

  // Ensure e_type bytes (16..17) accept ET_EXEC (2) or ET_DYN (3)
  const t0 = getByte(magicHex, 16);
  const t1 = getByte(magicHex, 17);
  const m16 = getMask(16);
  const m17 = getMask(17);
  const matchesExec = (0x02 & m16) === (t0 & m16) && (t1 & m17) === 0;
  const matchesDyn = (0x03 & m16) === (t0 & m16) && (t1 & m17) === 0;
  return matchesExec || matchesDyn;
}

function isEnabledLinuxX64BinfmtEntry(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0 || lines[0].toLowerCase() !== 'enabled') return false;

  let interpreter = '';
  let offset = 0;
  let magic = '';
  let mask = '';
  let hasExtension = false;

  for (const line of lines.slice(1)) {
    const lower = line.toLowerCase();
    if (lower.startsWith('interpreter ')) {
      interpreter = line.slice('interpreter '.length).trim();
    } else if (lower.startsWith('offset ')) {
      const rawOff = line.slice('offset '.length).trim();
      if (!/^\d+$/.test(rawOff)) return false;
      offset = Number.parseInt(rawOff, 10);
    } else if (lower.startsWith('magic ')) {
      magic = line.slice('magic '.length).trim();
    } else if (lower.startsWith('mask ')) {
      mask = line.slice('mask '.length).trim();
    } else if (lower.startsWith('extension ')) {
      hasExtension = true;
    }
  }

  if (hasExtension || !interpreter) return false;
  return isX86_64ElfBinfmtMagic(magic, mask, offset);
}

/**
 * Create a TTL-cached Linux `binfmt_misc` x86_64 emulation probe (reused by default-host Linux calls
 * within a scan while automatically refreshing after `ttlMs` or `opts.forceRefresh`).
 */
export function createLinuxX64EmulationProbe({
  hostPlatform = process.platform,
  defaultFs = fs,
  defaultBinfmtDir = DEFAULT_LINUX_BINFMT_DIR,
  now = () => performance.now(),
  ttlMs = LINUX_BINFMT_CACHE_TTL_MS,
} = {}) {
  let cachedValue = null;
  let cachedAt = 0;

  return function probeLinuxX64Emulation(opts = {}) {
    if (typeof opts?.linuxX64EmulationSupported === 'boolean') {
      return opts.linuxX64EmulationSupported;
    }

    const hasCustomFsOrDir = Boolean(opts?.binfmtDir || (opts?.fs && opts.fs !== defaultFs));
    const platform = opts?.platform || hostPlatform;
    const hasPlatformOverride = Boolean(opts?.platform && opts.platform !== hostPlatform);
    const canUseCache = !hasCustomFsOrDir && !hasPlatformOverride;
    if (platform !== 'linux' && !hasCustomFsOrDir) {
      return false;
    }

    const currentTime = now();
    const age = currentTime - cachedAt;
    if (
      canUseCache &&
      !opts?.forceRefresh &&
      cachedValue !== null &&
      age >= 0 &&
      age < ttlMs
    ) {
      return cachedValue;
    }

    const fsOps = opts?.fs || defaultFs;
    const binfmtDir = opts?.binfmtDir || defaultBinfmtDir;

    let detected = false;
    try {
      const statusText = readSmallFileSingleFd(path.join(binfmtDir, 'status'), MAX_BINFMT_FILE_BYTES, fsOps);
      if (statusText !== null && statusText.trim().toLowerCase() !== 'enabled') {
        detected = false;
      } else {
        const entries = fsOps.readdirSync(binfmtDir);
        let scanned = 0;
        for (const name of entries) {
          if (!name || name === 'status' || name === 'register' || name.startsWith('.')) continue;
          if (scanned >= MAX_BINFMT_ENTRIES) break;
          scanned++;
          const entryText = readSmallFileSingleFd(path.join(binfmtDir, name), MAX_BINFMT_FILE_BYTES, fsOps);
          if (entryText && isEnabledLinuxX64BinfmtEntry(entryText)) {
            detected = true;
            break;
          }
        }
      }
    } catch {
      detected = false;
    }

    if (canUseCache) {
      cachedValue = detected;
      cachedAt = now();
    }
    return detected;
  };
}

const defaultLinuxX64EmulationProbe = createLinuxX64EmulationProbe();

/**
 * Probe Linux `binfmt_misc` for an enabled x86_64 ELF user-mode translator
 * (e.g. qemu-x86_64, box64, FEXInterpreter, Rosetta-on-Linux) using TOCTOU-safe single-FD reads.
 */
export function hasLinuxX64Emulation(opts = {}) {
  return defaultLinuxX64EmulationProbe(opts);
}

function isAbsolutePathForPlatform(p, platform) {
  if (typeof p !== 'string' || !p.trim()) return false;
  if (platform === 'win32') return path.win32.isAbsolute(p);
  return path.posix.isAbsolute(p) || (process.platform === 'win32' && path.win32.isAbsolute(p));
}

/**
 * @param {Record<string, any>} [opts]
 * @param {string} [platform]
 * @param {{ firstInteropAt: number | null }} [meta] Receives the index in the kept list where the first skipped WSL `/mnt` dir sat.
 */
function getRuntimePathDirs(opts = {}, platform = process.platform, meta = { firstInteropAt: null }) {
  let rawDirs = [];
  if (Array.isArray(opts?.pathDirs)) {
    rawDirs = opts.pathDirs;
  } else if (typeof opts?.pathEnv === 'string') {
    const envStr = opts.pathEnv;
    if (platform === 'win32') {
      rawDirs = envStr.split(';');
    } else if (process.platform === 'win32' && (envStr.includes(';') || /^[A-Za-z]:[\\/]/.test(envStr.trim()))) {
      rawDirs = envStr.split(';');
    } else {
      rawDirs = envStr.split(':');
    }
  } else {
    rawDirs = (process.env.PATH || process.env.Path || '').split(path.delimiter);
  }
  const dirs = [];
  const isWsl = platform === 'linux' && (opts.isWsl ?? IS_WSL);
  for (const raw of rawDirs) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.replace(/^"|"$/g, '').trim();
    if (!cleaned || !isAbsolutePathForPlatform(cleaned, platform)) continue;
    const dir = nativePathEntry(cleaned, isWsl);
    if (!dir) {
      if (meta.firstInteropAt === null) meta.firstInteropAt = dirs.length;
      continue;
    }
    dirs.push(dir);
  }
  return dirs;
}

function parseShebangLine(rawFirstLine) {
  if (typeof rawFirstLine !== 'string' || !rawFirstLine.startsWith('#!')) return null;
  const body = rawFirstLine.slice(2).trim();
  if (!body) return { family: 'script', kind: null, runtimeName: null, explicitPath: false, interpreterPath: null };
  const tokens = body.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return { family: 'script', kind: null, runtimeName: null, explicitPath: false, interpreterPath: null };
  }

  const interp = tokens[0];
  const interpBase = path.posix.basename(interp.replace(/\\/g, '/')).toLowerCase();

  let runtimeToken = interp;
  let explicitPath = true;

  if (interpBase === 'env') {
    explicitPath = false;
    runtimeToken = null;
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok === '--') {
        runtimeToken = (tokens[i + 1] || '').replace(/^["']|["']$/g, '') || null;
        break;
      }
      if (tok.startsWith('-')) {
        if ((tok === '-u' || tok === '-C' || tok === '--unset' || tok === '--chdir') && i + 1 < tokens.length) {
          i++;
        }
        continue;
      }
      if (tok.includes('=') && !tok.includes('/') && !tok.includes('\\')) {
        continue;
      }
      runtimeToken = tok.replace(/^["']|["']$/g, '');
      break;
    }
    if (!runtimeToken) {
      return { family: 'script', kind: null, runtimeName: null, explicitPath: false, interpreterPath: null };
    }
    if (runtimeToken.includes('/') || runtimeToken.includes('\\')) {
      explicitPath = true;
    }
  } else {
    runtimeToken = runtimeToken.replace(/^["']|["']$/g, '');
  }

  const runtimeNameExact = path.posix.basename(runtimeToken.replace(/\\/g, '/'));
  const runtimeBase = runtimeNameExact.toLowerCase();
  const normalizedBase = runtimeBase.replace(/\.exe$/i, '');

  let family = 'script';
  let kind = null;
  if (/^(?:node|nodejs)(?:\d+(?:\.\d+)*)?$/.test(normalizedBase)) {
    family = 'js';
    kind = 'node';
  } else if (normalizedBase === 'bun') {
    family = 'js';
    kind = 'bun';
  } else if (normalizedBase === 'deno') {
    family = 'js';
    kind = 'deno';
  } else if (/^python(?:\d+(?:\.\d+)*)?$/.test(normalizedBase)) {
    family = 'py';
    kind = 'python';
  }

  return {
    family,
    kind,
    runtimeName: runtimeNameExact,
    explicitPath,
    interpreterPath: explicitPath ? runtimeToken : null,
  };
}

function inspectRuntimeBinaryAtPath(targetPath, platform, opts = {}) {
  if (!isAbsolutePathForPlatform(targetPath, platform)) {
    return { found: false, exists: false, arch: null };
  }
  const fsOps = opts?.fs || fs;
  let fd = null;
  try {
    fd = fsOps.openSync(targetPath, getReadNonBlockFlags(fsOps));
    const stat = fsOps.fstatSync(fd);
    if (!stat.isFile()) return { found: false, exists: true, arch: null };
    if (process.platform !== 'win32' && platform !== 'win32' && opts?.checkExecutable !== false) {
      if ((stat.mode & 0o111) === 0) return { found: false, exists: true, arch: null };
    }
    const arch =
      typeof opts?.readBinaryArch === 'function'
        ? opts.readBinaryArch(targetPath, { platform })
        : readNativeBinaryArchFromFd(fd, platform, fsOps);
    return { found: true, exists: true, arch: arch || null };
  } catch (err) {
    const absent = fd === null && (err?.code === 'ENOENT' || err?.code === 'ENOTDIR');
    return { found: false, exists: !absent, arch: null };
  } finally {
    if (fd !== null) {
      try { fsOps.closeSync(fd); } catch {}
    }
  }
}

// Single-invocation argument pattern for Windows batch shims (rejects command chaining/pipes/redirection)
const WIN_BATCH_SINGLE_CMD_ARGS = '[^\\n&|<>^]+';

const WIN_NPM_MODERN_SHIM_RE = new RegExp(
  '^' +
    '(?:@?ECHO[ \\t]+off\\n)?' +
    '(?:@?GOTO[ \\t]+start\\n:find_dp0\\nSET[ \\t]+"?dp0=%~dp0"?\\nEXIT[ \\t]+/b\\n:start\\n)?' +
    '(?:@?SETLOCAL\\n)?' +
    '(?:CALL[ \\t]+:find_dp0\\n|SET[ \\t]+"?dp0=%~dp0"?\\n)?' +
    '@?IF[ \\t]+EXIST[ \\t]+"%(?:dp0%|~dp0)[\\\\/]?node\\.exe"[ \\t]*\\(\\n' +
    '@?SET[ \\t]+"?_prog=%(?:dp0%|~dp0)[\\\\/]?node\\.exe"?\\n' +
    '\\)[ \\t]*ELSE[ \\t]*\\(\\n' +
    '@?SET[ \\t]+"?_prog=node(?:\\.exe)?"?\\n' +
    '(?:@?SET[ \\t]+"?PATHEXT=%PATHEXT:;\\.JS;=;%"?\\n)?' +
    '\\)\\n' +
    '(?:endLocal[ \\t]*&[ \\t]*goto[ \\t]+#_undefined_#[ \\t]+2>NUL[ \\t]*\\|\\|[ \\t]*title[ \\t]+%COMSPEC%[ \\t]*&[ \\t]*)?' +
    '"%_prog%"[ \\t]+' +
    WIN_BATCH_SINGLE_CMD_ARGS +
    '$',
  'i'
);

const WIN_NPM_CLASSIC_SHIM_RE = new RegExp(
  '^' +
    '(?:@?ECHO[ \\t]+off\\n)?' +
    '@?IF[ \\t]+EXIST[ \\t]+"%(?:dp0%|~dp0)[\\\\/]?node\\.exe"[ \\t]*\\(\\n' +
    '"%(?:dp0%|~dp0)[\\\\/]?node\\.exe"[ \\t]+' +
    WIN_BATCH_SINGLE_CMD_ARGS +
    '\\n' +
    '\\)[ \\t]*ELSE[ \\t]*\\(\\n' +
    '(?:@?SETLOCAL\\n)?' +
    '(?:@?SET[ \\t]+"?PATHEXT=%PATHEXT:;\\.JS;=;%"?\\n)?' +
    'node(?:\\.exe)?[ \\t]+' +
    WIN_BATCH_SINGLE_CMD_ARGS +
    '\\n' +
    '\\)$',
  'i'
);

const WIN_NPM_DIRECT_LOCAL_NODE_SHIM_RE = new RegExp(
  '^' +
    '(?:@?ECHO[ \\t]+off\\n)?' +
    '(?:@?SETLOCAL\\n)?' +
    '(?:@?SET[ \\t]+"?dp0=%~dp0"?\\n)?' +
    '"%(?:dp0%|~dp0)[\\\\/]?node\\.exe"[ \\t]+' +
    WIN_BATCH_SINGLE_CMD_ARGS +
    '$',
  'i'
);

// Single-invocation argument pattern for PowerShell shims (rejects statement chaining/pipes/redirection)
const WIN_PS1_SINGLE_CMD_ARGS = '[^\\n;|&<>`]+';

const WIN_NPM_PS1_LOCAL_BRANCH =
  '(?:if[ \\t]*\\(\\$MyInvocation\\.ExpectingInput\\)[ \\t]*\\{\\n' +
  '\\$input[ \\t]*\\|[ \\t]*&[ \\t]+"\\$basedir[\\\\/]node(?:\\$exe|\\.exe)"[ \\t]+' +
  WIN_PS1_SINGLE_CMD_ARGS +
  '\\n' +
  '\\}[ \\t]*else[ \\t]*\\{\\n' +
  '&[ \\t]+"\\$basedir[\\\\/]node(?:\\$exe|\\.exe)"[ \\t]+' +
  WIN_PS1_SINGLE_CMD_ARGS +
  '\\n' +
  '\\}|&[ \\t]+"\\$basedir[\\\\/]node(?:\\$exe|\\.exe)"[ \\t]+' +
  WIN_PS1_SINGLE_CMD_ARGS +
  ')' +
  '(?:\\n\\$ret[ \\t]*=[ \\t]*\\$LASTEXITCODE)?';

const WIN_NPM_PS1_PATH_BRANCH =
  '(?:if[ \\t]*\\(\\$MyInvocation\\.ExpectingInput\\)[ \\t]*\\{\\n' +
  '\\$input[ \\t]*\\|[ \\t]*&[ \\t]+"?node(?:\\$exe|\\.exe)?"?[ \\t]+' +
  WIN_PS1_SINGLE_CMD_ARGS +
  '\\n' +
  '\\}[ \\t]*else[ \\t]*\\{\\n' +
  '&[ \\t]+"?node(?:\\$exe|\\.exe)?"?[ \\t]+' +
  WIN_PS1_SINGLE_CMD_ARGS +
  '\\n' +
  '\\}|&[ \\t]+"?node(?:\\$exe|\\.exe)?"?[ \\t]+' +
  WIN_PS1_SINGLE_CMD_ARGS +
  ')' +
  '(?:\\n\\$ret[ \\t]*=[ \\t]*\\$LASTEXITCODE)?';

const WIN_NPM_PS1_SHIM_RE = new RegExp(
  '^' +
    '\\$basedir[ \\t]*=[ \\t]*Split-Path[ \\t]+\\$MyInvocation\\.MyCommand\\.Definition[ \\t]+-Parent\\n' +
    '(?:\\$exe[ \\t]*=[ \\t]*""\\nif[ \\t]*\\(\\$PSVersionTable\\.PSVersion[ \\t]+-lt[ \\t]+"6\\.0"[ \\t]+-or[ \\t]+\\$IsWindows\\)[ \\t]*\\{\\n\\$exe[ \\t]*=[ \\t]*"\\.exe"\\n\\}\\n|\\$exe[ \\t]*=[ \\t]*"\\.exe"\\n)?' +
    '(?:\\$ret[ \\t]*=[ \\t]*0\\n)?' +
    'if[ \\t]*\\(Test-Path[ \\t]+"\\$basedir[\\\\/]node(?:\\$exe|\\.exe)"\\)[ \\t]*\\{\\n' +
    WIN_NPM_PS1_LOCAL_BRANCH +
    '\\n\\}[ \\t]*else[ \\t]*\\{\\n' +
    WIN_NPM_PS1_PATH_BRANCH +
    '\\n\\}' +
    '(?:\\nexit[ \\t]+\\$ret)?$',
  'i'
);

function inspectWindowsShimNodePreference(shimPath, fsOps = fs) {
  if (!shimPath || typeof shimPath !== 'string') return null;
  const lower = shimPath.toLowerCase();
  if (!lower.endsWith('.cmd') && !lower.endsWith('.bat') && !lower.endsWith('.ps1')) return null;

  const content = readSmallFileSingleFd(shimPath, 16384, fsOps);
  if (!content) return null;

  if (lower.endsWith('.ps1')) {
    if (content.includes('<#')) return null;
    const psLines = content
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'));
    if (psLines.length === 0 || psLines.length > 40) return null;
    const normalizedPs = psLines.join('\n');
    if (WIN_NPM_PS1_SHIM_RE.test(normalizedPs)) {
      const usesExeVar = /node\$exe/i.test(normalizedPs);
      const definesExeVar = /^\$exe[ \t]*=[ \t]*"\.exe"$/im.test(normalizedPs);
      if (!usesExeVar || definesExeVar) {
        return { preferLocalNode: true, fallbackToPath: true };
      }
    }
    return null;
  }

  const lines = content
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0 || lines.length > 32) return null;
  const normalized = lines.join('\n');

  const usesDp0Var = /%dp0%/i.test(normalized);
  const definesDp0 = /^@?SET\s+"?dp0=%~dp0"?$/im.test(normalized);
  if (usesDp0Var && !definesDp0) return null;

  if (WIN_NPM_MODERN_SHIM_RE.test(normalized) || WIN_NPM_CLASSIC_SHIM_RE.test(normalized)) {
    return { preferLocalNode: true, fallbackToPath: true };
  }
  if (WIN_NPM_DIRECT_LOCAL_NODE_SHIM_RE.test(normalized)) {
    return { preferLocalNode: true, fallbackToPath: false };
  }
  return null;
}

function resolveNodeRuntimeForHit(hitPath, platform, opts = {}) {
  if (platform === 'win32' && hitPath) {
    const fsOps = opts?.fs || fs;
    const shimPref = inspectWindowsShimNodePreference(hitPath, fsOps);
    if (shimPref?.preferLocalNode) {
      const pathMod = /^[A-Za-z]:[\\/]/.test(hitPath) || hitPath.includes('\\') ? path.win32 : path;
      const localNodePath = pathMod.join(pathMod.dirname(hitPath), 'node.exe');
      const probed = inspectRuntimeBinaryAtPath(localNodePath, 'win32', opts);
      if (probed.found || probed.exists) {
        return {
          runtimePath: localNodePath,
          runtimeArch: probed.found ? probed.arch : null,
          inspected: Boolean(probed.found && probed.arch),
        };
      }
      if (!shimPref.fallbackToPath) {
        return { runtimePath: null, runtimeArch: null, inspected: false };
      }
    }
  }
  return resolveRuntimeExecutableArch('node', opts);
}

function resolveRuntimeExecutableArch(runtimeName, opts = {}) {
  if (!runtimeName || typeof runtimeName !== 'string') {
    return { runtimePath: null, runtimeArch: null, inspected: false };
  }
  const platform = opts?.platform || process.platform;
  const meta = { firstInteropAt: /** @type {number | null} */ (null) };
  const dirs = getRuntimePathDirs(opts, platform, meta);
  const candidates =
    platform === 'win32' && !runtimeName.toLowerCase().endsWith('.exe')
      ? [`${runtimeName}.exe`, runtimeName]
      : [runtimeName];

  for (const [index, dir] of dirs.entries()) {
    const pathMod = platform !== 'win32' && dir.startsWith('/') ? path.posix : path;
    for (const name of candidates) {
      const candidatePath = pathMod.join(dir, name);
      const probed = inspectRuntimeBinaryAtPath(candidatePath, platform, opts);
      if (probed.found) {
        // A skipped WSL `/mnt` dir sat ahead of this match. The shell may run a Windows binary from it, and
        // we never touch /mnt to find out, so report the runtime as unknown rather than the wrong one.
        if (meta.firstInteropAt !== null && index >= meta.firstInteropAt) {
          return { runtimePath: null, runtimeArch: null, inspected: false };
        }
        // Stop at the first executable match on PATH (matching /usr/bin/env resolution semantics)
        // so a shell shim wrapper never falls through to a shadowed binary later on PATH.
        return {
          runtimePath: candidatePath,
          runtimeArch: probed.arch,
          inspected: Boolean(probed.arch),
        };
      }
    }
  }

  return { runtimePath: null, runtimeArch: null, inspected: false };
}

/**
 * Inspect a script's shebang line (e.g. `#!/usr/bin/env node`, `#!/usr/bin/env python3`, `#!/opt/homebrew/bin/node`)
 * and probe the resolved runtime executable's native binary header (Mach-O / PE / ELF) on PATH.
 * Falls back to `opts.fallbackArch || opts.arch || process.arch` only when no runtime binary can be resolved or inspected.
 */
export function inspectShebangRuntime(filePath, opts = {}) {
  const fsOps = opts?.fs || fs;
  let fd = null;
  let firstLine = null;
  try {
    fd = fsOps.openSync(filePath, getReadNonBlockFlags(fsOps));
    if (typeof fsOps.fstatSync === 'function' && !fsOps.fstatSync(fd).isFile()) {
      return null;
    }
    const buf = Buffer.alloc(512);
    const n = fsOps.readSync(fd, buf, 0, 512, 0);
    if (n < 2 || buf[0] !== 0x23 || buf[1] !== 0x21) return null; // '#!'
    firstLine = buf.toString('utf8', 0, n).split(/\r?\n/)[0];
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fsOps.closeSync(fd); } catch {}
    }
  }

  const parsed = parseShebangLine(firstLine);
  if (!parsed) return null;
  if (parsed.family === 'script') {
    return {
      arch: 'script',
      family: 'script',
      kind: null,
      explicitPath: parsed.explicitPath,
      runtimePath: null,
      runtimeArch: null,
      inspected: false,
    };
  }

  const platform = opts?.platform || process.platform;
  let runtimePath = null;
  let runtimeArch = null;
  let inspected = false;

  if (parsed.explicitPath && parsed.interpreterPath) {
    const probed = inspectRuntimeBinaryAtPath(parsed.interpreterPath, platform, opts);
    if (probed.found) {
      runtimePath = parsed.interpreterPath;
      runtimeArch = probed.arch;
      inspected = Boolean(probed.arch);
    }
  } else if (parsed.runtimeName) {
    const resolved = resolveRuntimeExecutableArch(parsed.runtimeName, opts);
    runtimePath = resolved.runtimePath;
    runtimeArch = resolved.runtimeArch;
    inspected = resolved.inspected;
  }

  const fallbackArch = opts?.fallbackArch || opts?.arch || process.arch;
  const resolvedArch = runtimeArch || fallbackArch;
  return {
    arch: `${parsed.family}/${resolvedArch}`,
    family: parsed.family,
    kind: parsed.kind,
    explicitPath: parsed.explicitPath,
    runtimePath,
    runtimeArch,
    inspected,
  };
}

/**
 * Inspect a script's shebang line (e.g. `#!/usr/bin/env node`, `#!/usr/bin/env python3`, `#!/bin/sh`)
 * and return its architecture string (using the PATH-selected runtime binary header when available).
 */
export function readShebangRuntime(filePath, opts = {}) {
  const info = inspectShebangRuntime(filePath, opts);
  return info ? info.arch : null;
}

/**
 * Read native executable architecture on Windows (PE), macOS (Mach-O), or Linux (ELF).
 */
export function readNativeBinaryArch(filePath, opts = {}) {
  if (!filePath) return null;
  const platform = opts.platform || process.platform;
  if (platform === 'win32') return readPeArch(filePath);
  if (platform === 'darwin') return readMachOArch(filePath);
  return readElfArch(filePath);
}

export function normalizeAppxArch(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  if (s === 'arm64' || s === 'aarch64') return 'arm64';
  if (s === 'x64' || s === 'amd64' || s === 'x86_64') return 'x64';
  if (s === 'x86' || s === 'ia32') return 'x86';
  if (s === 'neutral') return 'neutral';
  return s;
}

const NPM_ARCH_PATTERNS = {
  win32: {
    arm64: /(?:win32|windows)[-_](?:arm64|aarch64)/i,
    x64: /(?:win32|windows)[-_](?:x64|x86_64|amd64)/i,
    x86: /(?:win32|windows)[-_](?:ia32|x86)(?:$|[-_])/i,
    universal: /(?:win32|windows)[-_]universal(?:$|[-_])/i,
  },
  darwin: {
    arm64: /(?:darwin|macos|osx)[-_](?:arm64|aarch64)/i,
    x64: /(?:darwin|macos|osx)[-_](?:x64|x86_64|amd64)/i,
    x86: /(?:darwin|macos|osx)[-_](?:ia32|x86)(?:$|[-_])/i,
    universal: /(?:darwin|macos|osx)[-_]universal(?:$|[-_])/i,
  },
  linux: {
    arm64: /linux[-_](?:arm64|aarch64)/i,
    x64: /linux[-_](?:x64|x86_64|amd64)/i,
    x86: /linux[-_](?:ia32|x86)(?:$|[-_])/i,
    universal: /linux[-_]universal(?:$|[-_])/i,
  },
};

function matchNpmArchName(lower, patterns) {
  if (patterns.universal.test(lower)) return 'universal';
  if (patterns.arm64.test(lower)) return 'arm64';
  if (patterns.x64.test(lower)) return 'x64';
  if (patterns.x86.test(lower)) return 'x86';
  return null;
}

function readDeclaredOptionalDeps(packageDir) {
  const pkgJsonPath = path.join(packageDir, 'package.json');
  let fd = null;
  try {
    fd = fs.openSync(pkgJsonPath, getReadNonBlockFlags(fs));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > 512 * 1024) return [];
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const pkg = JSON.parse(buf.subarray(0, offset).toString('utf8'));
    if (!pkg || typeof pkg.optionalDependencies !== 'object' || pkg.optionalDependencies === null) return [];
    return Object.keys(pkg.optionalDependencies).filter((k) => typeof k === 'string' && k.trim());
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function selectNpmArchMatch(foundArches, runtimeArchOrResolver) {
  if (foundArches.size === 0) return null;
  if (foundArches.size === 1) return [...foundArches][0];
  if (foundArches.has('universal')) return 'universal';
  const runtimeArch =
    typeof runtimeArchOrResolver === 'function' ? runtimeArchOrResolver() : runtimeArchOrResolver;
  const normalizedRt = runtimeArch === 'ia32' ? 'x86' : runtimeArch;
  if (normalizedRt && foundArches.has(normalizedRt)) return normalizedRt;
  return null;
}

/**
 * Inspect an npm package directory for platform-specific native binary optional dependencies
 * across Windows (`win32-arm64`, `windows-x64`), macOS (`darwin-arm64`, `macos-x64`, `darwin-universal`),
 * and Linux (`linux-arm64`, `linux-x64-gnu`).
 */
export function inspectNpmPackageArch(packageDir, npmPackage, opts = {}) {
  if (!packageDir || !fs.existsSync(packageDir)) return null;
  const platform = opts.platform || process.platform;
  const runtimeArchResolver =
    typeof opts.getRuntimeArch === 'function'
      ? opts.getRuntimeArch
      : () => opts.arch || process.arch;
  const isWin = platform === 'win32';
  const patterns = platform === 'win32'
    ? NPM_ARCH_PATTERNS.win32
    : platform === 'darwin'
      ? NPM_ARCH_PATTERNS.darwin
      : NPM_ARCH_PATTERNS.linux;

  const nmRoots = [];
  if (path.basename(packageDir).toLowerCase() === 'node_modules') {
    nmRoots.push(packageDir);
  } else {
    const innerNm = path.join(packageDir, 'node_modules');
    if (fs.existsSync(innerNm)) nmRoots.push(innerNm);
    const parentDir = path.dirname(packageDir);
    if (path.basename(parentDir).startsWith('@')) {
      nmRoots.push(path.dirname(parentDir));
    } else if (path.basename(parentDir).toLowerCase() === 'node_modules') {
      nmRoots.push(parentDir);
    }
  }

  // 1. Prefer exact declared optionalDependencies from package.json (handles renamed deps like opencode-ai -> opencode-darwin-arm64)
  const declaredOptional = readDeclaredOptionalDeps(packageDir);
  if (declaredOptional.length > 0) {
    const matchedDeclared = new Set();
    for (const depName of declaredOptional) {
      const arch = matchNpmArchName(depName.toLowerCase(), patterns);
      if (!arch) continue;
      const depSegments = depName.split('/');
      if (depSegments.some((s) => !s || s === '.' || s === '..' || s.includes('\\'))) continue;
      for (const nmRoot of nmRoots) {
        const candidateDir = path.join(nmRoot, ...depSegments);
        try {
          if (fs.existsSync(candidateDir)) {
            matchedDeclared.add(arch);
            break;
          }
        } catch {}
      }
    }
    const chosenDeclared = selectNpmArchMatch(matchedDeclared, runtimeArchResolver);
    if (chosenDeclared) return chosenDeclared;
  }

  // 2. Fallback: scan enclosing/nested node_modules by package baseName boundary
  const baseName = npmPackage ? npmPackage.split('/').pop().toLowerCase() : null;
  const scopeName = npmPackage && npmPackage.startsWith('@') ? npmPackage.split('/')[0].toLowerCase() : null;
  const matchedScanned = new Set();

  for (const nmRoot of nmRoots) {
    try {
      const scanDir = scopeName ? path.join(nmRoot, scopeName) : nmRoot;
      if (!fs.existsSync(scanDir)) continue;
      for (const entry of fs.readdirSync(scanDir, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const lower = entry.name.toLowerCase();
        if (baseName && !lower.startsWith(`${baseName}-`) && !lower.startsWith(`${baseName}_`)) continue;
        const arch = matchNpmArchName(lower, patterns);
        if (arch) matchedScanned.add(arch);
      }
    } catch {}
  }

  const chosenScanned = selectNpmArchMatch(matchedScanned, runtimeArchResolver);
  if (chosenScanned) return chosenScanned;

  // Check for direct native executable inside packageDir/bin
  const binDir = path.join(packageDir, 'bin');
  try {
    if (fs.existsSync(binDir)) {
      for (const f of fs.readdirSync(binDir)) {
        const full = path.join(binDir, f);
        if (isWin && !f.toLowerCase().endsWith('.exe')) continue;
        const binArch = readNativeBinaryArch(full, { platform });
        if (binArch) return binArch;
      }
    }
  } catch {}

  return null;
}

/**
 * Detect installed architecture for a CLI harness hit + install metadata across Windows, macOS, and Linux/WSL.
 */
export function detectHarnessArch(hit, meta, opts = {}) {
  if (!hit?.path) return null;
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const lower = hit.path.toLowerCase();
  const readBin =
    typeof opts.readBinaryArch === 'function'
      ? (p) => opts.readBinaryArch(p, { platform })
      : (p) => readNativeBinaryArch(p, { platform });

  // 1. Direct native executable (PE on Windows, Mach-O on macOS, ELF on Linux)
  if (!isWin || lower.endsWith('.exe')) {
    const binArch = readBin(hit.path);
    if (binArch) return binArch;
  }

  // 2. Check npm package native optional dependencies
  let shebangInfoCache;
  const getShebangInfo = () => {
    if (shebangInfoCache === undefined) {
      shebangInfoCache = !isWin ? inspectShebangRuntime(hit.path, opts) : null;
    }
    return shebangInfoCache;
  };
  let nodeRuntimeCache;
  const getNodeRuntime = () => {
    if (nodeRuntimeCache === undefined) {
      nodeRuntimeCache = resolveNodeRuntimeForHit(hit.path, platform, opts);
    }
    return nodeRuntimeCache;
  };
  if (meta?.packageDir) {
    const pkgArch = inspectNpmPackageArch(meta.packageDir, meta.npmPackage, {
      platform,
      getRuntimeArch: () => {
        if (opts.arch) return opts.arch;
        const sh = getShebangInfo();
        if (sh?.inspected && sh.runtimeArch && sh.runtimeArch !== 'universal') return sh.runtimeArch;
        const resolvedNode = getNodeRuntime();
        if (resolvedNode.inspected && resolvedNode.runtimeArch && resolvedNode.runtimeArch !== 'universal') {
          return resolvedNode.runtimeArch;
        }
        return opts.fallbackArch || process.arch;
      },
    });
    if (pkgArch) return pkgArch;
  }

  // 3. On Linux/macOS, check shebang runtime (Node/Bun/Deno/Python/shell script) and inspect PATH runtime binary
  if (!isWin) {
    const shebang = getShebangInfo();
    if (shebang?.arch) return shebang.arch;
  }

  // 4. Managed or npm pure-JS CLI runs on the selected Node.js binary (shim-local on Windows, PATH, or hm's Node fallback)
  if (
    meta?.source?.startsWith('npm') ||
    meta?.source?.startsWith('local npm') ||
    meta?.source?.startsWith('managed') ||
    (isWin && (lower.endsWith('.cmd') || lower.endsWith('.ps1')))
  ) {
    if (isWin) {
      try {
        const siblingExe = hit.path.replace(/\.(cmd|bat|ps1)$/i, '.exe');
        if (siblingExe !== hit.path) {
          const pe = readBin(siblingExe);
          if (pe) return pe;
        }
      } catch {}
    }
    const resolvedNode = getNodeRuntime();
    if (resolvedNode.inspected && resolvedNode.runtimeArch) {
      return `js/${resolvedNode.runtimeArch}`;
    }
    return `js/${opts.fallbackArch || opts.arch || process.arch}`;
  }

  return null;
}

function normalizeArchToken(raw) {
  if (!raw) return '';
  const s = String(raw).trim().toLowerCase();
  if (s === 'ia32') return 'x86';
  if (s === 'aarch64') return 'arm64';
  if (s === 'amd64' || s === 'x86_64') return 'x64';
  return s;
}

/**
 * Determine whether a non-native architecture slice can run under OS emulation
 * on the given host architecture and platform (e.g. Rosetta 2 x64-on-arm64 on macOS,
 * Prism x64/x86-on-arm64 and WOW64 x86-on-x64 on Windows, or binfmt_misc x64-on-arm64 on Linux).
 * Non-emulatable architectures (e.g. ppc/ppc64/x86 on macOS arm64, arm64 on x64, or x64 on Linux arm64
 * without binfmt_misc emulation) return false.
 */
function isEmulatableArch(sliceArch, hostArch, platform, opts = {}) {
  const slice = normalizeArchToken(sliceArch);
  const host = normalizeArchToken(hostArch);
  if (!slice || !host || slice === host) return false;

  if (host === 'arm64') {
    if (slice === 'x64') {
      if (platform === 'linux') {
        return hasLinuxX64Emulation({ ...opts, platform });
      }
      return platform === 'darwin' || platform === 'win32';
    }
    if (slice === 'x86') return platform === 'win32';
    // On Linux arm64 hosts with AArch32 EL0 support, 32-bit ARM ELF binaries can execute in compat mode;
    // avoid falsely reporting them as hard-incompatible errors solely from the ELF header.
    if (slice === 'arm') return platform === 'linux';
    return false;
  }

  if (host === 'x64') {
    if (slice === 'x86') return platform === 'win32' || platform === 'linux';
    return false;
  }

  return false;
}

/**
 * Evaluate whether an installed binary's architecture matches the host OS architecture.
 * Distinguishes native, emulatable (`status: 'emulated'`), and non-emulatable (`status: 'incompatible'`).
 */
/**
 * Evaluate compatibility between a detected binary/runtime architecture and the host architecture.
 *
 * @param {string | null | undefined} arch
 * @param {string} [hostArch]
 * @param {Record<string, any>} [opts]
 * @returns {import('./types.js').ArchEval}
 */
export function evaluateArchMatch(arch, hostArch = getHostArch(), opts = {}) {
  if (!arch) {
    return { arch: null, hostArch, status: 'unknown', mismatch: false, label: '—' };
  }

  const platform = opts?.platform || process.platform;
  const normalizedHost = normalizeArchToken(hostArch);
  const lower = String(arch).toLowerCase();
  if (lower === 'neutral' || lower === 'script') {
    return { arch: lower, hostArch, status: 'noarch', mismatch: false, label: lower };
  }

  if (lower === 'universal') {
    const isNative = normalizedHost === 'arm64' || normalizedHost === 'x64';
    if (isNative) {
      return {
        arch: 'universal',
        hostArch,
        status: 'native',
        mismatch: false,
        label: 'universal',
      };
    }
    const universalPlatform = opts?.platform || 'darwin';
    const canEmulate =
      isEmulatableArch('arm64', normalizedHost, universalPlatform, opts) ||
      isEmulatableArch('x64', normalizedHost, universalPlatform, opts);
    return {
      arch: 'universal',
      hostArch,
      status: canEmulate ? 'emulated' : 'incompatible',
      mismatch: true,
      label: canEmulate ? `universal (emulated on ${hostArch})` : `universal (incompatible with ${hostArch})`,
    };
  }

  if (lower.startsWith('universal(') && lower.endsWith(')')) {
    const slices = lower
      .slice(10, -1)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const normalizedSlices = slices.map((s) => normalizeArchToken(s));
    const isNative =
      normalizedSlices.includes(normalizedHost) ||
      (normalizedHost === 'arm64' && normalizedSlices.includes('arm64ec'));
    if (isNative) {
      return {
        arch: lower,
        hostArch,
        status: 'native',
        mismatch: false,
        label: lower,
      };
    }
    const universalPlatform = opts?.platform || 'darwin';
    const canEmulate = normalizedSlices.some((s) =>
      isEmulatableArch(s, normalizedHost, universalPlatform, opts)
    );
    return {
      arch: lower,
      hostArch,
      status: canEmulate ? 'emulated' : 'incompatible',
      mismatch: true,
      label: canEmulate ? `${lower} (emulated on ${hostArch})` : `${lower} (incompatible with ${hostArch})`,
    };
  }

  if (lower.startsWith('js/') || lower.startsWith('py/')) {
    const rtRaw = lower.slice(3);
    if (rtRaw === 'universal') {
      const isNative = normalizedHost === 'arm64' || normalizedHost === 'x64';
      if (isNative) {
        return {
          arch: lower,
          hostArch,
          status: 'native',
          mismatch: false,
          label: lower,
        };
      }
      const universalPlatform = opts?.platform || 'darwin';
      const canEmulate =
        isEmulatableArch('arm64', normalizedHost, universalPlatform, opts) ||
        isEmulatableArch('x64', normalizedHost, universalPlatform, opts);
      return {
        arch: lower,
        hostArch,
        status: canEmulate ? 'emulated' : 'incompatible',
        mismatch: true,
        label: canEmulate ? `${lower} (emulated)` : `${lower} (incompatible with ${hostArch})`,
      };
    }
    if (rtRaw.startsWith('universal(') && rtRaw.endsWith(')')) {
      const slices = rtRaw
        .slice(10, -1)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const normalizedSlices = slices.map((s) => normalizeArchToken(s));
      const isNative =
        normalizedSlices.includes(normalizedHost) ||
        (normalizedHost === 'arm64' && normalizedSlices.includes('arm64ec'));
      if (isNative) {
        return {
          arch: lower,
          hostArch,
          status: 'native',
          mismatch: false,
          label: lower,
        };
      }
      const universalPlatform = opts?.platform || 'darwin';
      const canEmulate = normalizedSlices.some((s) =>
        isEmulatableArch(s, normalizedHost, universalPlatform, opts)
      );
      return {
        arch: lower,
        hostArch,
        status: canEmulate ? 'emulated' : 'incompatible',
        mismatch: true,
        label: canEmulate ? `${lower} (emulated)` : `${lower} (incompatible with ${hostArch})`,
      };
    }

    const rtArch = normalizeArchToken(rtRaw);
    if (/^0x[0-9a-f]+$/.test(rtArch)) {
      return {
        arch: lower,
        hostArch,
        status: 'unknown',
        mismatch: false,
        label: lower,
      };
    }
    const isNative = rtArch === normalizedHost || (normalizedHost === 'arm64' && rtArch === 'arm64ec');
    if (isNative) {
      return {
        arch: lower,
        hostArch,
        status: 'native',
        mismatch: false,
        label: lower,
      };
    }
    const canEmulate = isEmulatableArch(rtArch, normalizedHost, platform, opts);
    return {
      arch: lower,
      hostArch,
      status: canEmulate ? 'emulated' : 'incompatible',
      mismatch: true,
      label: canEmulate ? `${lower} (emulated)` : `${lower} (incompatible with ${hostArch})`,
    };
  }

  const normalizedArch = normalizeArchToken(lower);
  if (/^0x[0-9a-f]+$/.test(normalizedArch)) {
    return {
      arch: lower,
      hostArch,
      status: 'unknown',
      mismatch: false,
      label: lower,
    };
  }
  if (normalizedArch === normalizedHost || (normalizedHost === 'arm64' && normalizedArch === 'arm64ec')) {
    return {
      arch: lower,
      hostArch,
      status: 'native',
      mismatch: false,
      label: lower,
    };
  }

  const canEmulate = isEmulatableArch(normalizedArch, normalizedHost, platform, opts);
  return {
    arch: lower,
    hostArch,
    status: canEmulate ? 'emulated' : 'incompatible',
    mismatch: true,
    label: canEmulate ? `${lower} (emulated on ${hostArch})` : `${lower} (incompatible with ${hostArch})`,
  };
}

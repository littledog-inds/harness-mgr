import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

let cachedMacHostArch = null;

/**
 * Determine true host OS architecture:
 * - Windows: handles Node running under WoW64/Prism emulation via PROCESSOR_ARCHITEW6432
 * - macOS: detects Rosetta 2 translation (`sysctl.proc_translated === 1`) so x64 Node
 *   running on Apple Silicon still reports `arm64`.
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

/**
 * Read the PE COFF Machine field of a Windows executable (.exe/.dll) in <1ms.
 */
export function readPeArch(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const dos = Buffer.alloc(64);
    if (fs.readSync(fd, dos, 0, 64, 0) < 64) return null;
    if (dos[0] !== 0x4d || dos[1] !== 0x5a) return null; // 'MZ'
    const peOffset = dos.readUInt32LE(0x3c);
    if (peOffset <= 0 || peOffset > 1024 * 1024) return null;
    const pe = Buffer.alloc(6);
    if (fs.readSync(fd, pe, 0, 6, peOffset) < 6) return null;
    if (pe[0] !== 0x50 || pe[1] !== 0x45 || pe[2] !== 0x00 || pe[3] !== 0x00) return null; // 'PE\0\0'
    const machine = pe.readUInt16LE(4);
    if (machine === 0xaa64) return 'arm64';
    if (machine === 0x8664) return 'x64';
    if (machine === 0xa641) return 'arm64ec';
    if (machine === 0x014c) return 'x86';
    return `0x${machine.toString(16)}`;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Read the ELF e_machine field of a Linux binary in <1ms with zero dependencies.
 */
export function readElfArch(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const hdr = Buffer.alloc(20);
    if (fs.readSync(fd, hdr, 0, 20, 0) < 20) return null;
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

/**
 * Read the Mach-O architecture of a macOS thin (32/64-bit) or Universal/Fat binary in <1ms
 * with zero dependencies. Distinguishes Mach-O fat headers from Java .class files (0xcafebabe).
 */
export function readMachOArch(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const hdr = Buffer.alloc(8);
    if (fs.readSync(fd, hdr, 0, 8, 0) < 8) return null;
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
    if (fs.readSync(fd, table, 0, tableLen, 8) < tableLen) return null;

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
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Inspect a script's shebang line (e.g. `#!/usr/bin/env node`, `#!/usr/bin/env python3`, `#!/bin/sh`).
 */
export function readShebangRuntime(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(128);
    const n = fs.readSync(fd, buf, 0, 128, 0);
    if (n < 2 || buf[0] !== 0x23 || buf[1] !== 0x21) return null; // '#!'
    const firstLine = buf.toString('utf8', 0, n).split(/\r?\n/)[0].toLowerCase();
    if (firstLine.includes('node') || firstLine.includes('bun') || firstLine.includes('deno')) {
      return `js/${process.arch}`;
    }
    if (firstLine.includes('python')) return `py/${process.arch}`;
    if (firstLine.includes('sh') || firstLine.includes('bash') || firstLine.includes('zsh')) return 'script';
    return 'script';
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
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
    fd = fs.openSync(pkgJsonPath, 'r');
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

function selectNpmArchMatch(foundArches, runtimeArch) {
  if (foundArches.size === 0) return null;
  if (foundArches.size === 1) return [...foundArches][0];
  if (foundArches.has('universal')) return 'universal';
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
  const runtimeArch = opts.arch || process.arch;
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
    const chosenDeclared = selectNpmArchMatch(matchedDeclared, runtimeArch);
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

  const chosenScanned = selectNpmArchMatch(matchedScanned, runtimeArch);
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

  // 1. Direct native executable (PE on Windows, Mach-O on macOS, ELF on Linux)
  if (!isWin || lower.endsWith('.exe')) {
    const binArch = readNativeBinaryArch(hit.path, { platform });
    if (binArch) return binArch;
  }

  // 2. Check npm package native optional dependencies
  if (meta?.packageDir) {
    const pkgArch = inspectNpmPackageArch(meta.packageDir, meta.npmPackage, { platform });
    if (pkgArch) return pkgArch;
  }

  // 3. On Linux/macOS, check shebang runtime (Node/Python/shell script)
  if (!isWin) {
    const shebang = readShebangRuntime(hit.path);
    if (shebang) return shebang;
  }

  // 4. Managed or npm pure-JS CLI runs on the host Node.js binary
  if (
    meta?.source?.startsWith('npm') ||
    meta?.source?.startsWith('local npm') ||
    meta?.source?.startsWith('managed') ||
    (isWin && (lower.endsWith('.cmd') || lower.endsWith('.ps1')))
  ) {
    if (isWin) {
      try {
        const siblingExe = hit.path.replace(/\.(cmd|bat|ps1)$/i, '.exe');
        if (siblingExe !== hit.path && fs.existsSync(siblingExe)) {
          const pe = readPeArch(siblingExe);
          if (pe) return pe;
        }
      } catch {}
    }
    return `js/${process.arch}`;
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
 * Prism x64/x86-on-arm64 and WOW64 x86-on-x64 on Windows).
 * Non-emulatable architectures (e.g. ppc/ppc64/x86 on macOS arm64, or arm64 on x64) return false.
 */
function isEmulatableArch(sliceArch, hostArch, platform) {
  const slice = normalizeArchToken(sliceArch);
  const host = normalizeArchToken(hostArch);
  if (!slice || !host || slice === host) return false;

  if (host === 'arm64') {
    if (slice === 'x64') return true;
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
      isEmulatableArch('arm64', normalizedHost, universalPlatform) ||
      isEmulatableArch('x64', normalizedHost, universalPlatform);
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
    const canEmulate = normalizedSlices.some((s) => isEmulatableArch(s, normalizedHost, universalPlatform));
    return {
      arch: lower,
      hostArch,
      status: canEmulate ? 'emulated' : 'incompatible',
      mismatch: true,
      label: canEmulate ? `${lower} (emulated on ${hostArch})` : `${lower} (incompatible with ${hostArch})`,
    };
  }

  if (lower.startsWith('js/') || lower.startsWith('py/')) {
    const rtArch = normalizeArchToken(lower.slice(3));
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
    const canEmulate = isEmulatableArch(rtArch, normalizedHost, platform);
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

  const canEmulate = isEmulatableArch(normalizedArch, normalizedHost, platform);
  return {
    arch: lower,
    hostArch,
    status: canEmulate ? 'emulated' : 'incompatible',
    mismatch: true,
    label: canEmulate ? `${lower} (emulated on ${hostArch})` : `${lower} (incompatible with ${hostArch})`,
  };
}

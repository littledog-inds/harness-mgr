import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { IS_WIN } from './platform.js';

/**
 * Determine true host OS architecture (handles Node running under WoW64/Prism emulation on Windows).
 */
export function getHostArch() {
  if (IS_WIN) {
    const wow = (process.env.PROCESSOR_ARCHITEW6432 || '').toUpperCase();
    const proc = (process.env.PROCESSOR_ARCHITECTURE || '').toUpperCase();
    const raw = wow || proc;
    if (raw === 'ARM64') return 'arm64';
    if (raw === 'AMD64' || raw === 'X64') return 'x64';
    if (raw === 'X86') return 'x86';
  }
  const a = os.arch();
  if (a === 'ia32') return 'x86';
  return a;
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
    const isLittleEndian = hdr[5] !== 2;
    const machine = isLittleEndian ? hdr.readUInt16LE(18) : hdr.readUInt16BE(18);
    if (machine === 0x00b7) return 'arm64';   // EM_AARCH64
    if (machine === 0x003e) return 'x64';     // EM_X86_64
    if (machine === 0x0003) return 'x86';     // EM_386
    if (machine === 0x0028) return 'arm';     // EM_ARM
    if (machine === 0x00f3) return 'riscv64'; // EM_RISCV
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
 * Read native executable architecture on Windows (PE) or Linux (ELF).
 */
export function readNativeBinaryArch(filePath) {
  if (!filePath) return null;
  return IS_WIN ? readPeArch(filePath) : readElfArch(filePath);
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

/**
 * Inspect an npm package directory for platform-specific native binary optional dependencies
 * across both Windows (`win32-arm64`, `windows-x64`) and Linux (`linux-arm64`, `linux-x64-gnu`).
 */
function inspectNpmPackageArch(packageDir, npmPackage) {
  if (!packageDir || !fs.existsSync(packageDir)) return null;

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

  const baseName = npmPackage ? npmPackage.split('/').pop().toLowerCase() : null;
  const scopeName = npmPackage && npmPackage.startsWith('@') ? npmPackage.split('/')[0].toLowerCase() : null;
  const osPattern = IS_WIN ? '(?:win32|windows)' : '(?:linux)';

  for (const nmRoot of nmRoots) {
    try {
      const scanDir = scopeName ? path.join(nmRoot, scopeName) : nmRoot;
      if (!fs.existsSync(scanDir)) continue;
      for (const entry of fs.readdirSync(scanDir, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const lower = entry.name.toLowerCase();
        if (baseName && !lower.startsWith(baseName)) continue;
        if (new RegExp(`${osPattern}[-_](?:arm64|aarch64)`, 'i').test(lower)) return 'arm64';
        if (new RegExp(`${osPattern}[-_](?:x64|x86_64|amd64)`, 'i').test(lower)) return 'x64';
        if (new RegExp(`${osPattern}[-_](?:ia32|x86)(?:$|[-_])`, 'i').test(lower)) return 'x86';
      }
    } catch {}
  }

  // Check for direct native executable inside packageDir/bin
  const binDir = path.join(packageDir, 'bin');
  try {
    if (fs.existsSync(binDir)) {
      for (const f of fs.readdirSync(binDir)) {
        const full = path.join(binDir, f);
        if (IS_WIN && !f.toLowerCase().endsWith('.exe')) continue;
        const binArch = readNativeBinaryArch(full);
        if (binArch) return binArch;
      }
    }
  } catch {}

  return null;
}

/**
 * Detect installed architecture for a CLI harness hit + install metadata across Windows and Linux/WSL.
 */
export function detectHarnessArch(hit, meta) {
  if (!hit?.path) return null;
  const lower = hit.path.toLowerCase();

  // 1. Direct native executable (PE on Windows, ELF on Linux)
  if (!IS_WIN || lower.endsWith('.exe')) {
    const binArch = readNativeBinaryArch(hit.path);
    if (binArch) return binArch;
  }

  // 2. Check npm package native optional dependencies
  if (meta?.packageDir) {
    const pkgArch = inspectNpmPackageArch(meta.packageDir, meta.npmPackage);
    if (pkgArch) return pkgArch;
  }

  // 3. On Linux/macOS, check shebang runtime (Node/Python/shell script)
  if (!IS_WIN) {
    const shebang = readShebangRuntime(hit.path);
    if (shebang) return shebang;
  }

  // 4. Managed or npm pure-JS CLI runs on the host Node.js binary
  if (
    meta?.source?.startsWith('npm') ||
    meta?.source?.startsWith('local npm') ||
    meta?.source?.startsWith('managed') ||
    (IS_WIN && (lower.endsWith('.cmd') || lower.endsWith('.ps1')))
  ) {
    if (IS_WIN) {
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

/**
 * Evaluate whether an installed binary's architecture matches the host OS architecture.
 */
export function evaluateArchMatch(arch, hostArch = getHostArch()) {
  if (!arch) {
    return { arch: null, hostArch, status: 'unknown', mismatch: false, label: '—' };
  }

  const lower = String(arch).toLowerCase();
  if (lower === 'neutral' || lower === 'script') {
    return { arch: lower, hostArch, status: 'noarch', mismatch: false, label: lower };
  }

  if (lower.startsWith('js/') || lower.startsWith('py/')) {
    const rtArch = lower.slice(3);
    const mismatch = rtArch !== hostArch;
    return {
      arch: lower,
      hostArch,
      status: mismatch ? 'emulated' : 'native',
      mismatch,
      label: mismatch ? `${lower} (emulated)` : lower,
    };
  }

  if (lower === hostArch || (hostArch === 'arm64' && lower === 'arm64ec')) {
    return {
      arch: lower,
      hostArch,
      status: 'native',
      mismatch: false,
      label: lower,
    };
  }

  return {
    arch: lower,
    hostArch,
    status: 'emulated',
    mismatch: true,
    label: `${lower} (emulated on ${hostArch})`,
  };
}

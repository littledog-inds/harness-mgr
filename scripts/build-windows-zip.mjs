#!/usr/bin/env node
import crypto from 'node:crypto';
import { writeFileAtomic } from '../src/fs-safe.js';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { SEMVER_RE, isDirectRun } from './extract-release-notes.mjs';
import { needsSnapshot, snapshotFiles, verifySnapshot } from './sync-data-snapshots.mjs';
import { checkNpmPackAllowlist, inspectRuntimeModules } from './check-release.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const SUPPORTED_WIN_ARCHES = Object.freeze(['x64', 'arm64']);
export const PORTABLE_ROOT_FILES = Object.freeze(['package.json', 'README.md', 'PRIVACY.md', 'LICENSE', 'CHANGELOG.md']);
export const PE_MACHINE_BY_ARCH = Object.freeze({
  x64: 0x8664,
  arm64: 0xaa64,
});

/**
 * Parse the COFF `Machine` field from a Windows PE executable buffer.
 * Returns `null` if the buffer is not a valid PE binary.
 *
 * @param {Buffer} buf
 * @returns {number | null}
 */
export function readPeMachine(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 0x40) return null;
  if (buf[0] !== 0x4d || buf[1] !== 0x5a) return null; // 'MZ'
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset < 0x40 || peOffset + 6 > buf.length) return null;
  if (
    buf[peOffset] !== 0x50 ||
    buf[peOffset + 1] !== 0x45 ||
    buf[peOffset + 2] !== 0x00 ||
    buf[peOffset + 3] !== 0x00
  ) {
    return null; // 'PE\0\0'
  }
  return buf.readUInt16LE(peOffset + 4);
}

/**
 * Validate that a native Windows launcher buffer is a PE binary matching `arch`.
 *
 * @param {Buffer} buf
 * @param {'x64' | 'arm64'} arch
 * @param {string} [label]
 */
export function assertValidLauncherPe(buf, arch, label = 'launcher-exe') {
  const safeArch = assertValidWinArch(arch);
  const expectedMachine = PE_MACHINE_BY_ARCH[safeArch];
  const actualMachine = readPeMachine(buf);
  if (actualMachine === null) {
    throw new Error(`Invalid ${label}: file is not a valid Windows PE executable.`);
  }
  if (actualMachine !== expectedMachine) {
    throw new Error(
      `Invalid ${label}: PE machine 0x${actualMachine.toString(16)} does not match target arch "${safeArch}" (expected 0x${expectedMachine.toString(16)}).`
    );
  }
}

// Fixed DOS timestamp: 1980-01-01 00:00:00 (ZIP epoch) for 100% deterministic archives across OSes.
const FIXED_DOS_TIME = 0x0000;
const FIXED_DOS_DATE = 0x0021;
const ZIP_UTF8_FLAG = 0x0800;
const ZIP_VERSION = 20;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const SIG_LOCAL_FILE_HEADER = 0x04034b50;
const SIG_CENTRAL_DIR_HEADER = 0x02014b50;
const SIG_END_OF_CENTRAL_DIR = 0x06054b50;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Compute standard IEEE 802.3 CRC-32 checksum for a Buffer.
 *
 * @param {Buffer} buf
 * @returns {number}
 */
export function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Validate a strict SemVer string (without leading `v`).
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function assertValidVersion(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Invalid version: expected a string.');
  }
  if (raw !== raw.trim() || !SEMVER_RE.test(raw)) {
    throw new Error(`Invalid version "${raw}": expected strict semver (e.g. 2.9.1).`);
  }
  return raw;
}

/**
 * Validate target Windows architecture (`x64` or `arm64`).
 *
 * @param {unknown} raw
 * @returns {'x64' | 'arm64'}
 */
export function assertValidWinArch(raw) {
  if (raw !== 'x64' && raw !== 'arm64') {
    throw new Error(`Invalid arch "${String(raw)}": expected "x64" or "arm64".`);
  }
  return raw;
}

/**
 * Build the canonical Windows portable zip filename for a release version and architecture.
 *
 * @param {string} version
 * @param {'x64' | 'arm64'} arch
 * @param {'win' | 'winget'} [channel]
 * @returns {string}
 */
export function getWinZipFilename(version, arch, channel = 'win') {
  const safeVersion = assertValidVersion(version);
  const safeArch = assertValidWinArch(arch);
  if (channel !== 'win' && channel !== 'winget') throw new Error('Invalid Windows zip channel.');
  return `harness-mgr-v${safeVersion}-${channel}-${safeArch}.zip`;
}

/**
 * Render the Windows PowerShell launcher (`hm.ps1`, CRLF line endings) placed at portable zip root.
 * Resolves `node.exe` strictly from absolute rooted `%PATH%` entries (never CWD, skipping disconnected
 * or invalid drives) and spawns `node.exe` with exact Win32 argument quoting so quoted and empty
 * arguments pass verbatim under both Windows PowerShell 5.1 and PowerShell 7+.
 *
 * @returns {Buffer}
 */
export function buildHmPs1Launcher() {
  const lines = [
    '#!/usr/bin/env pwsh',
    "$ErrorActionPreference = 'Stop'",
    'function Quote-WinArg([AllowNull()][string]$Arg) {',
    '  if ([string]::IsNullOrEmpty($Arg)) { return \'""\' }',
    '  if ($Arg -notmatch \'[\\s"\\v]\') { return $Arg }',
    '  $sb = New-Object System.Text.StringBuilder',
    '  [void]$sb.Append(\'"\')',
    '  $backslashes = 0',
    '  for ($i = 0; $i -lt $Arg.Length; $i++) {',
    '    $c = $Arg[$i]',
    '    if ($c -eq [char]92) {',
    '      $backslashes++',
    '    } elseif ($c -eq [char]34) {',
    '      [void]$sb.Append([char]92, $backslashes * 2 + 1)',
    '      [void]$sb.Append([char]34)',
    '      $backslashes = 0',
    '    } else {',
    '      if ($backslashes -gt 0) {',
    '        [void]$sb.Append([char]92, $backslashes)',
    '        $backslashes = 0',
    '      }',
    '      [void]$sb.Append($c)',
    '    }',
    '  }',
    '  if ($backslashes -gt 0) { [void]$sb.Append([char]92, $backslashes * 2) }',
    '  [void]$sb.Append(\'"\')',
    '  return $sb.ToString()',
    '}',
    '$nodeExe = $null',
    "foreach ($rawDir in ($env:PATH -split ';')) {",
    '  if ([string]::IsNullOrWhiteSpace($rawDir)) { continue }',
    '  $dir = $rawDir.Trim().Trim(\'"\')',
    '  if ([string]::IsNullOrWhiteSpace($dir)) { continue }',
    "  $isAbsDrive = ($dir.Length -ge 3 -and [char]::IsLetter($dir[0]) -and $dir[1] -eq ':' -and ($dir[2] -eq '\\' -or $dir[2] -eq '/'))",
    "  $isUnc = ($dir.StartsWith('\\\\') -and $dir.Length -gt 2)",
    '  if (-not ($isAbsDrive -or $isUnc)) { continue }',
    '  try {',
    "    $candidate = [System.IO.Path]::Combine($dir, 'node.exe')",
    '    if ([System.IO.File]::Exists($candidate)) {',
    '      $nodeExe = $candidate',
    '      break',
    '    }',
    '  } catch {',
    '    continue',
    '  }',
    '}',
    'if ($null -eq $nodeExe) {',
    "  [Console]::Error.WriteLine('harness-mgr (hm) requires Node.js >= 26.0.0 on PATH. Install from https://nodejs.org/ or run: winget install OpenJS.NodeJS.LTS')",
    '  exit 1',
    '}',
    "$entryScript = [System.IO.Path]::Combine($PSScriptRoot, 'bin', 'hm.js')",
    '$quotedArgs = New-Object System.Collections.Generic.List[string]',
    '[void]$quotedArgs.Add((Quote-WinArg $entryScript))',
    'foreach ($a in $args) {',
    '  [void]$quotedArgs.Add((Quote-WinArg ([string]$a)))',
    '}',
    '$psi = New-Object System.Diagnostics.ProcessStartInfo',
    '$psi.FileName = $nodeExe',
    "$psi.Arguments = ($quotedArgs -join ' ')",
    '$psi.WorkingDirectory = (Get-Location -PSProvider FileSystem).ProviderPath',
    '$psi.UseShellExecute = $false',
    '$proc = [System.Diagnostics.Process]::Start($psi)',
    'if ($null -eq $proc) { exit 1 }',
    '$proc.WaitForExit()',
    '$code = $proc.ExitCode',
    '$proc.Dispose()',
    'exit $code',
    '',
  ];
  return Buffer.from(lines.join('\r\n'), 'utf8');
}

/**
 * Render deterministic per-architecture metadata (`PORTABLE-META.json`) placed at archive root.
 *
 * @param {string} version
 * @param {'x64' | 'arm64'} arch
 * @returns {Buffer}
 */
export function buildPortableMeta(version, arch) {
  const safeVersion = assertValidVersion(version);
  const safeArch = assertValidWinArch(arch);
  const payload = {
    name: 'harness-mgr',
    version: safeVersion,
    platform: 'win32',
    arch: safeArch,
  };
  return Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function assertSafeZipEntryName(rawName) {
  if (typeof rawName !== 'string' || !rawName) {
    throw new Error('ZIP entry name must be a non-empty string.');
  }
  if (
    rawName.includes('\\') ||
    rawName.includes('\0') ||
    rawName.startsWith('/') ||
    rawName.endsWith('/') ||
    rawName.includes('//')
  ) {
    throw new Error(`Unsafe ZIP entry name "${rawName}".`);
  }
  const segments = rawName.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Unsafe ZIP entry path segment in "${rawName}".`);
    }
  }
  return rawName;
}

/**
 * Create a 100% deterministic, standard ZIP archive buffer using built-in `node:zlib`.
 * Entries are sorted lexicographically by POSIX name and stamped with a fixed DOS epoch.
 *
 * @param {Array<{ name: string, data: Buffer }>} entries
 * @returns {Buffer}
 */
export function createDeterministicZip(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('createDeterministicZip requires at least one entry.');
  }
  if (entries.length > 0xffff) {
    throw new Error(`ZIP archive supports at most 65535 entries (got ${entries.length}).`);
  }

  const normalized = entries.map((entry) => {
    const name = assertSafeZipEntryName(entry?.name);
    const data = Buffer.isBuffer(entry?.data) ? entry.data : Buffer.from(entry?.data ?? '');
    return { name, data };
  });

  normalized.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const seen = new Set();
  for (const entry of normalized) {
    if (seen.has(entry.name)) {
      throw new Error(`Duplicate ZIP entry "${entry.name}".`);
    }
    seen.add(entry.name);
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of normalized) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    if (nameBuf.length > 0xffff) {
      throw new Error(`ZIP entry name too long: "${entry.name}".`);
    }
    const rawData = entry.data;
    const checksum = crc32(rawData);

    let method = ZIP_METHOD_STORE;
    let payload = rawData;
    if (rawData.length > 0) {
      const deflated = zlib.deflateRawSync(rawData, { level: 9 });
      if (deflated.length < rawData.length) {
        method = ZIP_METHOD_DEFLATE;
        payload = deflated;
      }
    }

    if (rawData.length > 0xffffffff || payload.length > 0xffffffff || offset > 0xffffffff) {
      throw new Error(`ZIP32 size/offset limit exceeded at "${entry.name}".`);
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(SIG_LOCAL_FILE_HEADER, 0);
    localHeader.writeUInt16LE(ZIP_VERSION, 4);
    localHeader.writeUInt16LE(ZIP_UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(FIXED_DOS_TIME, 10);
    localHeader.writeUInt16LE(FIXED_DOS_DATE, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(SIG_CENTRAL_DIR_HEADER, 0);
    centralHeader.writeUInt16LE(ZIP_VERSION, 4);
    centralHeader.writeUInt16LE(ZIP_VERSION, 6);
    centralHeader.writeUInt16LE(ZIP_UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(FIXED_DOS_TIME, 12);
    centralHeader.writeUInt16LE(FIXED_DOS_DATE, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_END_OF_CENTRAL_DIR, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(normalized.length, 8);
  eocd.writeUInt16LE(normalized.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

/**
 * Parse and CRC-verify all entries in a standard ZIP buffer (store & deflate).
 *
 * @param {Buffer} zipBuffer
 * @returns {Map<string, Buffer>}
 */
export function readZipEntries(zipBuffer) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new Error('Invalid ZIP buffer: too short.');
  }

  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === SIG_END_OF_CENTRAL_DIR) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP buffer: End of Central Directory record not found.');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const centralSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const centralOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (centralOffset + centralSize > eocdOffset) {
    throw new Error('Invalid ZIP buffer: Central Directory bounds exceed archive.');
  }

  const out = new Map();
  let cursor = centralOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > centralOffset + centralSize) {
      throw new Error('Invalid ZIP buffer: truncated Central Directory entry.');
    }
    if (zipBuffer.readUInt32LE(cursor) !== SIG_CENTRAL_DIR_HEADER) {
      throw new Error(`Invalid ZIP buffer: bad Central Directory signature at offset ${cursor}.`);
    }
    const method = zipBuffer.readUInt16LE(cursor + 10);
    const expectedCrc = zipBuffer.readUInt32LE(cursor + 16);
    const compSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

    const name = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > centralOffset) {
      throw new Error(`Invalid ZIP buffer: local header offset out of bounds for "${name}".`);
    }
    if (zipBuffer.readUInt32LE(localHeaderOffset) !== SIG_LOCAL_FILE_HEADER) {
      throw new Error(`Invalid ZIP buffer: bad Local File Header signature for "${name}".`);
    }
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > centralOffset) {
      throw new Error(`Invalid ZIP buffer: payload out of bounds for "${name}".`);
    }

    const compBuf = zipBuffer.subarray(dataStart, dataEnd);
    let rawData;
    if (method === ZIP_METHOD_STORE) {
      rawData = Buffer.from(compBuf);
    } else if (method === ZIP_METHOD_DEFLATE) {
      rawData = zlib.inflateRawSync(compBuf);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for "${name}".`);
    }

    if (rawData.length !== uncompSize) {
      throw new Error(`ZIP size mismatch for "${name}": expected ${uncompSize}, got ${rawData.length}.`);
    }
    const actualCrc = crc32(rawData);
    if (actualCrc !== expectedCrc) {
      throw new Error(`ZIP CRC-32 mismatch for "${name}": expected ${expectedCrc}, got ${actualCrc}.`);
    }
    out.set(name, rawData);
  }

  return out;
}

/**
 * Collect all allowlisted repository runtime/package files for the Windows portable zip.
 * Rejects symlinks and verifies the collected file list against `checkNpmPackAllowlist`.
 *
 * @param {string} [repoRoot]
 * @returns {string[]}
 */
export function collectPortableRepoFiles(repoRoot = REPO_ROOT) {
  const absRoot = path.resolve(repoRoot);
  const runtimeInventory = inspectRuntimeModules(absRoot);
  if (runtimeInventory.symlinks.length > 0) {
    throw new Error(
      `Portable zip refuses symlinked runtime paths: ${runtimeInventory.symlinks.join(', ')}`
    );
  }

  const collected = new Set(runtimeInventory.files);

  const collectShallowFiles = (dirName, matcher) => {
    let absDir = absRoot;
    for (const part of dirName.split('/')) {
      absDir = path.join(absDir, part);
      const stat = fs.lstatSync(absDir, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) {
        throw new Error(`Portable zip refuses symlinked directory "${path.relative(absRoot, absDir)}".`);
      }
      if (!stat?.isDirectory()) return;
    }
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const rel = `${dirName}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        throw new Error(`Portable zip refuses symlinked file "${rel}".`);
      }
      if (entry.isFile() && matcher.test(entry.name)) {
        collected.add(rel);
      }
    }
  };

  collectShallowFiles('catalog', /^[^/]+\.json$/);
  collectShallowFiles('feeds', /^[^/]+\.json$/);
  collectShallowFiles('skills/hm', /^SKILL\.md$/);
  collectShallowFiles('man', /^[a-z0-9._-]+\.[1-9]$/);

  for (const rootFile of PORTABLE_ROOT_FILES) {
    const absFile = path.join(absRoot, rootFile);
    let lstat;
    try {
      lstat = fs.lstatSync(absFile);
    } catch {
      continue;
    }
    if (lstat.isSymbolicLink()) {
      throw new Error(`Portable zip refuses symlinked root file "${rootFile}".`);
    }
    if (lstat.isFile()) {
      collected.add(rootFile);
    }
  }

  const sortedFiles = [...collected].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const expectedRuntimeFiles = [...runtimeInventory.files];
  const version = JSON.parse(readRegularFileNoFollow(path.join(absRoot, 'package.json'), 'Invalid package.json')).version;
  if (needsSnapshot(absRoot, version)) {
    verifySnapshot(absRoot);
    expectedRuntimeFiles.push(...snapshotFiles);
  }
  const allowRes = checkNpmPackAllowlist(sortedFiles, {
    expectedRuntimeFiles,
  });
  if (!allowRes.ok) {
    throw new Error(`Portable zip allowlist failed:\n  - ${allowRes.errors.join('\n  - ')}`);
  }

  return sortedFiles;
}

/**
 * Read a regular file through one file descriptor, so the type check and the read
 * cannot race against a path swap (CodeQL js/file-system-race).
 *
 * @param {string} absPath
 * @param {string} refusal error message for a symlink or non-regular file
 * @returns {Buffer}
 */
function readRegularFileNoFollow(absPath, refusal) {
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  let fd;
  try {
    // O_NONBLOCK keeps a FIFO from blocking the open; it does not change regular-file reads.
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | noFollow | (fs.constants.O_NONBLOCK || 0));
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) throw new Error(refusal);
    throw err;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(refusal);
    // Windows has no O_NOFOLLOW: reject a symlink after the open instead.
    if (!noFollow && fs.lstatSync(absPath).isSymbolicLink()) throw new Error(refusal);
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Build deterministic Windows portable zip archive(s) and return artifact metadata + SHA-256 digests.
 *
 * @param {{
 *   version?: string,
 *   arch?: 'x64' | 'arm64' | 'all',
 *   outDir?: string,
 *   repoRoot?: string,
 *   launcherExePath?: string | null,
 *   launcherExeX64Path?: string | null,
 *   launcherExeArm64Path?: string | null,
 *   includeWinget?: boolean,
 *   writeChecksumsPath?: string | null,
 * }} [options]
 */
export function buildWindowsPortableZips(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || REPO_ROOT);
  const pkgPath = path.join(repoRoot, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const pkgVersion = assertValidVersion(pkg?.version);
  const version =
    options.version === undefined ? pkgVersion : assertValidVersion(options.version);
  if (version !== pkgVersion) {
    throw new Error(
      `Version mismatch: requested "${version}" does not match package.json version "${pkgVersion}".`
    );
  }

  const rawArch = options.arch ?? 'all';
  const arches =
    rawArch === 'all' ? [...SUPPORTED_WIN_ARCHES] : [assertValidWinArch(rawArch)];

  if (options.launcherExePath && arches.length > 1) {
    throw new Error(
      '--launcher-exe cannot be used with --arch all; pass --arch x64 or --arch arm64, or use --launcher-exe-x64 and --launcher-exe-arm64.'
    );
  }
  if (
    options.launcherExePath &&
    ((arches[0] === 'x64' && options.launcherExeX64Path) ||
      (arches[0] === 'arm64' && options.launcherExeArm64Path))
  ) {
    throw new Error(
      `Conflicting launcher options: do not combine --launcher-exe with --launcher-exe-${arches[0]}.`
    );
  }

  const launcherPathByArch = {
    x64: options.launcherExeX64Path ?? (arches.length === 1 && arches[0] === 'x64' ? options.launcherExePath : null),
    arm64: options.launcherExeArm64Path ?? (arches.length === 1 && arches[0] === 'arm64' ? options.launcherExePath : null),
  };

  /** @type {Record<'x64' | 'arm64', Buffer | null>} */
  const launcherBufByArch = { x64: null, arm64: null };
  for (const arch of arches) {
    const rawLauncherPath = launcherPathByArch[arch];
    if (!rawLauncherPath && options.includeWinget) {
      throw new Error(`WinGet zip requires a native ${arch} launcher.`);
    }
    if (!rawLauncherPath) continue;
    const absExe = path.resolve(rawLauncherPath);
    const exeBuf = readRegularFileNoFollow(
      absExe,
      `Launcher executable "${rawLauncherPath}" must be a regular non-symlink file.`
    );
    assertValidLauncherPe(exeBuf, arch, `--launcher-exe-${arch}`);
    launcherBufByArch[arch] = exeBuf;
  }

  const outDir = path.resolve(options.outDir || path.join(repoRoot, 'dist'));
  const repoFiles = collectPortableRepoFiles(repoRoot);

  /** @type {Array<{ name: string, data: Buffer }>} */
  const baseEntries = [{ name: 'hm.ps1', data: buildHmPs1Launcher() }];

  for (const relPath of repoFiles) {
    const absFile = path.join(repoRoot, relPath);
    baseEntries.push({
      name: relPath,
      data: readRegularFileNoFollow(absFile, `Refusing non-regular or symlinked file "${relPath}".`),
    });
  }

  fs.mkdirSync(outDir, { recursive: true });

  const artifacts = [];
  for (const arch of arches) {
    const archEntries = [
      ...baseEntries,
      { name: 'PORTABLE-META.json', data: buildPortableMeta(version, arch) },
    ];
    if (launcherBufByArch[arch]) {
      archEntries.push({ name: 'hm.exe', data: launcherBufByArch[arch] });
    }
    const zipBuffer = createDeterministicZip(archEntries);
    const sha256 = crypto.createHash('sha256').update(zipBuffer).digest('hex');
    const sha256Upper = sha256.toUpperCase();
    const filenames = [getWinZipFilename(version, arch)];
    if (options.includeWinget) filenames.push(getWinZipFilename(version, arch, 'winget'));
    for (const filename of filenames) {
      const outPath = path.join(outDir, filename);
      writeFileAtomic(outPath, zipBuffer);
      artifacts.push({
        arch,
        version,
        filename,
        outPath,
        sha256,
        sha256Upper,
        bytes: zipBuffer.length,
        entryCount: archEntries.length,
        hasNativeExe: Boolean(launcherBufByArch[arch]),
      });
    }
  }

  let checksumsPath = null;
  if (options.writeChecksumsPath) {
    checksumsPath = path.resolve(options.writeChecksumsPath);
    fs.mkdirSync(path.dirname(checksumsPath), { recursive: true });
    const lines = artifacts.map((art) => `${art.sha256}  ${art.filename}`);
    writeFileAtomic(checksumsPath, `${lines.join('\n')}\n`);
  }

  return {
    version,
    outDir,
    entryCount: artifacts[0]?.entryCount ?? 0,
    checksumsPath,
    artifacts,
  };
}

export function formatUsage() {
  return [
    'Usage:',
    '  node scripts/build-windows-zip.mjs [options]',
    '',
    'Options:',
    '  --version <X.Y.Z>              Release semver version (must match package.json)',
    '  --arch <x64|arm64|all>         Target Windows architecture(s) (default: all)',
    '  --out-dir <path>               Output directory (default: dist)',
    '  --repo-root <path>             Repository root (default: repo root)',
    '  --launcher-exe <path>          Native hm.exe launcher (requires single --arch x64|arm64)',
    '  --launcher-exe-x64 <path>      Native x64 PE hm.exe launcher for win-x64 zip',
    '  --launcher-exe-arm64 <path>    Native arm64 PE hm.exe launcher for win-arm64 zip',
    '  --include-winget               Also write dedicated WinGet zips (requires native launchers)',
    '  --write-checksums <path>       Write SHA256SUMS-format checksum file for built zips',
    '  --json                         Print machine-readable JSON summary',
    '  -h, --help                     Show this help message',
  ].join('\n');
}

/**
 * Parse CLI arguments for `build-windows-zip.mjs`.
 *
 * @param {string[]} [argv]
 */
export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    version: null,
    arch: 'all',
    outDir: null,
    repoRoot: null,
    launcherExe: null,
    launcherExeX64: null,
    launcherExeArm64: null,
    includeWinget: false,
    writeChecksums: null,
    json: false,
    help: false,
  };

  const valueFlags = new Map([
    ['--version', 'version'],
    ['--arch', 'arch'],
    ['--out-dir', 'outDir'],
    ['--repo-root', 'repoRoot'],
    ['--launcher-exe', 'launcherExe'],
    ['--launcher-exe-x64', 'launcherExeX64'],
    ['--launcher-exe-arm64', 'launcherExeArm64'],
    ['--write-checksums', 'writeChecksums'],
  ]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '--include-winget') {
      opts.includeWinget = true;
      continue;
    }
    if (arg === '--json') {
      opts.json = true;
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : null;

    if (valueFlags.has(flag)) {
      const val = inlineVal !== null ? inlineVal : argv[++i];
      if (typeof val !== 'string' || !val.trim() || (inlineVal === null && val.startsWith('-'))) {
        return { ...opts, error: `Option "${flag}" requires a value.` };
      }
      opts[valueFlags.get(flag)] = val;
      continue;
    }

    return { ...opts, error: `Unknown argument "${arg}". Run with --help for usage.` };
  }

  return { ...opts, error: null };
}

function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.error) {
    console.error(`[build-windows-zip] Error: ${cli.error}`);
    process.exit(2);
  }
  if (cli.help) {
    console.log(formatUsage());
    process.exit(0);
  }

  let result;
  try {
    result = buildWindowsPortableZips({
      version: cli.version ?? undefined,
      arch: /** @type {'x64' | 'arm64' | 'all'} */ (cli.arch),
      outDir: cli.outDir ?? undefined,
      repoRoot: cli.repoRoot ?? undefined,
      launcherExePath: cli.launcherExe ?? undefined,
      launcherExeX64Path: cli.launcherExeX64 ?? undefined,
      launcherExeArm64Path: cli.launcherExeArm64 ?? undefined,
      includeWinget: cli.includeWinget,
      writeChecksumsPath: cli.writeChecksums ?? undefined,
    });
  } catch (err) {
    console.error(`[build-windows-zip] Error: ${err.message}`);
    process.exit(1);
  }

  if (cli.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const art of result.artifacts) {
      console.log(
        `[build-windows-zip] ${art.filename} (${art.bytes} bytes, ${art.entryCount} entries) sha256=${art.sha256}`
      );
    }
  }
}

if (isDirectRun(process.argv[1], __filename)) {
  main();
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  getHostArch,
  readMachOArch,
  readNativeBinaryArch,
  createLinuxX64EmulationProbe,
  hasLinuxX64Emulation,
  inspectShebangRuntime,
  readShebangRuntime,
  inspectNpmPackageArch,
  detectHarnessArch,
  evaluateArchMatch,
} from '../src/arch.js';
import {
  DESKTOP_CATALOG,
  parseXmlPlist,
  parseBinaryPlist,
  parseInfoPlist,
  matchesMacBundleIdAllowlist,
  verifyMacAppBundleIdentity,
  scanMacDesktopApps,
  attachDesktopApps,
  launchDesktopApp,
} from '../src/desktop.js';
import {
  extractMacAppBundle,
  parseMacPsOutput,
  readMacProcesses,
  buildDynamicProcessRegistry,
  scanRunningProcesses,
} from '../src/processes.js';
import { buildFixArchAction } from '../src/scanner.js';
import { runDoctorDiagnostics } from '../src/doctor.js';
import { getDoctorDisplayItems } from '../src/tui/doctor.js';

// ── Synthetic Binary Builders (zero OS dependencies) ─────────────────────────

const CPU_TYPE_ARM64 = 0x0100000c;
const CPU_TYPE_X86_64 = 0x01000007;
const CPU_TYPE_X86 = 0x00000007;
const CPU_TYPE_ARM = 0x0000000c;
const CPU_TYPE_PPC = 0x00000012;
const CPU_TYPE_PPC64 = 0x01000012;

function makeThinMachO(cpuType, { is64 = true, littleEndian = true } = {}) {
  const buf = Buffer.alloc(32);
  if (littleEndian) {
    buf.writeUInt32BE(is64 ? 0xcffaedfe : 0xcefaedfe, 0);
    buf.writeUInt32LE(cpuType >>> 0, 4);
  } else {
    buf.writeUInt32BE(is64 ? 0xfeedfacf : 0xfeedface, 0);
    buf.writeUInt32BE(cpuType >>> 0, 4);
  }
  return buf;
}

function makeFatMachO(cpuTypes, { is64 = false, littleEndian = false } = {}) {
  const entrySize = is64 ? 32 : 20;
  const buf = Buffer.alloc(8 + cpuTypes.length * entrySize);
  const magic = is64
    ? (littleEndian ? 0xbfbafeca : 0xcafebabf)
    : (littleEndian ? 0xbebafeca : 0xcafebabe);
  buf.writeUInt32BE(magic, 0);
  if (littleEndian) {
    buf.writeUInt32LE(cpuTypes.length, 4);
  } else {
    buf.writeUInt32BE(cpuTypes.length, 4);
  }
  for (let i = 0; i < cpuTypes.length; i++) {
    const off = 8 + i * entrySize;
    if (littleEndian) {
      buf.writeUInt32LE(cpuTypes[i] >>> 0, off);
    } else {
      buf.writeUInt32BE(cpuTypes[i] >>> 0, off);
    }
  }
  return buf;
}

/**
 * Minimal Apple `bplist00` encoder for test fixtures (supports ASCII strings, UTF-16BE strings, and integers).
 */
function encodeBplist00Dict(entries) {
  const encodeLength = (typeNibble, count) => {
    if (count < 0x0f) {
      return Buffer.from([(typeNibble << 4) | count]);
    }
    if (count <= 0xff) {
      return Buffer.from([(typeNibble << 4) | 0x0f, 0x10, count]);
    }
    const b = Buffer.alloc(4);
    b[0] = (typeNibble << 4) | 0x0f;
    b[1] = 0x11;
    b.writeUInt16BE(count, 2);
    return b;
  };

  const encodeValue = (val) => {
    if (typeof val === 'number' && Number.isInteger(val) && val >= 0 && val <= 0xffff) {
      const b = Buffer.alloc(3);
      b[0] = 0x11; // 2-byte int
      b.writeUInt16BE(val, 1);
      return b;
    }
    const str = String(val);
    const isAscii = /^[\x00-\x7f]*$/.test(str);
    if (isAscii) {
      const data = Buffer.from(str, 'latin1');
      return Buffer.concat([encodeLength(0x5, data.length), data]);
    }
    const utf16le = Buffer.from(str, 'utf16le');
    const utf16be = Buffer.alloc(utf16le.length);
    for (let i = 0; i < utf16le.length; i += 2) {
      utf16be[i] = utf16le[i + 1];
      utf16be[i + 1] = utf16le[i];
    }
    return Buffer.concat([encodeLength(0x6, str.length), utf16be]);
  };

  const pairs = Object.entries(entries);
  const objects = [];
  // Object 0: top-level dict
  const dictHeader = encodeLength(0xd, pairs.length);
  const keyRefs = Buffer.alloc(pairs.length);
  const valRefs = Buffer.alloc(pairs.length);
  for (let i = 0; i < pairs.length; i++) {
    keyRefs[i] = 1 + i * 2;
    valRefs[i] = 2 + i * 2;
  }
  objects.push(Buffer.concat([dictHeader, keyRefs, valRefs]));

  for (const [k, v] of pairs) {
    objects.push(encodeValue(k));
    objects.push(encodeValue(v));
  }

  const header = Buffer.from('bplist00', 'ascii');
  const offsets = [];
  let cursor = header.length;
  for (const obj of objects) {
    offsets.push(cursor);
    cursor += obj.length;
  }

  const offsetTableOffset = cursor;
  const offsetTable = Buffer.alloc(objects.length * 2);
  for (let i = 0; i < offsets.length; i++) {
    offsetTable.writeUInt16BE(offsets[i], i * 2);
  }

  const trailer = Buffer.alloc(32);
  trailer[6] = 2; // offsetIntSize = 2 bytes
  trailer[7] = 1; // objectRefSize = 1 byte
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(0n, 16); // topObject = 0
  trailer.writeBigUInt64BE(BigInt(offsetTableOffset), 24);

  return Buffer.concat([header, ...objects, offsetTable, trailer]);
}

function createFakeMacApp(rootDir, appName, { plistXml, plistBuf, executableName, binaryBuf, electronPkgVer } = {}) {
  const appPath = path.join(rootDir, appName);
  const contentsDir = path.join(appPath, 'Contents');
  const macOsDir = path.join(contentsDir, 'MacOS');
  fs.mkdirSync(macOsDir, { recursive: true });

  if (plistBuf) {
    fs.writeFileSync(path.join(contentsDir, 'Info.plist'), plistBuf);
  } else if (typeof plistXml === 'string') {
    fs.writeFileSync(path.join(contentsDir, 'Info.plist'), plistXml, 'utf8');
  }

  if (executableName && binaryBuf) {
    fs.writeFileSync(path.join(macOsDir, executableName), binaryBuf);
  }

  if (electronPkgVer) {
    const appResDir = path.join(contentsDir, 'Resources', 'app');
    fs.mkdirSync(appResDir, { recursive: true });
    fs.writeFileSync(path.join(appResDir, 'package.json'), JSON.stringify({ version: electronPkgVer }), 'utf8');
  }

  return appPath;
}

// ═════════════════════════════════════════════════════════════════════════════
// #97: macOS Mach-O binaries, darwin npm optional deps, Rosetta 2 host arch
// ═════════════════════════════════════════════════════════════════════════════

test('#97: readMachOArch parses thin 64-bit, thin 32-bit, and Universal/Fat Mach-O headers', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-macho-'));
  try {
    const writeBin = (name, buf) => {
      const p = path.join(tmp, name);
      fs.writeFileSync(p, buf);
      return p;
    };

    assert.equal(readMachOArch(writeBin('arm64-thin', makeThinMachO(CPU_TYPE_ARM64))), 'arm64');
    assert.equal(readMachOArch(writeBin('arm64-32-thin', makeThinMachO(0x0200000c))), 'arm64_32');
    assert.equal(readMachOArch(writeBin('x64-thin', makeThinMachO(CPU_TYPE_X86_64))), 'x64');
    assert.equal(readMachOArch(writeBin('x86-thin', makeThinMachO(CPU_TYPE_X86, { is64: false }))), 'x86');
    assert.equal(readMachOArch(writeBin('arm-thin', makeThinMachO(CPU_TYPE_ARM, { is64: false }))), 'arm');
    assert.equal(
      readMachOArch(writeBin('ppc64-be', makeThinMachO(CPU_TYPE_PPC64, { is64: true, littleEndian: false }))),
      'ppc64'
    );
    assert.equal(
      readMachOArch(writeBin('ppc-be', makeThinMachO(CPU_TYPE_PPC, { is64: false, littleEndian: false }))),
      'ppc'
    );
    assert.equal(readMachOArch(writeBin('unknown-cpu', makeThinMachO(0x00000099))), '0x99');

    // Universal / Fat binaries (32-bit BE/LE & 64-bit BE/LE)
    assert.equal(
      readMachOArch(writeBin('fat32-be-univ', makeFatMachO([CPU_TYPE_X86_64, CPU_TYPE_ARM64]))),
      'universal'
    );
    assert.equal(
      readMachOArch(writeBin('fat32-le-univ', makeFatMachO([CPU_TYPE_ARM64, CPU_TYPE_X86_64], { littleEndian: true }))),
      'universal'
    );
    assert.equal(
      readMachOArch(writeBin('fat64-be-univ', makeFatMachO([CPU_TYPE_ARM64, CPU_TYPE_X86_64], { is64: true }))),
      'universal'
    );
    assert.equal(
      readMachOArch(
        writeBin('fat64-le-univ', makeFatMachO([CPU_TYPE_ARM64, CPU_TYPE_X86_64], { is64: true, littleEndian: true }))
      ),
      'universal'
    );
    // Single-slice fat binary collapses to the slice arch
    assert.equal(readMachOArch(writeBin('fat-single', makeFatMachO([CPU_TYPE_ARM64]))), 'arm64');
    // Legacy Intel fat binary without arm64 reports its explicit slices
    assert.equal(
      readMachOArch(writeBin('fat-intel', makeFatMachO([CPU_TYPE_X86_64, CPU_TYPE_X86]))),
      'universal(x64,x86)'
    );

    // Java .class file starts with 0xcafebabe followed by minor=0, major=61 (Java 17) — must NOT match Mach-O
    const javaClass = Buffer.alloc(64);
    javaClass.writeUInt32BE(0xcafebabe, 0);
    javaClass.writeUInt16BE(0, 4);
    javaClass.writeUInt16BE(61, 6);
    assert.equal(readMachOArch(writeBin('Hello.class', javaClass)), null);

    // Non-Mach-O, truncated, and missing files
    assert.equal(readMachOArch(writeBin('plain.txt', Buffer.from('#!/bin/sh\necho hi\n'))), null);
    assert.equal(readMachOArch(writeBin('tiny.bin', Buffer.from([0xcf, 0xfa]))), null);
    assert.equal(readMachOArch(path.join(tmp, 'does-not-exist')), null);

    // readNativeBinaryArch dispatches to Mach-O when platform is darwin
    assert.equal(readNativeBinaryArch(path.join(tmp, 'arm64-thin'), { platform: 'darwin' }), 'arm64');
    assert.equal(readNativeBinaryArch(path.join(tmp, 'fat32-be-univ'), { platform: 'darwin' }), 'universal');
    assert.equal(readNativeBinaryArch(null, { platform: 'darwin' }), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#97: evaluateArchMatch handles Universal Mach-O and Rosetta 2 x64-on-arm64 mismatch', () => {
  assert.deepEqual(evaluateArchMatch('universal', 'arm64'), {
    arch: 'universal',
    hostArch: 'arm64',
    status: 'native',
    mismatch: false,
    label: 'universal',
  });
  assert.deepEqual(evaluateArchMatch('universal', 'x64'), {
    arch: 'universal',
    hostArch: 'x64',
    status: 'native',
    mismatch: false,
    label: 'universal',
  });
  assert.equal(evaluateArchMatch('universal', 'x86').mismatch, true);

  // Legacy Intel universal binary is emulated on Apple Silicon arm64, native on x64
  const intelOnArm = evaluateArchMatch('universal(x64,x86)', 'arm64');
  assert.equal(intelOnArm.status, 'emulated');
  assert.equal(intelOnArm.mismatch, true);

  const intelOnX64 = evaluateArchMatch('universal(x64,x86)', 'x64');
  assert.equal(intelOnX64.status, 'native');
  assert.equal(intelOnX64.mismatch, false);

  // Thin x64 Mach-O on Apple Silicon arm64 is emulated
  assert.deepEqual(evaluateArchMatch('x64', 'arm64', { platform: 'darwin' }), {
    arch: 'x64',
    hostArch: 'arm64',
    status: 'emulated',
    mismatch: true,
    label: 'x64 (emulated on arm64)',
  });

  // Thin arm64 Mach-O on Apple Silicon arm64 is native
  assert.deepEqual(evaluateArchMatch('arm64', 'arm64'), {
    arch: 'arm64',
    hostArch: 'arm64',
    status: 'native',
    mismatch: false,
    label: 'arm64',
  });
});

test('#97: inspectNpmPackageArch & detectHarnessArch recognize darwin/macos optional deps and Mach-O bins', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-darwin-npm-'));
  try {
    // Scoped package with darwin-arm64 optional dep
    const scopedPkg = path.join(tmp, 'nm1', 'node_modules', '@openai', 'codex');
    fs.mkdirSync(scopedPkg, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'nm1', 'node_modules', '@openai', 'codex-darwin-arm64'), { recursive: true });
    assert.equal(inspectNpmPackageArch(scopedPkg, '@openai/codex', { platform: 'darwin' }), 'arm64');
    // Must not match darwin pkg when inspecting for linux
    assert.equal(inspectNpmPackageArch(scopedPkg, '@openai/codex', { platform: 'linux' }), null);

    // Unscoped package with macos-x64 optional dep
    const unscopedPkg = path.join(tmp, 'nm2', 'node_modules', 'opencode');
    fs.mkdirSync(unscopedPkg, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'nm2', 'node_modules', 'opencode-macos-x64'), { recursive: true });
    assert.equal(inspectNpmPackageArch(unscopedPkg, 'opencode', { platform: 'darwin' }), 'x64');

    // Universal darwin optional dep
    const univPkg = path.join(tmp, 'nm3', 'node_modules', 'toolx');
    fs.mkdirSync(univPkg, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'nm3', 'node_modules', 'toolx-darwin-universal'), { recursive: true });
    assert.equal(inspectNpmPackageArch(univPkg, 'toolx', { platform: 'darwin' }), 'universal');

    // Parent package name differs from optional dep (e.g. opencode-ai -> opencode-darwin-arm64 via package.json)
    const renamedPkg = path.join(tmp, 'nm-opencode', 'node_modules', 'opencode-ai');
    fs.mkdirSync(renamedPkg, { recursive: true });
    fs.writeFileSync(
      path.join(renamedPkg, 'package.json'),
      JSON.stringify({ name: 'opencode-ai', optionalDependencies: { 'opencode-darwin-arm64': '1.0.0' } }),
      'utf8'
    );
    fs.mkdirSync(path.join(tmp, 'nm-opencode', 'node_modules', 'opencode-darwin-arm64'), { recursive: true });
    assert.equal(inspectNpmPackageArch(renamedPkg, 'opencode-ai', { platform: 'darwin', arch: 'arm64' }), 'arm64');

    // Dual-installed arm64 + x64 optional deps resolve to active runtime arch (e.g. x64 under Rosetta)
    const dualPkg = path.join(tmp, 'nm-dual', 'node_modules', '@openai', 'codex');
    fs.mkdirSync(dualPkg, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'nm-dual', 'node_modules', '@openai', 'codex-darwin-arm64'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'nm-dual', 'node_modules', '@openai', 'codex-darwin-x64'), { recursive: true });
    assert.equal(inspectNpmPackageArch(dualPkg, '@openai/codex', { platform: 'darwin', arch: 'x64' }), 'x64');
    assert.equal(inspectNpmPackageArch(dualPkg, '@openai/codex', { platform: 'darwin', arch: 'arm64' }), 'arm64');

    // Must not falsely match unrelated prefix-colliding packages (e.g. @scope/tool vs toolkit-darwin-x64)
    const toolPkg = path.join(tmp, 'nm-collide', 'node_modules', '@scope', 'tool');
    fs.mkdirSync(toolPkg, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'nm-collide', 'node_modules', 'toolkit-darwin-x64'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'nm-collide', 'node_modules', '@scope', 'toolkit-darwin-x64'), { recursive: true });
    assert.equal(inspectNpmPackageArch(toolPkg, '@scope/tool', { platform: 'darwin' }), null);

    // Direct Mach-O binary in packageDir/bin
    const binPkg = path.join(tmp, 'nm4', 'node_modules', 'native-cli');
    fs.mkdirSync(path.join(binPkg, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(binPkg, 'bin', 'native-cli'), makeThinMachO(CPU_TYPE_ARM64));
    assert.equal(inspectNpmPackageArch(binPkg, 'native-cli', { platform: 'darwin' }), 'arm64');

    // detectHarnessArch directly on a Mach-O CLI binary
    const directBin = path.join(tmp, 'claude');
    fs.writeFileSync(directBin, makeThinMachO(CPU_TYPE_ARM64));
    assert.equal(
      detectHarnessArch({ path: directBin }, { source: 'native (~/.local/bin)' }, { platform: 'darwin' }),
      'arm64'
    );

    // detectHarnessArch falls through to darwin optional dep when hit.path is a JS shim
    const shimBin = path.join(tmp, 'codex-shim');
    fs.writeFileSync(shimBin, '#!/usr/bin/env node\nconsole.log(1);\n', 'utf8');
    assert.equal(
      detectHarnessArch(
        { path: shimBin },
        { source: 'npm global', packageDir: scopedPkg, npmPackage: '@openai/codex' },
        { platform: 'darwin' }
      ),
      'arm64'
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#97: getHostArch detects Rosetta 2 translation on macOS using /usr/sbin/sysctl with shell: false', () => {
  const calls = [];
  const rosettaHost = getHostArch({
    platform: 'darwin',
    arch: 'x64',
    spawnSync: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { status: 0, stdout: '1\n', error: null };
    },
  });
  assert.equal(rosettaHost, 'arm64');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, '/usr/sbin/sysctl');
  assert.deepEqual(calls[0].args, ['-n', 'sysctl.proc_translated']);
  assert.equal(calls[0].opts.shell, false);

  // Native Intel Mac (sysctl.proc_translated === 0) stays x64
  assert.equal(
    getHostArch({
      platform: 'darwin',
      arch: 'x64',
      spawnSync: () => ({ status: 0, stdout: '0\n', error: null }),
    }),
    'x64'
  );

  // Missing/failing sysctl falls back safely to x64
  assert.equal(
    getHostArch({
      platform: 'darwin',
      arch: 'x64',
      spawnSync: () => ({ status: 1, stdout: '', error: new Error('ENOENT') }),
    }),
    'x64'
  );

  // Native arm64 macOS does NOT need to spawn sysctl at all
  let spawnedOnArm64 = false;
  assert.equal(
    getHostArch({
      platform: 'darwin',
      arch: 'arm64',
      spawnSync: () => {
        spawnedOnArm64 = true;
        return { status: 0, stdout: '0\n' };
      },
    }),
    'arm64'
  );
  assert.equal(spawnedOnArm64, false);
});

// ═════════════════════════════════════════════════════════════════════════════
// #96: macOS .app bundle detection, Info.plist parsing, and open -a launch
// ═════════════════════════════════════════════════════════════════════════════

test('#96: parseXmlPlist parses top-level keys, ignores nested dicts/arrays, and decodes entities', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <!-- comment should be ignored -->
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleShortVersionString</key>
      <string>9.9.9-nested-decoy</string>
      <key>CFBundleVersion</key>
      <string>9999</string>
    </dict>
  </array>
  <key>LSEnvironment</key>
  <dict>
    <key>CFBundleExecutable</key>
    <string>NestedWrong</string>
  </dict>
  <key>CFBundleShortVersionString</key>
  <string>1.4.2</string>
  <key>CFBundleVersion</key>
  <integer>4201</integer>
  <key>CFBundleExecutable</key>
  <string>Claude &amp; Co</string>
  <key>CdataRaw</key>
  <string><![CDATA[A&amp;B]]></string>
  <key>LSUIElement</key>
  <true/>
  <key>CFBundleIdentifier</key>
  <string>com.anthropic.claudefordesktop</string>
</dict>
</plist>`;

  const parsed = parseXmlPlist(xml);
  assert.equal(parsed.CFBundleShortVersionString, '1.4.2');
  assert.equal(parsed.CFBundleVersion, '4201');
  assert.equal(parsed.CFBundleExecutable, 'Claude & Co');
  assert.equal(parsed.CdataRaw, 'A&amp;B');
  assert.equal(parsed.CFBundleIdentifier, 'com.anthropic.claudefordesktop');
  assert.equal(parseXmlPlist('not xml at all'), null);
});

test('#96: parseBinaryPlist decodes bplist00 ASCII, UTF-16BE, and integer entries and rejects corrupt buffers', () => {
  const buf = encodeBplist00Dict({
    CFBundleShortVersionString: '2.8.1',
    CFBundleVersion: 2810,
    CFBundleExecutable: 'ChatGPT',
    CFBundleDisplayName: 'ChatGPT \u2728',
  });

  const parsed = parseBinaryPlist(buf);
  assert.equal(parsed.CFBundleShortVersionString, '2.8.1');
  assert.equal(parsed.CFBundleVersion, '2810');
  assert.equal(parsed.CFBundleExecutable, 'ChatGPT');
  assert.equal(parsed.CFBundleDisplayName, 'ChatGPT \u2728');

  // Corrupt / truncated / non-bplist buffers fail closed cleanly
  assert.equal(parseBinaryPlist(Buffer.from('bplist00short')), null);
  assert.equal(parseBinaryPlist(Buffer.alloc(64, 0)), null);
  const badTrailer = Buffer.from(buf);
  badTrailer[badTrailer.length - 26] = 9; // invalid offsetIntSize
  assert.equal(parseBinaryPlist(badTrailer), null);
});

test('#96: parseInfoPlist handles XML, binary bplist00, CFBundleVersion fallback, and plutil fallback', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-plist-'));
  try {
    // 1. XML with CFBundleShortVersionString (including ANSI escape sequence that must be stripped)
    const xmlPath = path.join(tmp, 'xml.plist');
    fs.writeFileSync(
      xmlPath,
      `<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>v1.2.3\x1b[31m</string><key>CFBundleVersion</key><string>123</string><key>CFBundleExecutable</key><string>Claude</string></dict></plist>`,
      'utf8'
    );
    const xmlMeta = parseInfoPlist(xmlPath);
    assert.equal(xmlMeta.version, '1.2.3');
    assert.equal(xmlMeta.executable, 'Claude');

    // 2. XML missing CFBundleShortVersionString -> falls back to CFBundleVersion
    const fallbackPath = path.join(tmp, 'fallback.plist');
    fs.writeFileSync(
      fallbackPath,
      `<plist version="1.0"><dict><key>CFBundleVersion</key><string>2026.04.1</string><key>CFBundleExecutable</key><string>Warp</string></dict></plist>`,
      'utf8'
    );
    const fbMeta = parseInfoPlist(fallbackPath);
    assert.equal(fbMeta.version, '2026.04.1');
    assert.equal(fbMeta.shortVersion, null);
    assert.equal(fbMeta.bundleVersion, '2026.04.1');

    // 3. Binary bplist00
    const binPath = path.join(tmp, 'bin.plist');
    fs.writeFileSync(
      binPath,
      encodeBplist00Dict({ CFBundleShortVersionString: '0.19.0', CFBundleExecutable: 'OpenCode' })
    );
    const binMeta = parseInfoPlist(binPath);
    assert.equal(binMeta.version, '0.19.0');
    assert.equal(binMeta.executable, 'OpenCode');

    // 4. Exotic format invokes /usr/bin/plutil fallback on darwin with shell: false
    const exoticPath = path.join(tmp, 'openstep.plist');
    fs.writeFileSync(exoticPath, '{ CFBundleShortVersionString = "3.0.0"; }', 'utf8');
    const plutilCalls = [];
    const fakeFs = {
      statSync: (p) => fs.statSync(p),
      readFileSync: (p) => fs.readFileSync(p),
      existsSync: (p) => p === '/usr/bin/plutil' || fs.existsSync(p),
    };
    const exoticMeta = parseInfoPlist(exoticPath, {
      fs: fakeFs,
      platform: 'darwin',
      spawnSync: (cmd, args, opts) => {
        plutilCalls.push({ cmd, args, opts });
        return {
          status: 0,
          stdout: '<plist><dict><key>CFBundleShortVersionString</key><string>3.0.0</string></dict></plist>',
        };
      },
    });
    assert.equal(exoticMeta.version, '3.0.0');
    assert.equal(plutilCalls.length, 1);
    assert.equal(plutilCalls[0].cmd, '/usr/bin/plutil');
    assert.deepEqual(plutilCalls[0].args, ['-convert', 'xml1', '-o', '-', '--', exoticPath]);
    assert.equal(plutilCalls[0].opts.shell, false);

    // 5. Missing file returns null
    assert.equal(parseInfoPlist(path.join(tmp, 'missing.plist')), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#96: scanMacDesktopApps discovers .app bundles, parses version/Mach-O arch, generates open -a launch, and links CLIs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mac-apps-'));
  try {
    const sysApps = path.join(tmp, 'Applications');
    const fakeHome = path.join(tmp, 'home');
    const userApps = path.join(fakeHome, 'Applications');
    fs.mkdirSync(sysApps, { recursive: true });
    fs.mkdirSync(userApps, { recursive: true });

    // 1. Claude.app in sysApps with XML Info.plist + thin arm64 Mach-O
    const claudeApp = createFakeMacApp(sysApps, 'Claude.app', {
      plistXml: `<plist><dict>
        <key>CFBundleShortVersionString</key><string>0.9.5</string>
        <key>CFBundleExecutable</key><string>Claude</string>
      </dict></plist>`,
      executableName: 'Claude',
      binaryBuf: makeThinMachO(CPU_TYPE_ARM64),
    });

    // 2. ChatGPT.app with binary bplist00 + Universal Mach-O
    createFakeMacApp(sysApps, 'ChatGPT.app', {
      plistBuf: encodeBplist00Dict({
        CFBundleShortVersionString: '1.2026.100',
        CFBundleExecutable: 'ChatGPT',
      }),
      executableName: 'ChatGPT',
      binaryBuf: makeFatMachO([CPU_TYPE_ARM64, CPU_TYPE_X86_64]),
    });

    // 3. Visual Studio Code.app with Electron executable + x64-only Mach-O (emulated on arm64!)
    createFakeMacApp(sysApps, 'Visual Studio Code.app', {
      plistXml: `<plist><dict>
        <key>CFBundleShortVersionString</key><string>1.99.0</string>
        <key>CFBundleExecutable</key><string>Electron</string>
      </dict></plist>`,
      executableName: 'Electron',
      binaryBuf: makeThinMachO(CPU_TYPE_X86_64),
    });

    // 4. Stale plist-only Cursor.app in sysApps MUST be skipped in favor of runnable Cursor.app in ~/Applications
    createFakeMacApp(sysApps, 'Cursor.app', {
      plistXml: `<plist><dict><key>CFBundleShortVersionString</key><string>0.0.1-stale</string></dict></plist>`,
    });
    createFakeMacApp(userApps, 'Cursor.app', {
      executableName: 'Cursor',
      binaryBuf: makeThinMachO(CPU_TYPE_ARM64),
      electronPkgVer: '0.48.2',
    });

    // 4b. Standalone macOS ollama Mach-O binary fallback (when Ollama.app is absent)
    const fakeOllamaBin = path.join(tmp, 'ollama');
    fs.writeFileSync(fakeOllamaBin, makeThinMachO(CPU_TYPE_ARM64));

    // 5. OpenCode.app with corrupt Info.plist -> still detected cleanly as 'installed'
    createFakeMacApp(userApps, 'OpenCode.app', {
      plistXml: '<<<CORRUPT PLIST>>>',
      executableName: 'OpenCode',
      binaryBuf: makeThinMachO(CPU_TYPE_ARM64),
    });

    // 6. Antigravity.app with malicious path traversal in CFBundleExecutable -> blocked cleanly
    createFakeMacApp(sysApps, 'Antigravity.app', {
      plistXml: `<plist><dict>
        <key>CFBundleShortVersionString</key><string>1.5.25</string>
        <key>CFBundleExecutable</key><string>../../etc/passwd</string>
      </dict></plist>`,
    });

    // 7. Hermes local build stamp in ~/.hermes/desktop-build-stamp.json (when Hermes.app absent)
    fs.mkdirSync(path.join(fakeHome, '.hermes'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, '.hermes', 'desktop-build-stamp.json'),
      JSON.stringify({ version: '2.1.0' }),
      'utf8'
    );

    const result = scanMacDesktopApps({
      appDirs: [sysApps, userApps],
      home: fakeHome,
      hostArch: 'arm64',
      ollamaBins: [fakeOllamaBin],
    });

    assert.equal(result.apps.length, DESKTOP_CATALOG.length);
    assert.equal(result.installed.length, 8);

    const byId = new Map(result.apps.map((a) => [a.id, a]));

    // Never labeled 'Linux binary'
    for (const app of result.installed) {
      assert.notEqual(app.source, 'Linux binary');
      assert.ok(app.source);
    }

    const claude = byId.get('claude-desktop');
    assert.equal(claude.installed, true);
    assert.equal(claude.version, '0.9.5');
    assert.equal(claude.arch, 'arm64');
    assert.equal(claude.archStatus, 'native');
    assert.equal(claude.archMismatch, false);
    assert.equal(claude.source, 'macOS App');
    assert.deepEqual(claude.launchAction, {
      type: 'cmd',
      cmd: '/usr/bin/open',
      args: ['-a', claudeApp],
      label: 'Launch Claude Desktop',
    });

    const chatgpt = byId.get('chatgpt-desktop');
    assert.equal(chatgpt.installed, true);
    assert.equal(chatgpt.version, '1.2026.100');
    assert.equal(chatgpt.arch, 'universal');
    assert.equal(chatgpt.archStatus, 'native');
    assert.equal(chatgpt.archMismatch, false);

    const vscode = byId.get('vscode');
    assert.equal(vscode.installed, true);
    assert.equal(vscode.version, '1.99.0');
    assert.equal(vscode.arch, 'x64');
    assert.equal(vscode.archStatus, 'emulated');
    assert.equal(vscode.archMismatch, true);

    const cursor = byId.get('cursor-ide');
    assert.equal(cursor.installed, true);
    assert.equal(cursor.version, '0.48.2');
    assert.equal(cursor.source, '~/Applications');
    assert.equal(cursor.arch, 'arm64');

    const opencode = byId.get('opencode-desktop');
    assert.equal(opencode.installed, true);
    assert.equal(opencode.version, 'installed');
    assert.equal(opencode.arch, 'arm64');

    const agy = byId.get('antigravity-ide');
    assert.equal(agy.installed, true);
    assert.equal(agy.version, '1.5.25');
    assert.equal(agy.bundleExecutable, null);
    assert.equal(agy.arch, null);
    assert.equal(agy.launchAction, null);

    const hermes = byId.get('hermes-desktop');
    assert.equal(hermes.installed, true);
    assert.equal(hermes.version, '2.1.0');
    assert.equal(hermes.source, 'Local build');

    const ollama = byId.get('ollama');
    assert.equal(ollama.installed, true);
    assert.equal(ollama.source, 'macOS binary');
    assert.equal(ollama.arch, 'arm64');
    assert.equal(ollama.launchAction, null);

    // Uninstalled app stays clean
    const warp = byId.get('warp-terminal');
    assert.equal(warp.installed, false);
    assert.equal(warp.launchAction, null);

    // launchDesktopApp executes `/usr/bin/open -a <appPath>` with shell: false
    const spawned = [];
    const launchRes = launchDesktopApp(claude, {
      spawn: (cmd, args, opts) => {
        spawned.push({ cmd, args, opts });
        return { on() {}, unref() {} };
      },
    });
    assert.equal(launchRes.ok, true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].cmd, '/usr/bin/open');
    assert.deepEqual(spawned[0].args, ['-a', claudeApp]);
    assert.equal(spawned[0].opts.shell, false);
    assert.equal(spawned[0].opts.detached, true);

    // attachDesktopApps links macOS apps to their corresponding CLI harnesses
    const harnesses = [
      { id: 'claude' },
      { id: 'codex' },
      { id: 'opencode' },
      { id: 'agy' },
      { id: 'cursor' },
      { id: 'hermes' },
      { id: 'copilot' },
    ];
    attachDesktopApps(harnesses, result);
    const harnessById = new Map(harnesses.map((h) => [h.id, h]));
    assert.equal(harnessById.get('claude').desktopApp?.id, 'claude-desktop');
    assert.equal(harnessById.get('codex').desktopApp?.id, 'chatgpt-desktop');
    assert.equal(harnessById.get('opencode').desktopApp?.id, 'opencode-desktop');
    assert.equal(harnessById.get('agy').desktopApp?.id, 'antigravity-ide');
    assert.equal(harnessById.get('cursor').desktopApp?.id, 'cursor-ide');
    assert.equal(harnessById.get('hermes').desktopApp?.id, 'hermes-desktop');
    assert.equal(harnessById.get('copilot').desktopApp?.id, 'vscode');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// #98: macOS .app bundle Helper & Electron process / AI RAM attribution
// ═════════════════════════════════════════════════════════════════════════════

test('#98: extractMacAppBundle returns outermost .app bundle and rejects non-bundle paths', () => {
  assert.deepEqual(extractMacAppBundle('/Applications/Claude.app/Contents/MacOS/Claude'), {
    bundleName: 'Claude.app',
    bundleLower: 'claude.app',
    bundlePath: '/Applications/Claude.app',
  });

  // Nested Helper .app must resolve to OUTERMOST Claude.app
  assert.deepEqual(
    extractMacAppBundle(
      '/Applications/Claude.app/Contents/Frameworks/Claude Helper (Renderer).app/Contents/MacOS/Claude Helper (Renderer)'
    ),
    {
      bundleName: 'Claude.app',
      bundleLower: 'claude.app',
      bundlePath: '/Applications/Claude.app',
    }
  );

  // Framework helper inside ChatGPT.app
  assert.deepEqual(
    extractMacAppBundle(
      '/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Versions/A/Helpers/Codex (Aperitif Renderer)'
    ),
    {
      bundleName: 'ChatGPT.app',
      bundleLower: 'chatgpt.app',
      bundlePath: '/Applications/ChatGPT.app',
    }
  );

  // VS Code Electron binary inside ~/Applications
  assert.deepEqual(
    extractMacAppBundle('/Users/dev/Applications/Visual Studio Code.app/Contents/MacOS/Electron'),
    {
      bundleName: 'Visual Studio Code.app',
      bundleLower: 'visual studio code.app',
      bundlePath: '/Users/dev/Applications/Visual Studio Code.app',
    }
  );

  // XPC system services, standalone CLIs, and relative paths return null
  assert.equal(
    extractMacAppBundle(
      '/System/Library/Frameworks/AppKit.framework/Versions/C/XPCServices/CursorUIViewService.xpc/Contents/MacOS/CursorUIViewService'
    ),
    null
  );
  assert.equal(extractMacAppBundle('/Users/dev/.local/bin/codex'), null);
  assert.equal(extractMacAppBundle('/opt/homebrew/bin/node'), null);
  assert.equal(extractMacAppBundle('Claude.app/Contents/MacOS/Claude'), null);
  assert.equal(extractMacAppBundle(null), null);
});

test('#98: readMacProcesses invokes /bin/ps and preserves full comm paths with spaces', async () => {
  const calls = [];
  const samplePs = [
    '  101  354099 /Applications/Claude.app/Contents/MacOS/Claude',
    '  102  110000 /Applications/Claude.app/Contents/Frameworks/Claude Helper (Renderer).app/Contents/MacOS/Claude Helper (Renderer)',
    '  103  200000 /Applications/Visual Studio Code.app/Contents/MacOS/Electron',
    '  104   50000 /Users/dev/.local/bin/codex',
  ].join('\n');

  const rows = await readMacProcesses({
    execCapture: async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { code: 0, stdout: samplePs, stderr: '' };
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, '/bin/ps');
  assert.deepEqual(calls[0].args, ['-eo', 'pid=,rss=,comm=']);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].comm, '/Applications/Claude.app/Contents/MacOS/Claude');
  assert.equal(rows[0].appBundle.bundleLower, 'claude.app');
  assert.equal(rows[1].name, 'Claude Helper (Renderer)');
  assert.equal(rows[1].appBundle.bundleLower, 'claude.app');
  assert.equal(rows[2].name, 'Electron');
  assert.equal(rows[2].appBundle.bundleLower, 'visual studio code.app');
  assert.equal(rows[3].name, 'codex');
  assert.equal(rows[3].appBundle, null);
});

test('#98: scanRunningProcesses attributes macOS .app helpers and Electron binaries without double-counting or false matches', async () => {
  const psOutput = [
    // Claude.app main + 3 Helpers + 1 Renderer = 5 procs, 785,000 KiB
    ' 1001 345000 /Applications/Claude.app/Contents/MacOS/Claude',
    ' 1002 100000 /Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper',
    ' 1003 100000 /Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper',
    ' 1004 100000 /Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper',
    ' 1005 140000 /Applications/Claude.app/Contents/Frameworks/Claude Helper (Renderer).app/Contents/MacOS/Claude Helper (Renderer)',
    // ChatGPT.app main + Codex (Aperitif) + Codex (Aperitif Renderer) = 4 procs, 700,000 KiB
    ' 2001 330000 /Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
    ' 2002  90000 /Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Versions/A/Helpers/Codex (Aperitif)',
    ' 2003 140000 /Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Versions/A/Helpers/Codex (Aperitif Renderer)',
    ' 2004 140000 /Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Versions/A/Helpers/Codex (Aperitif Renderer)',
    // Visual Studio Code.app main Electron + Code Helper (Renderer) = 2 procs, 500,000 KiB
    ' 3001 180000 /Applications/Visual Studio Code.app/Contents/MacOS/Electron',
    ' 3002 320000 /Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Renderer).app/Contents/MacOS/Code Helper (Renderer)',
    // Standalone CLI harnesses: codex (2 procs, 120,000 KiB) & claude (1 proc, 80,000 KiB)
    ' 4001  60000 /Users/dev/.local/bin/codex',
    ' 4002  60000 /Users/dev/.local/bin/codex',
    ' 4003  80000 /Users/dev/.local/bin/claude',
    // Ollama.app + standalone ollama daemon = 2 procs, 250,000 KiB combined without double-counting
    ' 4501  50000 /Applications/Ollama.app/Contents/MacOS/Ollama',
    ' 4502 200000 /opt/homebrew/bin/ollama',
    // False-positive traps that MUST NOT be matched:
    ' 5001  30000 /System/Library/Frameworks/AppKit.framework/Versions/C/XPCServices/CursorUIViewService.xpc/Contents/MacOS/CursorUIViewService',
    ' 5002 250000 /Applications/Slack.app/Contents/MacOS/Electron',
    ' 5003  90000 /opt/homebrew/bin/node',
    ' 5004  60000 /usr/bin/python3',
    ' 5005  40000 /Applications/UnknownApp.app/Contents/MacOS/cursor',
  ].join('\n');

  const rawProcesses = parseMacPsOutput(psOutput);
  const res = await scanRunningProcesses({
    platform: 'darwin',
    rawProcesses,
    harnesses: [
      { id: 'claude', commands: ['claude'] },
      { id: 'codex', commands: ['codex'] },
      { id: 'cursor', commands: ['cursor'] },
    ],
    desktopApps: DESKTOP_CATALOG,
  });

  assert.equal(res.available, true);

  // Desktop app attribution
  assert.deepEqual(res.byDesktop.get('claude-desktop'), {
    running: true,
    pidCount: 5,
    ramBytes: 785000 * 1024,
  });
  assert.deepEqual(res.byDesktop.get('chatgpt-desktop'), {
    running: true,
    pidCount: 4,
    ramBytes: 700000 * 1024,
  });
  assert.deepEqual(res.byDesktop.get('vscode'), {
    running: true,
    pidCount: 2,
    ramBytes: 500000 * 1024,
  });
  assert.deepEqual(res.byDesktop.get('ollama'), {
    running: true,
    pidCount: 2,
    ramBytes: 250000 * 1024,
  });

  // False-positive traps never attributed
  assert.equal(res.byDesktop.has('cursor-ide'), false);
  assert.equal(res.byHarness.has('cursor'), false);

  // CLI harness attribution stays separate from desktop .app helpers
  assert.deepEqual(res.byHarness.get('codex'), {
    running: true,
    pidCount: 2,
    ramBytes: 120000 * 1024,
  });
  assert.deepEqual(res.byHarness.get('claude'), {
    running: true,
    pidCount: 1,
    ramBytes: 80000 * 1024,
  });

  // Exact deduplicated total AI RAM (785k + 700k + 500k + 120k + 80k + 250k = 2,435,000 KiB)
  const expectedTotal = (785000 + 700000 + 500000 + 120000 + 80000 + 250000) * 1024;
  assert.equal(res.totalAiRamBytes, expectedTotal);

  const sumActive = res.activeProcesses.reduce((acc, p) => acc + p.ramBytes, 0);
  assert.equal(sumActive, expectedTotal);

  // Sorted descending by RAM and never includes ignored processes
  assert.equal(res.activeProcesses[0].name, 'Claude Desktop');
  assert.equal(res.activeProcesses[1].name, 'ChatGPT Desktop');
  assert.equal(res.activeProcesses[2].name, 'VS Code');
  for (const p of res.activeProcesses) {
    assert.ok(!['Electron', 'CursorUIViewService', 'node', 'python3'].includes(p.name));
  }
});

test('#98: standalone claude CLI on macOS does not falsely mark Claude Desktop as running', async () => {
  const rawProcesses = parseMacPsOutput(' 9001 95000 /Users/dev/.local/bin/claude\n');
  const res = await scanRunningProcesses({
    platform: 'darwin',
    rawProcesses,
    harnesses: [{ id: 'claude', commands: ['claude'] }],
    desktopApps: DESKTOP_CATALOG,
  });

  assert.deepEqual(res.byHarness.get('claude'), {
    running: true,
    pidCount: 1,
    ramBytes: 95000 * 1024,
  });
  assert.equal(res.byDesktop.has('claude-desktop'), false);
  assert.equal(res.totalAiRamBytes, 95000 * 1024);

  // Registry maps all 22 DESKTOP_CATALOG apps to macOS .app bundle names
  const { desktopAppBundles } = buildDynamicProcessRegistry();
  assert.equal(desktopAppBundles.get('claude.app')?.id, 'claude-desktop');
  assert.equal(desktopAppBundles.get('visual studio code.app')?.id, 'vscode');
  assert.equal(desktopAppBundles.get('chatgpt.app')?.id, 'chatgpt-desktop');
});

// ═════════════════════════════════════════════════════════════════════════════
// #107: Rosetta js/x64 fix hint, CFBundleIdentifier allowlists, incompatible Mach-O
// ═════════════════════════════════════════════════════════════════════════════

test('#107/#165: buildFixArchAction avoids npm --cpu=arm64 for js/x64 under Rosetta 2 and restores npm --cpu reinstall for incompatible binaries', () => {
  const npmHarness = {
    id: 'claude',
    name: 'Claude Code',
    vendor: 'Anthropic',
    source: 'npm (@anthropic-ai/claude-code)',
    npmPackage: '@anthropic-ai/claude-code',
  };

  // Pure-JS package running on x64 Node.js under Rosetta 2: MUST NOT offer npm install --cpu=arm64
  const jsMismatch = evaluateArchMatch('js/x64', 'arm64', { platform: 'darwin' });
  assert.equal(jsMismatch.status, 'emulated');
  const jsFix = buildFixArchAction(npmHarness, jsMismatch, { platform: 'darwin' });
  assert.ok(jsFix, 'Should return advisory hint for js/x64 mismatch');
  assert.equal(jsFix.available, false);
  assert.equal(jsFix.cmd, null);
  assert.deepEqual(jsFix.args, []);
  assert.match(jsFix.label, /native arm64 Node\.js/i);
  assert.match(jsFix.note, /Node\.js/i);
  assert.equal(/--cpu=/.test(jsFix.label), false);
  assert.equal(/--cpu=/.test(jsFix.note), false);

  // Python runtime mismatch under Rosetta 2 avoids falsely asserting Python itself is emulated
  const pyMismatch = evaluateArchMatch('py/x64', 'arm64', { platform: 'darwin' });
  const pyFix = buildFixArchAction({ ...npmHarness, id: 'aider', source: 'uv tool' }, pyMismatch, { platform: 'darwin' });
  assert.equal(pyFix.available, false);
  assert.equal(pyFix.cmd, null);
  assert.match(pyFix.label, /Verify native arm64 Python/i);
  assert.match(pyFix.note, /inferred/i);

  // Bun & Deno scripts must not be mislabeled as Node.js
  const tmpScripts = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fixarch-interp-'));
  try {
    const bunScript = path.join(tmpScripts, 'tool-bun');
    const denoScript = path.join(tmpScripts, 'tool-deno');
    fs.writeFileSync(bunScript, '#!/usr/bin/env bun\nconsole.log(1)\n', 'utf8');
    fs.writeFileSync(denoScript, '#!/usr/bin/env deno\nconsole.log(1)\n', 'utf8');

    const bunFix = buildFixArchAction(
      { ...npmHarness, source: 'binary on PATH', activePath: bunScript },
      jsMismatch,
      { platform: 'darwin' }
    );
    assert.equal(bunFix.available, false);
    assert.equal(bunFix.cmd, null);
    assert.match(bunFix.label, /Verify native arm64 Bun/i);
    assert.equal(/Switch to native arm64 Node\.js/i.test(bunFix.label), false);

    const denoFix = buildFixArchAction(
      { ...npmHarness, source: 'binary on PATH', activePath: denoScript },
      jsMismatch,
      { platform: 'darwin' }
    );
    assert.equal(denoFix.available, false);
    assert.equal(denoFix.cmd, null);
    assert.match(denoFix.label, /Verify native arm64 Deno/i);

    const absNodeScript = path.join(tmpScripts, 'tool-abs-node');
    fs.writeFileSync(absNodeScript, '#!/opt/homebrew/bin/node\nconsole.log(1)\n', 'utf8');
    const absNodeFix = buildFixArchAction(
      { ...npmHarness, activePath: absNodeScript },
      jsMismatch,
      { platform: 'darwin' }
    );
    assert.equal(absNodeFix.available, false);
    assert.equal(absNodeFix.cmd, null);
    assert.match(absNodeFix.label, /Verify native arm64 Node\.js/i);
    assert.match(absNodeFix.note, /inferred/i);
  } finally {
    fs.rmSync(tmpScripts, { recursive: true, force: true });
  }

  // Native x64 binary installed via npm on arm64 STILL offers npm install -g --cpu=arm64
  const nativeX64Mismatch = evaluateArchMatch('x64', 'arm64', { platform: 'darwin' });
  const nativeFix = buildFixArchAction(npmHarness, nativeX64Mismatch, { platform: 'darwin' });
  assert.equal(nativeFix.available, true);
  assert.equal(nativeFix.cmd, 'npm');
  assert.deepEqual(nativeFix.args, ['install', '-g', '--cpu=arm64', '@anthropic-ai/claude-code@latest']);

  // #165: Incompatible npm-installed binaries restore native --cpu=<host> reinstall without Rosetta/emulation wording;
  // other install sources keep returning null.
  const ppcIncompatible = evaluateArchMatch('ppc', 'arm64', { platform: 'darwin' });
  assert.equal(ppcIncompatible.status, 'incompatible');
  const ppcNpmFix = buildFixArchAction(npmHarness, ppcIncompatible, { platform: 'darwin' });
  assert.equal(ppcNpmFix?.available, true);
  assert.equal(ppcNpmFix?.cmd, 'npm');
  assert.deepEqual(ppcNpmFix?.args, ['install', '-g', '--cpu=arm64', '@anthropic-ai/claude-code@latest']);
  assert.equal(/rosetta|emulat/i.test(`${ppcNpmFix?.label || ''} ${ppcNpmFix?.note || ''}`), false);

  const x86MacIncompatible = evaluateArchMatch('x86', 'arm64', { platform: 'darwin' });
  assert.equal(x86MacIncompatible.status, 'incompatible');
  const x86NpmFix = buildFixArchAction(npmHarness, x86MacIncompatible, { platform: 'darwin' });
  assert.equal(x86NpmFix?.available, true);
  assert.equal(x86NpmFix?.cmd, 'npm');
  assert.deepEqual(x86NpmFix?.args, ['install', '-g', '--cpu=arm64', '@anthropic-ai/claude-code@latest']);
  assert.equal(/rosetta|emulat/i.test(`${x86NpmFix?.label || ''} ${x86NpmFix?.note || ''}`), false);

  const armOnX64Incompatible = evaluateArchMatch('arm64', 'x64', { platform: 'darwin' });
  assert.equal(armOnX64Incompatible.status, 'incompatible');
  const armOnX64NpmFix = buildFixArchAction(npmHarness, armOnX64Incompatible, { platform: 'darwin' });
  assert.equal(armOnX64NpmFix?.available, true);
  assert.equal(armOnX64NpmFix?.cmd, 'npm');
  assert.deepEqual(armOnX64NpmFix?.args, ['install', '-g', '--cpu=x64', '@anthropic-ai/claude-code@latest']);
  assert.equal(/rosetta|emulat/i.test(`${armOnX64NpmFix?.label || ''} ${armOnX64NpmFix?.note || ''}`), false);

  // Local npm install restores --no-save --cpu=<host> reinstall pinned to verified installed version
  const isolatedLocalTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-local-npm-arch-'));
  try {
    const installedLocalPkgDir = path.join(isolatedLocalTmp, 'node_modules', '@anthropic-ai', 'claude-code');
    fs.mkdirSync(installedLocalPkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(isolatedLocalTmp, 'package.json'),
      JSON.stringify({ name: 'test-proj', dependencies: { '@anthropic-ai/claude-code': '^2.1.0' } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(installedLocalPkgDir, 'package.json'),
      JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.1.4' }),
      'utf8'
    );
    const localNpmHarness = {
      ...npmHarness,
      source: 'local npm (@anthropic-ai/claude-code)',
      packageDir: isolatedLocalTmp,
    };
    const localNpmFix = buildFixArchAction(localNpmHarness, armOnX64Incompatible, { platform: process.platform });
    assert.equal(localNpmFix?.available, true);
    assert.equal(localNpmFix?.cmd, 'npm');
    assert.deepEqual(localNpmFix?.args, ['install', '--no-save', '--cpu=x64', '@anthropic-ai/claude-code@2.1.4']);
    assert.equal(localNpmFix?.cwd, isolatedLocalTmp);
    assert.equal(/rosetta|emulat/i.test(`${localNpmFix?.label || ''} ${localNpmFix?.note || ''}`), false);
  } finally {
    fs.rmSync(isolatedLocalTmp, { recursive: true, force: true });
  }

  // Non-npm install sources keep returning null for incompatible architectures
  for (const src of ['homebrew', 'cargo', 'uv tool', 'pip', 'bun global', 'binary on PATH', 'native installer']) {
    const nonNpm = { ...npmHarness, source: src };
    assert.equal(
      buildFixArchAction(nonNpm, ppcIncompatible, { platform: 'darwin' }),
      null,
      `source "${src}" must return null for incompatible ppc`
    );
    assert.equal(
      buildFixArchAction(nonNpm, armOnX64Incompatible, { platform: 'darwin' }),
      null,
      `source "${src}" must return null for incompatible arm64 on x64`
    );
  }

  // Incompatible npm harness missing npmPackage returns null
  assert.equal(
    buildFixArchAction({ ...npmHarness, npmPackage: null }, armOnX64Incompatible, { platform: 'darwin' }),
    null
  );

  // Flag-like or malformed npmPackage names are rejected before constructing npm commands
  for (const badPkg of ['--prefix=/tmp/evil', '-g', '@scope/../evil', 'pkg with space', 'UPPERCASE']) {
    assert.equal(
      buildFixArchAction({ ...npmHarness, npmPackage: badPkg }, armOnX64Incompatible, { platform: 'darwin' }),
      null,
      `malformed npmPackage "${badPkg}" must return null`
    );
  }

  // npmPrefix is propagated as separate --prefix args (and malformed npmPrefix fails closed)
  const prefixedFix = buildFixArchAction(
    { ...npmHarness, npmPrefix: '/Users/dev/.npm-global' },
    armOnX64Incompatible,
    { platform: 'darwin' }
  );
  assert.equal(prefixedFix?.available, true);
  assert.deepEqual(prefixedFix?.args, [
    'install',
    '-g',
    '--prefix',
    '/Users/dev/.npm-global',
    '--cpu=x64',
    '@anthropic-ai/claude-code@latest',
  ]);
  assert.equal(
    buildFixArchAction({ ...npmHarness, npmPrefix: '--evil' }, armOnX64Incompatible, { platform: 'darwin' }),
    null
  );

  // 32-bit x86 host maps to npm's --cpu=ia32 while preserving x86 in display note
  const x64OnX86Incompat = evaluateArchMatch('x64', 'x86', { platform: 'linux' });
  assert.equal(x64OnX86Incompat.status, 'incompatible');
  const x86HostFix = buildFixArchAction(npmHarness, x64OnX86Incompat, { platform: 'linux' });
  assert.equal(x86HostFix?.available, true);
  assert.deepEqual(x86HostFix?.args, ['install', '-g', '--cpu=ia32', '@anthropic-ai/claude-code@latest']);
  assert.match(x86HostFix?.note || '', /incompatible with x86/i);
  assert.equal(/rosetta|emulat/i.test(`${x86HostFix?.label || ''} ${x86HostFix?.note || ''}`), false);

  // Homebrew Cellar-owned executable is excluded from npm architecture repair even if source says npm
  assert.equal(
    buildFixArchAction(
      { ...npmHarness, activePath: '/opt/homebrew/bin/claude' },
      armOnX64Incompatible,
      {
        platform: 'darwin',
        realpathSync: () => '/opt/homebrew/Cellar/claude/1.0.0/libexec/lib/node_modules/@anthropic-ai/claude-code/bin/claude',
      }
    ),
    null
  );

  // Emulated Homebrew Cellar-owned executable returns manual action (does NOT fall through to catalog installer)
  const catalogFallbackFixture = {
    ...npmHarness,
    source: 'binary on PATH',
    installMac: { label: 'npm install -g @anthropic-ai/claude-code', cmd: 'npm', args: ['install', '-g', '@anthropic-ai/claude-code'] },
  };
  const nonBrewEmulFix = buildFixArchAction(catalogFallbackFixture, nativeX64Mismatch, { platform: 'darwin' });
  assert.equal(nonBrewEmulFix?.available, true);
  assert.equal(nonBrewEmulFix?.cmd, 'npm');

  const brewEmulFix = buildFixArchAction(
    { ...catalogFallbackFixture, activePath: '/opt/homebrew/bin/claude' },
    nativeX64Mismatch,
    {
      platform: 'darwin',
      realpathSync: () => '/opt/homebrew/Cellar/claude/1.0.0/libexec/lib/node_modules/@anthropic-ai/claude-code/bin/claude',
    }
  );
  assert.equal(brewEmulFix?.available, false);
  assert.equal(brewEmulFix?.cmd, null);

  // npm alias mismatch and local file:/git:/workspace: specs are rejected before offering registry reinstall
  const aliasTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-alias-test-'));
  try {
    const aliasPkgDir = path.join(aliasTmp, 'lib', 'node_modules', 'my-codex');
    fs.mkdirSync(aliasPkgDir, { recursive: true });
    fs.writeFileSync(path.join(aliasPkgDir, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '1.0.0' }), 'utf8');
    assert.equal(
      buildFixArchAction(
        {
          id: 'codex',
          name: 'Codex CLI',
          source: 'npm (my-codex)',
          npmPackage: 'my-codex',
          npmPrefix: aliasTmp,
          packageDir: aliasPkgDir,
        },
        armOnX64Incompatible,
        { platform: process.platform }
      ),
      null
    );

    const localForkDir = path.join(aliasTmp, 'local-fork-project');
    const localForkPkgDir = path.join(localForkDir, 'node_modules', '@openai', 'codex');
    fs.mkdirSync(localForkPkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(localForkPkgDir, 'package.json'),
      JSON.stringify({ name: '@openai/codex', version: '1.0.0' }),
      'utf8'
    );
    for (const nonRegSpec of ['file:../codex', '../codex', 'owner/fork#branch', 'workspace:*', 'fork.tgz']) {
      fs.writeFileSync(
        path.join(localForkDir, 'package.json'),
        JSON.stringify({ name: 'demo', dependencies: { '@openai/codex': nonRegSpec } }),
        'utf8'
      );
      assert.equal(
        buildFixArchAction(
          {
            id: 'codex',
            name: 'Codex CLI',
            source: 'local npm (@openai/codex)',
            npmPackage: '@openai/codex',
            packageDir: localForkDir,
          },
          armOnX64Incompatible,
          { platform: process.platform }
        ),
        null,
        `non-registry spec "${nonRegSpec}" must withhold registry reinstall`
      );
    }

    // Valid registry semver range in local project package.json IS allowed and preserves installed version (--no-save)
    fs.writeFileSync(
      path.join(localForkDir, 'package.json'),
      JSON.stringify({ name: 'demo', dependencies: { '@openai/codex': '^1.0.0' } }),
      'utf8'
    );
    const validLocalFix = buildFixArchAction(
      {
        id: 'codex',
        name: 'Codex CLI',
        source: 'local npm (@openai/codex)',
        npmPackage: '@openai/codex',
        packageDir: localForkDir,
      },
      armOnX64Incompatible,
      { platform: process.platform }
    );
    assert.equal(validLocalFix?.available, true);
    assert.deepEqual(validLocalFix?.args, ['install', '--no-save', '--cpu=x64', '@openai/codex@1.0.0']);
  } finally {
    fs.rmSync(aliasTmp, { recursive: true, force: true });
  }
  assert.equal(
    buildFixArchAction(
      { ...npmHarness, npmPackage: 'my-claude', npmPackages: ['@anthropic-ai/claude-code'] },
      armOnX64Incompatible,
      { platform: 'darwin' }
    ),
    null
  );

  // Global npm hit with packageDir outside lib/node_modules (npmPrefix null) withholds global reinstall
  assert.equal(
    buildFixArchAction(
      { ...npmHarness, packageDir: '/home/dev/proj/node_modules/@anthropic-ai/claude-code', npmPrefix: null },
      armOnX64Incompatible,
      { platform: 'linux' }
    ),
    null
  );

  // Embedded-space POSIX prefix is preserved in args and quoted in label; trailing-space and ${VAR} prefixes are withheld
  const spacePrefixFix = buildFixArchAction(
    { ...npmHarness, npmPrefix: '/Users/dev/CLI Tools' },
    armOnX64Incompatible,
    { platform: 'darwin' }
  );
  assert.equal(spacePrefixFix?.available, true);
  assert.deepEqual(spacePrefixFix?.args, [
    'install',
    '-g',
    '--prefix',
    '/Users/dev/CLI Tools',
    '--cpu=x64',
    '@anthropic-ai/claude-code@latest',
  ]);
  assert.ok(spacePrefixFix?.label.includes("'/Users/dev/CLI Tools'"));

  assert.equal(
    buildFixArchAction({ ...npmHarness, npmPrefix: '/Users/dev/CLI Tools ' }, armOnX64Incompatible, { platform: 'darwin' }),
    null
  );
  assert.equal(
    buildFixArchAction({ ...npmHarness, npmPrefix: '/Users/${USER}/npm' }, armOnX64Incompatible, { platform: 'darwin' }),
    null
  );

  const winVarPrefixFix = buildFixArchAction(
    { ...npmHarness, npmPrefix: 'C:\\Users\\$env\\npm' },
    armOnX64Incompatible,
    { platform: 'win32' }
  );
  assert.equal(winVarPrefixFix?.available, true);
  assert.ok(winVarPrefixFix?.label.includes("'C:\\Users\\$env\\npm'"));

  // Windows UNC path and literal '%' prefix are withheld (cmd.exe rejects UNC cwd / mangles '%')
  assert.equal(
    buildFixArchAction(
      { ...npmHarness, source: 'local npm (@anthropic-ai/claude-code)', packageDir: '\\\\server\\share\\project' },
      armOnX64Incompatible,
      { platform: 'win32' }
    ),
    null
  );
  assert.equal(
    buildFixArchAction(
      { ...npmHarness, npmPrefix: 'C:\\Tools\\%USERNAME%\\npm' },
      armOnX64Incompatible,
      { platform: 'win32' }
    ),
    null
  );

  // Incompatible script runtimes (js/*, py/*) still return null (reinstalling package won't fix runtime arch)
  const incompatJs = evaluateArchMatch('js/x64', 'arm64', { platform: 'linux', linuxX64EmulationSupported: false });
  assert.equal(incompatJs.status, 'incompatible');
  assert.equal(buildFixArchAction(npmHarness, incompatJs, { platform: 'linux' }), null);

  const incompatPy = evaluateArchMatch('py/x64', 'arm64', { platform: 'linux', linuxX64EmulationSupported: false });
  assert.equal(incompatPy.status, 'incompatible');
  assert.equal(buildFixArchAction(npmHarness, incompatPy, { platform: 'linux' }), null);

  // Windows arm64 x64-only package does not offer nonexistent --cpu=arm64 reinstall on incompatible status
  assert.equal(
    buildFixArchAction(
      { ...npmHarness, arm64NativeStatus: 'x64-only' },
      { arch: 'ppc', hostArch: 'arm64', status: 'incompatible', mismatch: true },
      { platform: 'win32' }
    ),
    null
  );
});

test('#165: Doctor fallback list and runDoctorDiagnostics never label incompatible binaries emulated and expose fix-arch for npm', () => {
  const npmIncompatHarness = {
    id: 'claude',
    name: 'Claude Code',
    installed: true,
    inPath: true,
    source: 'npm (@anthropic-ai/claude-code)',
    npmPackage: '@anthropic-ai/claude-code',
    arch: 'arm64',
    hostArch: 'x64',
    archStatus: 'incompatible',
    archMismatch: true,
    archLabel: 'arm64 (incompatible with x64)',
    archNote: null,
    activePath: '/usr/local/bin/claude',
    fixArchAction: buildFixArchAction(
      {
        id: 'claude',
        name: 'Claude Code',
        source: 'npm (@anthropic-ai/claude-code)',
        npmPackage: '@anthropic-ai/claude-code',
      },
      evaluateArchMatch('arm64', 'x64', { platform: 'darwin' }),
      { platform: 'darwin' }
    ),
  };

  const brewIncompatHarness = {
    id: 'codex',
    name: 'Codex CLI',
    installed: true,
    inPath: true,
    source: 'homebrew',
    npmPackage: null,
    arch: 'ppc',
    hostArch: 'arm64',
    archStatus: 'incompatible',
    archMismatch: true,
    archLabel: 'ppc (incompatible with arm64)',
    archNote: null,
    activePath: '/opt/homebrew/bin/codex',
    fixArchAction: null,
  };

  // 1. Fallback Doctor list (src/tui/doctor.js when doctorDiagnostics is absent)
  const fallbackItems = getDoctorDisplayItems({
    harnesses: [npmIncompatHarness, brewIncompatHarness],
    artifacts: [],
    doctorDiagnostics: null,
    tabFilter: { doctor: 'all' },
    tabSort: { doctor: 'severity' },
  });

  const fbNpm = fallbackItems.find((it) => it.key === 'arch:claude');
  assert.ok(fbNpm);
  assert.equal(fbNpm.severity, 'error');
  assert.equal(fbNpm.subtitle, 'incompatible');
  assert.equal(/emulated|rosetta/i.test(`${fbNpm.subtitle} ${fbNpm.detail}`), false);
  assert.equal(/running/i.test(fbNpm.detail), false);

  const fbBrew = fallbackItems.find((it) => it.key === 'arch:codex');
  assert.ok(fbBrew);
  assert.equal(fbBrew.severity, 'error');
  assert.equal(fbBrew.subtitle, 'incompatible');
  assert.equal(/emulated|rosetta/i.test(`${fbBrew.subtitle} ${fbBrew.detail}`), false);
  assert.equal(/running/i.test(fbBrew.detail), false);

  // 2. Full runDoctorDiagnostics exposes fix-arch action for incompatible npm binary, none for brew
  const diag = runDoctorDiagnostics({
    harnesses: [npmIncompatHarness, brewIncompatHarness],
    detectDesktopApps: false,
    configFiles: [],
    pathEnv: '',
  });
  const diagNpm = diag.items.find((it) => it.key === 'arch:claude');
  assert.ok(diagNpm);
  assert.equal(diagNpm.severity, 'error');
  assert.equal(diagNpm.subtitle, 'incompatible');
  assert.deepEqual(diagNpm.actions, ['fix-arch']);
  assert.equal(/emulated|rosetta/i.test(`${diagNpm.subtitle} ${diagNpm.detail}`), false);

  const diagBrew = diag.items.find((it) => it.key === 'arch:codex');
  assert.ok(diagBrew);
  assert.equal(diagBrew.severity, 'error');
  assert.equal(diagBrew.subtitle, 'incompatible');
  assert.deepEqual(diagBrew.actions, []);
  assert.equal(/emulated|rosetta/i.test(`${diagBrew.subtitle} ${diagBrew.detail}`), false);
});

test('#107: CFBundleIdentifier allowlists reject ambiguous non-matching .app bundles in scanMacDesktopApps and scanRunningProcesses using single-FD reads', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-bundle-allowlist-'));
  try {
    const sysApps = path.join(tmp, 'Applications');
    const fakeHome = path.join(tmp, 'home');
    const userApps = path.join(fakeHome, 'Applications');
    fs.mkdirSync(sysApps, { recursive: true });
    fs.mkdirSync(userApps, { recursive: true });

    // 1. Pandora client Hermes.app (wrong CFBundleIdentifier) + Desktop Goose (wrong) + Cloudflare WARP (wrong)
    createFakeMacApp(sysApps, 'Hermes.app', {
      plistXml: `<plist><dict>
        <key>CFBundleIdentifier</key><string>com.alexcrichton.Hermes</string>
        <key>CFBundleShortVersionString</key><string>1.3.1</string>
        <key>CFBundleExecutable</key><string>Hermes</string>
      </dict></plist>`,
      executableName: 'Hermes',
      binaryBuf: makeThinMachO(CPU_TYPE_X86_64),
    });
    createFakeMacApp(sysApps, 'Goose.app', {
      plistXml: `<plist><dict>
        <key>CFBundleIdentifier</key><string>com.samperson.DesktopGoose</string>
        <key>CFBundleShortVersionString</key><string>0.3.1</string>
        <key>CFBundleExecutable</key><string>Goose</string>
      </dict></plist>`,
      executableName: 'Goose',
      binaryBuf: makeThinMachO(CPU_TYPE_ARM64),
    });
    createFakeMacApp(sysApps, 'Warp.app', {
      plistXml: `<plist><dict>
        <key>CFBundleIdentifier</key><string>com.cloudflare.1dot1dot1dot1.macos</string>
        <key>CFBundleShortVersionString</key><string>2025.1</string>
        <key>CFBundleExecutable</key><string>Warp</string>
      </dict></plist>`,
      executableName: 'Warp',
      binaryBuf: makeThinMachO(CPU_TYPE_ARM64),
    });
    // Missing CFBundleIdentifier on Void.app must fail closed
    createFakeMacApp(sysApps, 'Void.app', {
      plistXml: `<plist><dict>
        <key>CFBundleShortVersionString</key><string>1.0.0</string>
        <key>CFBundleExecutable</key><string>Void</string>
      </dict></plist>`,
      executableName: 'Void',
      binaryBuf: makeThinMachO(CPU_TYPE_ARM64),
    });

    // 2. Legitimate Nous Research Hermes.app in ~/Applications + legitimate Jan.app & Zed.app
    createFakeMacApp(userApps, 'Hermes.app', {
      plistXml: `<plist><dict>
        <key>CFBundleIdentifier</key><string>com.nousresearch.hermes</string>
        <key>CFBundleShortVersionString</key><string>2.4.0</string>
        <key>CFBundleExecutable</key><string>Hermes</string>
      </dict></plist>`,
      executableName: 'Hermes',
      binaryBuf: makeThinMachO(CPU_TYPE_ARM64),
    });
    createFakeMacApp(sysApps, 'Jan.app', {
      plistXml: `<plist><dict>
        <key>CFBundleIdentifier</key><string>jan.ai.app</string>
        <key>CFBundleShortVersionString</key><string>0.6.1</string>
        <key>CFBundleExecutable</key><string>Jan</string>
      </dict></plist>`,
      executableName: 'Jan',
      binaryBuf: makeThinMachO(CPU_TYPE_ARM64),
    });
    createFakeMacApp(sysApps, 'Zed.app', {
      plistXml: `<plist><dict>
        <key>CFBundleIdentifier</key><string>dev.zed.Zed</string>
        <key>CFBundleShortVersionString</key><string>0.180.0</string>
        <key>CFBundleExecutable</key><string>zed</string>
      </dict></plist>`,
      executableName: 'zed',
      binaryBuf: makeThinMachO(CPU_TYPE_ARM64),
    });

    const scanRes = scanMacDesktopApps({
      appDirs: [sysApps, userApps],
      home: fakeHome,
      hostArch: 'arm64',
      ollamaBins: [],
    });
    const byId = new Map(scanRes.apps.map((a) => [a.id, a]));

    // Rejected non-matching apps
    assert.equal(byId.get('goose-desktop').installed, false, 'Desktop Goose must not match Block Goose');
    assert.equal(byId.get('warp-terminal').installed, false, 'Cloudflare WARP must not match Warp Terminal');
    assert.equal(byId.get('void').installed, false, 'Void.app without CFBundleIdentifier must fail closed');

    // Pandora Hermes.app in /Applications was skipped in favor of legitimate Nous Research Hermes.app in ~/Applications
    const hermes = byId.get('hermes-desktop');
    assert.equal(hermes.installed, true);
    assert.equal(hermes.version, '2.4.0');
    assert.equal(hermes.bundleId, 'com.nousresearch.hermes');
    assert.equal(hermes.source, '~/Applications');

    // Legitimate Jan & Zed matched
    assert.equal(byId.get('jan').installed, true);
    assert.equal(byId.get('jan').bundleId, 'jan.ai.app');
    assert.equal(byId.get('zed-editor').installed, true);
    assert.equal(byId.get('zed-editor').bundleId, 'dev.zed.Zed');

    // Helper unit checks for allowlist matching
    assert.equal(matchesMacBundleIdAllowlist('com.nousresearch.hermes.desktop', ['com.nousresearch.hermes.*']), true);
    assert.equal(matchesMacBundleIdAllowlist('com.nousresearch.hermes.', ['com.nousresearch.hermes.*']), false);
    assert.equal(matchesMacBundleIdAllowlist(null, ['com.nousresearch.hermes']), false);
    assert.equal(matchesMacBundleIdAllowlist(null, []), true);

    // 3. Process RAM attribution verifies CFBundleIdentifier via single-FD openSync+fstatSync+readSync+closeSync
    //    (NEVER statSync + readFileSync)
    let openCalls = 0;
    let fstatCalls = 0;
    let readCalls = 0;
    let closeCalls = 0;
    let statCalls = 0;
    let readFileCalls = 0;

    const mapVirtualToReal = (p) => {
      const norm = String(p).replace(/\\/g, '/');
      if (norm.startsWith('/Applications/')) {
        return path.join(sysApps, norm.slice('/Applications/'.length));
      }
      if (norm.startsWith('/Users/dev/Applications/')) {
        return path.join(userApps, norm.slice('/Users/dev/Applications/'.length));
      }
      return p;
    };

    const instrumentedFs = {
      openSync(p, flags) {
        openCalls++;
        return fs.openSync(mapVirtualToReal(p), flags);
      },
      fstatSync(fd) {
        fstatCalls++;
        return fs.fstatSync(fd);
      },
      readSync(fd, buf, off, len, pos) {
        readCalls++;
        return fs.readSync(fd, buf, off, len, pos);
      },
      closeSync(fd) {
        closeCalls++;
        return fs.closeSync(fd);
      },
      statSync() {
        statCalls++;
        throw new Error('TOCTOU violation: statSync must not be used for plist reading');
      },
      readFileSync() {
        readFileCalls++;
        throw new Error('TOCTOU violation: readFileSync must not be used when single-FD fs ops exist');
      },
      existsSync: () => false,
    };

    const psOutput = [
      // Pandora Hermes.app (must be REJECTED!)
      ' 7001 120000 /Applications/Hermes.app/Contents/MacOS/Hermes',
      ' 7002  40000 /Applications/Hermes.app/Contents/Frameworks/Hermes Helper.app/Contents/MacOS/Hermes Helper',
      // Desktop Goose (must be REJECTED!)
      ' 7003  90000 /Applications/Goose.app/Contents/MacOS/Goose',
      // Legitimate Hermes Agent Desktop in ~/Applications (must be ATTRIBUTED!)
      ' 7004 200000 /Users/dev/Applications/Hermes.app/Contents/MacOS/Hermes',
      ' 7005  50000 /Users/dev/Applications/Hermes.app/Contents/Frameworks/Hermes Helper (Renderer).app/Contents/MacOS/Hermes Helper (Renderer)',
      // Legitimate Jan.app (must be ATTRIBUTED!)
      ' 7006 150000 /Applications/Jan.app/Contents/MacOS/Jan',
    ].join('\n');

    const procRes = await scanRunningProcesses({
      platform: 'darwin',
      rawProcesses: parseMacPsOutput(psOutput),
      harnesses: [{ id: 'hermes', commands: ['hermes'] }],
      desktopApps: DESKTOP_CATALOG,
      fs: instrumentedFs,
    });

    assert.equal(statCalls, 0, 'Must never call statSync for Info.plist reading');
    assert.equal(readFileCalls, 0, 'Must never call readFileSync for Info.plist reading');
    assert.ok(openCalls > 0 && fstatCalls === openCalls && readCalls > 0 && closeCalls === openCalls);

    // Pandora Hermes.app (160k KiB) and Desktop Goose (90k KiB) MUST be excluded
    assert.equal(procRes.byDesktop.has('goose-desktop'), false);
    assert.equal(procRes.byHarness.has('hermes'), false);
    // Only Nous Research Hermes.app (250k KiB) and Jan.app (150k KiB) attributed
    assert.deepEqual(procRes.byDesktop.get('hermes-desktop'), {
      running: true,
      pidCount: 2,
      ramBytes: 250000 * 1024,
    });
    assert.deepEqual(procRes.byDesktop.get('jan'), {
      running: true,
      pidCount: 1,
      ramBytes: 150000 * 1024,
    });
    assert.equal(procRes.totalAiRamBytes, (250000 + 150000) * 1024);

    // Direct verifyMacAppBundleIdentity checks (including strict single-read plutil stdin & failing closed on unverified plistMeta)
    const rejected = verifyMacAppBundleIdentity(path.join(sysApps, 'Hermes.app'), ['com.nousresearch.hermes']);
    assert.equal(rejected.allowed, false);
    assert.equal(rejected.bundleId, 'com.alexcrichton.Hermes');

    // Unverified plistMeta (fromBoundedBytes !== true) MUST fail closed
    const unverifiedMeta = verifyMacAppBundleIdentity(path.join(userApps, 'Hermes.app'), ['com.nousresearch.hermes'], {
      plistMeta: { bundleId: 'com.nousresearch.hermes', fromBoundedBytes: false },
    });
    assert.equal(unverifiedMeta.allowed, false);

    // Exotic OpenStep plist under strictSingleRead passes captured bytes to plutil via stdin (`-`), never reopening pathname
    const exoticApp = createFakeMacApp(tmp, 'ExoticHermes.app', {
      plistXml: '{ CFBundleIdentifier = "com.nousresearch.hermes"; }',
      executableName: 'Hermes',
      binaryBuf: makeThinMachO(CPU_TYPE_ARM64),
    });
    const stdinPlutilCalls = [];
    const exoticFs = {
      openSync: (p, f) => fs.openSync(p, f),
      fstatSync: (fd) => fs.fstatSync(fd),
      readSync: (fd, b, o, l, pos) => fs.readSync(fd, b, o, l, pos),
      closeSync: (fd) => fs.closeSync(fd),
      existsSync: (p) => p === '/usr/bin/plutil' || fs.existsSync(p),
    };
    const exoticVerified = verifyMacAppBundleIdentity(exoticApp, ['com.nousresearch.hermes'], {
      fs: exoticFs,
      platform: 'darwin',
      spawnSync: (cmd, args, opts) => {
        stdinPlutilCalls.push({ cmd, args, opts });
        return {
          status: 0,
          stdout: '<plist><dict><key>CFBundleIdentifier</key><string>com.nousresearch.hermes</string></dict></plist>',
        };
      },
    });
    assert.equal(exoticVerified.allowed, true);
    assert.equal(stdinPlutilCalls.length, 1);
    assert.deepEqual(stdinPlutilCalls[0].args, ['-convert', 'xml1', '-o', '-', '--', '-']);
    assert.ok(Buffer.isBuffer(stdinPlutilCalls[0].opts.input), 'plutil must convert captured bounded bytes via stdin');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#107: non-emulatable Mach-O architectures report status incompatible (never emulated) across arch, desktop, and doctor', () => {
  // 1. evaluateArchMatch distinguishes incompatible vs emulated
  for (const [binArch, hostArch, platform] of [
    ['ppc', 'arm64', 'darwin'],
    ['ppc64', 'arm64', 'darwin'],
    ['x86', 'arm64', 'darwin'],
    ['ia32', 'arm64', 'darwin'],
    ['x86', 'x64', 'darwin'],
    ['arm64', 'x64', 'darwin'],
    ['universal(ppc,x86)', 'arm64', 'darwin'],
    ['universal(ppc,ppc64)', 'arm64', 'darwin'],
    ['universal(arm64,ppc)', 'x64', 'darwin'],
    ['universal', 'x86', 'darwin'],
  ]) {
    const res = evaluateArchMatch(binArch, hostArch, { platform });
    assert.equal(res.status, 'incompatible', `${binArch} on ${hostArch} (${platform}) must be incompatible`);
    assert.equal(res.mismatch, true);
    assert.match(res.label, /incompatible/i);
    assert.equal(/emulated/i.test(res.label), false, `${binArch} label must not claim emulation`);
  }

  // Emulatable slices remain 'emulated'
  assert.equal(evaluateArchMatch('x64', 'arm64', { platform: 'darwin' }).status, 'emulated');
  assert.equal(evaluateArchMatch('universal(x64,x86)', 'arm64', { platform: 'darwin' }).status, 'emulated');
  assert.equal(evaluateArchMatch('x86', 'arm64', { platform: 'win32' }).status, 'emulated');
  assert.equal(evaluateArchMatch('x86', 'x64', { platform: 'win32' }).status, 'emulated');
  // 32-bit ARM on Linux arm64 may run via AArch32 EL0 compat (not hard-incompatible), while darwin arm64 rejects arm
  assert.equal(evaluateArchMatch('arm', 'arm64', { platform: 'linux' }).status, 'emulated');
  assert.equal(evaluateArchMatch('arm', 'arm64', { platform: 'darwin' }).status, 'incompatible');

  // 2. scanMacDesktopApps propagates status: 'incompatible' for ppc & x86 Mach-O apps on Apple Silicon arm64
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-incompat-app-'));
  try {
    const appsDir = path.join(tmp, 'Applications');
    fs.mkdirSync(appsDir, { recursive: true });
    createFakeMacApp(appsDir, 'Claude.app', {
      plistXml: '<plist><dict><key>CFBundleShortVersionString</key><string>0.1.0</string><key>CFBundleExecutable</key><string>Claude</string></dict></plist>',
      executableName: 'Claude',
      binaryBuf: makeThinMachO(CPU_TYPE_PPC, { is64: false, littleEndian: false }),
    });
    createFakeMacApp(appsDir, 'Cursor.app', {
      plistXml: '<plist><dict><key>CFBundleShortVersionString</key><string>0.2.0</string><key>CFBundleExecutable</key><string>Cursor</string></dict></plist>',
      executableName: 'Cursor',
      binaryBuf: makeFatMachO([CPU_TYPE_PPC, CPU_TYPE_X86]),
    });

    const scanRes = scanMacDesktopApps({
      appDirs: [appsDir],
      home: path.join(tmp, 'home'),
      hostArch: 'arm64',
      ollamaBins: [],
    });
    const claudeApp = scanRes.apps.find((a) => a.id === 'claude-desktop');
    const cursorApp = scanRes.apps.find((a) => a.id === 'cursor-ide');
    assert.equal(claudeApp.arch, 'ppc');
    assert.equal(claudeApp.archStatus, 'incompatible');
    assert.equal(claudeApp.archMismatch, true);
    assert.equal(/emulated/i.test(claudeApp.archLabel), false);

    assert.equal(cursorApp.arch, 'universal(ppc,x86)');
    assert.equal(cursorApp.archStatus, 'incompatible');
    assert.equal(cursorApp.archMismatch, true);
    assert.equal(/emulated/i.test(cursorApp.archLabel), false);

    // 3. runDoctorDiagnostics reports incompatible CLI & desktop apps as severity 'error' / subtitle 'incompatible' with no fix-arch action
    const diag = runDoctorDiagnostics({
      harnesses: [
        {
          id: 'legacy-cli',
          name: 'Legacy CLI',
          installed: true,
          inPath: true,
          arch: 'ppc',
          hostArch: 'arm64',
          archStatus: 'incompatible',
          archMismatch: true,
          archLabel: 'ppc (incompatible with arm64)',
          archNote: 'Installed binary is ppc, which is incompatible with this arm64 host',
          fixArchAction: null,
          activePath: '/usr/local/bin/legacy-cli',
        },
      ],
      desktopInfo: scanRes,
      detectDesktopApps: true,
      configFiles: [],
      pathEnv: '',
      homeDir: path.join(tmp, 'home'),
    });

    const cliItem = diag.items.find((it) => it.key === 'arch:legacy-cli');
    assert.ok(cliItem);
    assert.equal(cliItem.severity, 'error');
    assert.equal(cliItem.subtitle, 'incompatible');
    assert.deepEqual(cliItem.actions, []);
    assert.equal(/emulated/i.test(cliItem.detail), false);

    const appItem = diag.items.find((it) => it.key === 'arch-app:claude-desktop');
    assert.ok(appItem);
    assert.equal(appItem.severity, 'error');
    assert.equal(appItem.subtitle, 'incompatible');
    assert.equal(/emulated/i.test(appItem.detail), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// #121: Linux ARM64 x64 binfmt_misc emulation probe & PATH runtime arch inspection
// ═════════════════════════════════════════════════════════════════════════════

function makeElfHeader(machineCode, { is64 = true, littleEndian = true } = {}) {
  const buf = Buffer.alloc(64, 0);
  buf[0] = 0x7f;
  buf[1] = 0x45;
  buf[2] = 0x4c;
  buf[3] = 0x46;
  buf[4] = is64 ? 2 : 1;
  buf[5] = littleEndian ? 1 : 2;
  if (littleEndian) buf.writeUInt16LE(machineCode, 18);
  else buf.writeUInt16BE(machineCode, 18);
  return buf;
}

function makePeHeader(machineCode) {
  const peOffset = 0x80;
  const buf = Buffer.alloc(peOffset + 8, 0);
  buf[0] = 0x4d;
  buf[1] = 0x5a;
  buf.writeUInt32LE(peOffset, 0x3c);
  buf[peOffset] = 0x50;
  buf[peOffset + 1] = 0x45;
  buf.writeUInt16LE(machineCode, peOffset + 4);
  return buf;
}

test('#121: hasLinuxX64Emulation probes binfmt_misc with TOCTOU-safe single-FD reads and gates Linux arm64 x64 status', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-linux-binfmt-'));
  try {
    const x64Binfmt = (interp, enabled = true) =>
      [
        enabled ? 'enabled' : 'disabled',
        `interpreter ${interp}`,
        'flags: OCF',
        'offset 0',
        'magic 7f454c4602010100000000000000000002003e00',
        'mask fffffffffffefe00fffffffffffffffffeffffff',
      ].join('\n') + '\n';

    // 1. Enabled qemu-x86_64, box64, FEXInterpreter, Rosetta-on-Linux -> emulated
    for (const [name, interp] of [
      ['qemu-x86_64', '/usr/bin/qemu-x86_64-static'],
      ['box64', '/usr/local/bin/box64'],
      ['FEX-x86_64', '/usr/bin/FEXInterpreter'],
      ['rosetta', '/run/rosetta/rosetta'],
    ]) {
      const dir = path.join(tmp, `ok-${name}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'status'), 'enabled\n', 'utf8');
      fs.writeFileSync(path.join(dir, name), x64Binfmt(interp, true), 'utf8');

      assert.equal(hasLinuxX64Emulation({ platform: 'linux', binfmtDir: dir }), true, `${name} should be detected`);
      const ev = evaluateArchMatch('x64', 'arm64', { platform: 'linux', binfmtDir: dir });
      assert.equal(ev.status, 'emulated');
      assert.equal(ev.mismatch, true);
      assert.equal(ev.label, 'x64 (emulated on arm64)');
    }

    // 2. Global binfmt_misc status disabled -> incompatible
    const globalDisabledDir = path.join(tmp, 'global-disabled');
    fs.mkdirSync(globalDisabledDir, { recursive: true });
    fs.writeFileSync(path.join(globalDisabledDir, 'status'), 'disabled\n', 'utf8');
    fs.writeFileSync(path.join(globalDisabledDir, 'qemu-x86_64'), x64Binfmt('/usr/bin/qemu-x86_64-static', true), 'utf8');
    assert.equal(hasLinuxX64Emulation({ platform: 'linux', binfmtDir: globalDisabledDir }), false);
    const disabledEval = evaluateArchMatch('x64', 'arm64', { platform: 'linux', binfmtDir: globalDisabledDir });
    assert.equal(disabledEval.status, 'incompatible');
    assert.equal(disabledEval.mismatch, true);
    assert.equal(disabledEval.label, 'x64 (incompatible with arm64)');

    // 3. Entry itself disabled, or only non-x64 handlers (i386/aarch64/wine .exe) -> incompatible
    const nonX64Dir = path.join(tmp, 'non-x64');
    fs.mkdirSync(nonX64Dir, { recursive: true });
    fs.writeFileSync(path.join(nonX64Dir, 'status'), 'enabled\n', 'utf8');
    fs.writeFileSync(path.join(nonX64Dir, 'qemu-x86_64-off'), x64Binfmt('/usr/bin/qemu-x86_64', false), 'utf8');
    fs.writeFileSync(
      path.join(nonX64Dir, 'qemu-i386'),
      'enabled\ninterpreter /usr/bin/qemu-i386\noffset 0\nmagic 7f454c4601010100000000000000000002000300\nmask fffffffffffefe00fffffffffffffffffeffffff\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(nonX64Dir, 'wine-exe'),
      'enabled\ninterpreter /usr/bin/wine\nextension .exe\n',
      'utf8'
    );
    assert.equal(hasLinuxX64Emulation({ platform: 'linux', binfmtDir: nonX64Dir }), false);
    assert.equal(evaluateArchMatch('x64', 'arm64', { platform: 'linux', binfmtDir: nonX64Dir }).status, 'incompatible');
    assert.equal(evaluateArchMatch('js/x64', 'arm64', { platform: 'linux', binfmtDir: nonX64Dir }).status, 'incompatible');

    // 4. Missing binfmt_misc directory & explicit overrides
    assert.equal(hasLinuxX64Emulation({ platform: 'linux', binfmtDir: path.join(tmp, 'missing-binfmt') }), false);
    assert.equal(
      evaluateArchMatch('x64', 'arm64', { platform: 'linux', linuxX64EmulationSupported: true }).status,
      'emulated'
    );
    assert.equal(
      evaluateArchMatch('x64', 'arm64', { platform: 'linux', linuxX64EmulationSupported: false }).status,
      'incompatible'
    );

    // 5. #165: buildFixArchAction restores npm --cpu reinstall on Linux arm64 when x64 is incompatible (no emulation text),
    //    keeps null for non-npm sources, and still offers fix when emulated
    const linuxHarness = {
      id: 'codex',
      name: 'Codex CLI',
      vendor: 'OpenAI',
      source: 'npm (@openai/codex)',
      npmPackage: '@openai/codex',
    };
    const linuxIncompat = evaluateArchMatch('x64', 'arm64', {
      platform: 'linux',
      linuxX64EmulationSupported: false,
    });
    const linuxIncompatFix = buildFixArchAction(linuxHarness, linuxIncompat, { platform: 'linux' });
    assert.equal(linuxIncompatFix?.available, true);
    assert.equal(linuxIncompatFix?.cmd, 'npm');
    assert.deepEqual(linuxIncompatFix?.args, ['install', '-g', '--cpu=arm64', '@openai/codex@latest']);
    assert.equal(/rosetta|emulat/i.test(`${linuxIncompatFix?.label || ''} ${linuxIncompatFix?.note || ''}`), false);

    assert.equal(
      buildFixArchAction({ ...linuxHarness, source: 'binary on PATH' }, linuxIncompat, { platform: 'linux' }),
      null
    );
    assert.equal(
      buildFixArchAction({ ...linuxHarness, source: 'homebrew' }, linuxIncompat, { platform: 'linux' }),
      null
    );

    const linuxEmul = evaluateArchMatch('x64', 'arm64', {
      platform: 'linux',
      linuxX64EmulationSupported: true,
    });
    const linuxFix = buildFixArchAction(linuxHarness, linuxEmul, { platform: 'linux' });
    assert.equal(linuxFix?.available, true);
    assert.equal(linuxFix?.cmd, 'npm');

    // 6. TOCTOU-safe single-FD verification (including procfs stat.size === 0!)
    const procDir = path.join(tmp, 'proc-binfmt');
    fs.mkdirSync(procDir, { recursive: true });
    fs.writeFileSync(path.join(procDir, 'status'), 'enabled\n', 'utf8');
    fs.writeFileSync(path.join(procDir, 'qemu-x86_64'), x64Binfmt('/usr/bin/qemu-x86_64-static', true), 'utf8');

    let openCalls = 0;
    let fstatCalls = 0;
    let closeCalls = 0;
    let statCalls = 0;
    let readFileCalls = 0;
    const procFs = {
      readdirSync: (d) => fs.readdirSync(d),
      openSync: (p, flags) => {
        openCalls++;
        return fs.openSync(p, flags);
      },
      fstatSync: (_fd) => {
        fstatCalls++;
        // Simulate Linux procfs reporting size === 0 for pseudo-files
        return { isFile: () => true, size: 0 };
      },
      readSync: (fd, buf, off, len, pos) => fs.readSync(fd, buf, off, len, pos),
      closeSync: (fd) => {
        closeCalls++;
        return fs.closeSync(fd);
      },
      statSync: () => {
        statCalls++;
        throw new Error('TOCTOU violation: statSync must not be used');
      },
      readFileSync: () => {
        readFileCalls++;
        throw new Error('TOCTOU violation: readFileSync must not be used');
      },
    };
    assert.equal(hasLinuxX64Emulation({ platform: 'linux', binfmtDir: procDir, fs: procFs }), true);
    assert.equal(statCalls, 0);
    assert.equal(readFileCalls, 0);
    assert.ok(openCalls > 0 && fstatCalls === openCalls && closeCalls === openCalls);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#121: readShebangRuntime, detectHarnessArch, and buildFixArchAction inspect PATH-resolved and explicit runtime binaries', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-path-runtime-'));
  try {
    const armBinDir = path.join(tmp, 'homebrew-bin');
    const x64BinDir = path.join(tmp, 'intel-bin');
    const shimBinDir = path.join(tmp, 'shim-bin');
    const linuxBinDir = path.join(tmp, 'linux-bin');
    const winBinDir = path.join(tmp, 'win-bin');
    const scriptsDir = path.join(tmp, 'scripts');
    for (const d of [armBinDir, x64BinDir, shimBinDir, linuxBinDir, winBinDir, scriptsDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    // macOS Mach-O runtime binaries
    const armNode = path.join(armBinDir, 'node');
    const x64Node = path.join(x64BinDir, 'node');
    const x64Bun = path.join(x64BinDir, 'bun');
    const armDeno = path.join(armBinDir, 'deno');
    const univPy = path.join(armBinDir, 'python3');
    const x64Py = path.join(x64BinDir, 'python3');
    const shimNode = path.join(shimBinDir, 'node');

    fs.writeFileSync(armNode, makeThinMachO(CPU_TYPE_ARM64), { mode: 0o755 });
    fs.writeFileSync(x64Node, makeThinMachO(CPU_TYPE_X86_64), { mode: 0o755 });
    fs.writeFileSync(x64Bun, makeThinMachO(CPU_TYPE_X86_64), { mode: 0o755 });
    fs.writeFileSync(armDeno, makeThinMachO(CPU_TYPE_ARM64), { mode: 0o755 });
    fs.writeFileSync(univPy, makeFatMachO([CPU_TYPE_ARM64, CPU_TYPE_X86_64]), { mode: 0o755 });
    fs.writeFileSync(x64Py, makeThinMachO(CPU_TYPE_X86_64), { mode: 0o755 });
    fs.writeFileSync(shimNode, '#!/bin/sh\nexec /somewhere/real-node "$@"\n', { mode: 0o755 });

    // Linux ELF & Windows PE runtime binaries
    fs.writeFileSync(path.join(linuxBinDir, 'node'), makeElfHeader(0x00b7), { mode: 0o755 });
    fs.writeFileSync(path.join(linuxBinDir, 'python3'), makeElfHeader(0x003e), { mode: 0o755 });
    fs.writeFileSync(path.join(winBinDir, 'node.exe'), makePeHeader(0xaa64));

    // CLI scripts
    const envNodeCli = path.join(scriptsDir, 'env-node-cli');
    const envBunCli = path.join(scriptsDir, 'env-bun-cli');
    const envDenoSCli = path.join(scriptsDir, 'env-deno-s-cli');
    const envPyCli = path.join(scriptsDir, 'env-py-cli');
    const explicitArmNodeCli = path.join(scriptsDir, 'explicit-arm-node');
    const explicitX64PyCli = path.join(scriptsDir, 'explicit-x64-py');

    fs.writeFileSync(envNodeCli, '#!/usr/bin/env node\nconsole.log("hi");\n', { mode: 0o755 });
    fs.writeFileSync(envBunCli, '#!/usr/bin/env bun\nconsole.log("hi");\n', { mode: 0o755 });
    fs.writeFileSync(envDenoSCli, '#!/usr/bin/env -S NODE_ENV=prod deno run -A\nconsole.log("hi");\n', { mode: 0o755 });
    fs.writeFileSync(envPyCli, '#!/usr/bin/env python3\nprint("hi")\n', { mode: 0o755 });
    fs.writeFileSync(explicitArmNodeCli, `#!${armNode}\nconsole.log("hi");\n`, { mode: 0o755 });
    fs.writeFileSync(explicitX64PyCli, `#!${x64Py}\nprint("hi")\n`, { mode: 0o755 });

    // 1. Key scenario: hm runs under x64 Node on Apple Silicon, while PATH resolves to native arm64 Node!
    //    Must detect native `js/arm64`, NOT falsely flag as `js/x64` emulated.
    const nativeDetected = detectHarnessArch(
      { path: envNodeCli },
      { source: 'npm (@anthropic-ai/claude-code)' },
      { platform: 'darwin', pathDirs: [armBinDir, x64BinDir], fallbackArch: 'x64' }
    );
    assert.equal(nativeDetected, 'js/arm64');
    const nativeEval = evaluateArchMatch(nativeDetected, 'arm64', { platform: 'darwin' });
    assert.equal(nativeEval.status, 'native');
    assert.equal(nativeEval.mismatch, false);
    assert.equal(
      buildFixArchAction(
        { id: 'claude', source: 'npm (@anthropic-ai/claude-code)', activePath: envNodeCli },
        nativeEval,
        { platform: 'darwin', pathDirs: [armBinDir, x64BinDir] }
      ),
      null
    );

    // 2. PATH string (`pathEnv`) with x64 Node first on Apple Silicon -> detects emulated `js/x64`
    //    even when hm itself runs under native arm64 Node!
    const pathEnvX64First = `${x64BinDir}${process.platform === 'win32' ? ';' : ':'}${armBinDir}`;
    const emulNodeDetected = detectHarnessArch(
      { path: envNodeCli },
      { source: 'npm (@anthropic-ai/claude-code)' },
      { platform: 'darwin', pathEnv: pathEnvX64First, fallbackArch: 'arm64' }
    );
    assert.equal(emulNodeDetected, 'js/x64');
    const emulNodeEval = evaluateArchMatch(emulNodeDetected, 'arm64', { platform: 'darwin' });
    assert.equal(emulNodeEval.status, 'emulated');
    const emulNodeFix = buildFixArchAction(
      { id: 'claude', source: 'npm (@anthropic-ai/claude-code)', activePath: envNodeCli },
      emulNodeEval,
      { platform: 'darwin', pathEnv: pathEnvX64First }
    );
    assert.equal(emulNodeFix.available, false);
    assert.match(emulNodeFix.label, /Switch to native arm64 Node\.js runtime/i);
    assert.ok(emulNodeFix.note.includes(x64Node), 'Fix note should reference the inspected runtime path');
    assert.equal(/inferred/i.test(emulNodeFix.note), false, 'Inspected runtime must not claim inferred from hm');

    // 3. Bun (x64 on PATH) & Deno (`env -S ... deno`, arm64 on PATH)
    assert.equal(
      readShebangRuntime(envBunCli, { platform: 'darwin', pathDirs: [x64BinDir], fallbackArch: 'arm64' }),
      'js/x64'
    );
    const bunEval = evaluateArchMatch('js/x64', 'arm64', { platform: 'darwin' });
    const bunFix = buildFixArchAction(
      { id: 'bun-tool', source: 'binary on PATH', activePath: envBunCli },
      bunEval,
      { platform: 'darwin', pathDirs: [x64BinDir] }
    );
    assert.match(bunFix.label, /Switch to native arm64 Bun runtime/i);
    assert.ok(bunFix.note.includes(x64Bun));

    assert.equal(
      readShebangRuntime(envDenoSCli, { platform: 'darwin', pathDirs: [armBinDir], fallbackArch: 'x64' }),
      'js/arm64'
    );

    // 4. Universal Mach-O python3 on PATH evaluates as native on arm64 & x64
    const univPyArch = readShebangRuntime(envPyCli, {
      platform: 'darwin',
      pathDirs: [armBinDir],
      fallbackArch: 'x64',
    });
    assert.equal(univPyArch, 'py/universal');
    assert.equal(evaluateArchMatch(univPyArch, 'arm64', { platform: 'darwin' }).status, 'native');
    assert.equal(evaluateArchMatch(univPyArch, 'x64', { platform: 'darwin' }).status, 'native');

    // 5. Explicit shebang paths inspect that exact binary regardless of PATH order
    assert.equal(
      readShebangRuntime(explicitArmNodeCli, { platform: 'darwin', pathDirs: [x64BinDir], fallbackArch: 'x64' }),
      'js/arm64'
    );
    const explicitPyInfo = inspectShebangRuntime(explicitX64PyCli, {
      platform: 'darwin',
      pathDirs: [armBinDir],
      fallbackArch: 'arm64',
    });
    assert.equal(explicitPyInfo.arch, 'py/x64');
    assert.equal(explicitPyInfo.inspected, true);
    assert.equal(explicitPyInfo.runtimePath, x64Py);
    const pyFix = buildFixArchAction(
      { id: 'aider', source: 'uv tool', activePath: explicitX64PyCli },
      evaluateArchMatch(explicitPyInfo.arch, 'arm64', { platform: 'darwin' }),
      { platform: 'darwin', pathDirs: [armBinDir] }
    );
    assert.match(pyFix.label, /Switch to native arm64 Python runtime/i);
    assert.ok(pyFix.note.includes(x64Py));

    // 6. Active shell shim first on PATH stops search (never skips to shadowed binary) and falls back cleanly
    const shimInfo = inspectShebangRuntime(envNodeCli, {
      platform: 'darwin',
      pathDirs: [shimBinDir, armBinDir],
      fallbackArch: 'x64',
    });
    assert.equal(shimInfo.inspected, false);
    assert.equal(shimInfo.runtimePath, shimNode);
    assert.equal(shimInfo.arch, 'js/x64');

    // 7. Missing runtime on PATH (and relative '.' entries ignored) falls back gracefully
    const missingInfo = inspectShebangRuntime(envNodeCli, {
      platform: 'darwin',
      pathDirs: ['.', './relative'],
      fallbackArch: 'x64',
    });
    assert.equal(missingInfo.inspected, false);
    assert.equal(missingInfo.arch, 'js/x64');

    // 8. Linux ELF & Windows PE PATH runtime inspection
    assert.equal(
      detectHarnessArch(
        { path: envNodeCli },
        { source: 'npm global' },
        { platform: 'linux', pathDirs: [linuxBinDir], fallbackArch: 'x64' }
      ),
      'js/arm64'
    );
    assert.equal(
      detectHarnessArch(
        { path: envPyCli },
        { source: 'uv tool' },
        { platform: 'linux', pathDirs: [linuxBinDir], fallbackArch: 'arm64' }
      ),
      'py/x64'
    );
    const winCmdShim = path.join(scriptsDir, 'tool.cmd');
    fs.writeFileSync(winCmdShim, '@echo off\r\nnode cli.js\r\n', 'utf8');
    assert.equal(
      detectHarnessArch(
        { path: winCmdShim },
        { source: 'npm global' },
        { platform: 'win32', pathDirs: [winBinDir], fallbackArch: 'x64' }
      ),
      'js/arm64'
    );

    // 9. Dual-installed darwin arm64 + x64 optional deps resolve via PATH-selected Node arch (not hm's x64 fallback)
    const dualPkg = path.join(tmp, 'nm-dual-path', 'node_modules', '@openai', 'codex');
    fs.mkdirSync(dualPkg, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'nm-dual-path', 'node_modules', '@openai', 'codex-darwin-arm64'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'nm-dual-path', 'node_modules', '@openai', 'codex-darwin-x64'), { recursive: true });
    assert.equal(
      detectHarnessArch(
        { path: envNodeCli },
        { source: 'npm (@openai/codex)', packageDir: dualPkg, npmPackage: '@openai/codex' },
        { platform: 'darwin', pathDirs: [armBinDir], fallbackArch: 'x64' }
      ),
      'arm64'
    );
    assert.equal(
      detectHarnessArch(
        { path: envNodeCli },
        { source: 'npm (@openai/codex)', packageDir: dualPkg, npmPackage: '@openai/codex' },
        { platform: 'darwin', pathDirs: [x64BinDir], fallbackArch: 'arm64' }
      ),
      'x64'
    );

    // 10. Quoted runtime after `--` in env shebang parses cleanly
    const envDashDashCli = path.join(scriptsDir, 'env-dashdash-cli');
    fs.writeFileSync(envDashDashCli, '#!/usr/bin/env -S -- "node"\nconsole.log(1);\n', { mode: 0o755 });
    assert.equal(
      readShebangRuntime(envDashDashCli, { platform: 'darwin', pathDirs: [armBinDir], fallbackArch: 'x64' }),
      'js/arm64'
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// #144: FIFO-safe O_NONBLOCK runtime open, Windows shim-local Node, & Linux binfmt cache
// ═════════════════════════════════════════════════════════════════════════════

test('#144: inspectShebangRuntime opens runtime candidates with O_RDONLY | O_NONBLOCK and skips POSIX FIFOs without blocking', () => {
  const O_RDONLY = 0;
  const O_NONBLOCK = 0x800;
  const openCalls = [];
  const fifoDir = '/fifo-bin';
  const realDir = '/real-bin';
  const scriptPath = '/scripts/tool';
  const fifoNode = path.join(fifoDir, 'node');
  const realNode = path.join(realDir, 'node');
  const scriptBuf = Buffer.from('#!/usr/bin/env node\nconsole.log(1);\n', 'utf8');
  const arm64Elf = makeElfHeader(0x00b7);

  const mockFs = {
    constants: { O_RDONLY, O_NONBLOCK },
    openSync(p, flags) {
      openCalls.push({ p, flags });
      assert.equal(typeof flags, 'number', `openSync(${p}) must pass numeric flags`);
      assert.equal(flags & O_NONBLOCK, O_NONBLOCK, `openSync(${p}) must include O_NONBLOCK`);
      if (p === scriptPath) return 101;
      if (p === fifoNode) return 102;
      if (p === realNode) return 103;
      const err = new Error(`ENOENT: ${p}`);
      err.code = 'ENOENT';
      throw err;
    },
    fstatSync(fd) {
      if (fd === 101) return { isFile: () => true, mode: 0o100755 };
      if (fd === 102) return { isFile: () => false, isFIFO: () => true, mode: 0o010755 };
      if (fd === 103) return { isFile: () => true, mode: 0o100755 };
      throw new Error(`EBADF: ${fd}`);
    },
    readSync(fd, buf, off, len, pos) {
      const src = fd === 101 ? scriptBuf : fd === 103 ? arm64Elf : Buffer.alloc(0);
      const start = pos ?? 0;
      const n = Math.min(len, Math.max(0, src.length - start));
      src.copy(buf, off, start, start + n);
      return n;
    },
    closeSync() {},
  };

  const info = inspectShebangRuntime(scriptPath, {
    platform: 'linux',
    pathDirs: [fifoDir, realDir],
    fallbackArch: 'x64',
    fs: mockFs,
  });

  assert.equal(info.inspected, true);
  assert.equal(info.arch, 'js/arm64');
  assert.equal(info.runtimePath, realNode);
  assert.ok(openCalls.some((c) => c.p === fifoNode && (c.flags & O_NONBLOCK) === O_NONBLOCK));

  // Script path itself being a FIFO returns null cleanly without reading
  const fifoScriptInfo = inspectShebangRuntime(fifoNode, {
    platform: 'linux',
    pathDirs: [realDir],
    fs: mockFs,
  });
  assert.equal(fifoScriptInfo, null);
});

test('#144: Windows npm .cmd/.ps1 wrappers inspect shim-local node.exe first and resolve dual optional deps accurately', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-win-shim-node-'));
  try {
    const pathArmDir = path.join(tmp, 'path-arm64');
    const pathX64Dir = path.join(tmp, 'path-x64');
    const modernDir = path.join(tmp, 'modern-shim');
    const classicDir = path.join(tmp, 'classic-shim');
    const missingLocalDir = path.join(tmp, 'missing-local');
    const corruptLocalDir = path.join(tmp, 'corrupt-local');
    const customCmdDir = path.join(tmp, 'custom-cmd');
    const directLocalDir = path.join(tmp, 'direct-local');
    const ps1Dir = path.join(tmp, 'ps1-shim');

    for (const d of [
      pathArmDir,
      pathX64Dir,
      modernDir,
      classicDir,
      missingLocalDir,
      corruptLocalDir,
      customCmdDir,
      directLocalDir,
      ps1Dir,
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }

    fs.writeFileSync(path.join(pathArmDir, 'node.exe'), makePeHeader(0xaa64));
    fs.writeFileSync(path.join(pathX64Dir, 'node.exe'), makePeHeader(0x8664));

    const dualWinPkg = path.join(tmp, 'nm-win-dual', 'node_modules', '@openai', 'codex');
    fs.mkdirSync(dualWinPkg, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'nm-win-dual', 'node_modules', '@openai', 'codex-win32-arm64'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'nm-win-dual', 'node_modules', '@openai', 'codex-win32-x64'), { recursive: true });

    const modernShimBody = [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%',
      ')',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
    ].join('\r\n');

    // 1. Modern npm .cmd shim with shim-local x64 node.exe overrides arm64 node.exe on PATH
    const modernCmd = path.join(modernDir, 'codex.cmd');
    fs.writeFileSync(modernCmd, modernShimBody, 'utf8');
    fs.writeFileSync(path.join(modernDir, 'node.exe'), makePeHeader(0x8664));

    assert.equal(
      detectHarnessArch(
        { path: modernCmd },
        { source: 'npm global' },
        { platform: 'win32', pathDirs: [pathArmDir], fallbackArch: 'arm64' }
      ),
      'js/x64'
    );
    assert.equal(
      detectHarnessArch(
        { path: modernCmd },
        { source: 'npm (@openai/codex)', packageDir: dualWinPkg, npmPackage: '@openai/codex' },
        { platform: 'win32', pathDirs: [pathArmDir], fallbackArch: 'arm64' }
      ),
      'x64'
    );

    // 2. Classic npm .cmd shim with shim-local arm64 node.exe overrides x64 node.exe on PATH
    const classicCmd = path.join(classicDir, 'codex.cmd');
    const classicShimBody = [
      '@IF EXIST "%~dp0\\node.exe" (',
      '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
      ') ELSE (',
      '  @SETLOCAL',
      '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
      '  node  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
      ')',
    ].join('\r\n');
    fs.writeFileSync(classicCmd, classicShimBody, 'utf8');
    fs.writeFileSync(path.join(classicDir, 'node.exe'), makePeHeader(0xaa64));

    assert.equal(
      detectHarnessArch(
        { path: classicCmd },
        { source: 'npm global' },
        { platform: 'win32', pathDirs: [pathX64Dir], fallbackArch: 'x64' }
      ),
      'js/arm64'
    );
    assert.equal(
      detectHarnessArch(
        { path: classicCmd },
        { source: 'npm (@openai/codex)', packageDir: dualWinPkg, npmPackage: '@openai/codex' },
        { platform: 'win32', pathDirs: [pathX64Dir], fallbackArch: 'x64' }
      ),
      'arm64'
    );

    // 3. Modern npm .cmd shim WITHOUT shim-local node.exe falls back to PATH node.exe
    const missingLocalCmd = path.join(missingLocalDir, 'codex.cmd');
    fs.writeFileSync(missingLocalCmd, modernShimBody, 'utf8');
    assert.equal(
      detectHarnessArch(
        { path: missingLocalCmd },
        { source: 'npm global' },
        { platform: 'win32', pathDirs: [pathArmDir], fallbackArch: 'x64' }
      ),
      'js/arm64'
    );

    // 4. Modern npm .cmd shim with corrupt/non-PE shim-local node.exe stops (does not skip to PATH)
    const corruptLocalCmd = path.join(corruptLocalDir, 'codex.cmd');
    fs.writeFileSync(corruptLocalCmd, modernShimBody, 'utf8');
    fs.writeFileSync(path.join(corruptLocalDir, 'node.exe'), 'not a PE binary', 'utf8');
    assert.equal(
      detectHarnessArch(
        { path: corruptLocalCmd },
        { source: 'npm global' },
        { platform: 'win32', pathDirs: [pathArmDir], fallbackArch: 'x64' }
      ),
      'js/x64'
    );

    // 5. Unrecognized custom .cmd wrapper does NOT prefer sibling decoy node.exe; uses PATH
    const customCmd = path.join(customCmdDir, 'tool.cmd');
    fs.writeFileSync(customCmd, '@echo off\r\nnode cli.js %*\r\n', 'utf8');
    fs.writeFileSync(path.join(customCmdDir, 'node.exe'), makePeHeader(0x8664));
    assert.equal(
      detectHarnessArch(
        { path: customCmd },
        { source: 'npm global' },
        { platform: 'win32', pathDirs: [pathArmDir], fallbackArch: 'x64' }
      ),
      'js/arm64'
    );

    // 6. Direct "%~dp0\node.exe" shim with no PATH fallback does not skip to unrelated PATH node.exe when missing
    const directLocalCmd = path.join(directLocalDir, 'tool.cmd');
    fs.writeFileSync(directLocalCmd, '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\cli.js" %*\r\n', 'utf8');
    assert.equal(
      detectHarnessArch(
        { path: directLocalCmd },
        { source: 'npm global' },
        { platform: 'win32', pathDirs: [pathArmDir], fallbackArch: 'x64' }
      ),
      'js/x64'
    );

    // 7. Standard npm .ps1 shim prefers shim-local node.exe before PATH
    const ps1Shim = path.join(ps1Dir, 'codex.ps1');
    fs.writeFileSync(
      ps1Shim,
      [
        '#!/usr/bin/env pwsh',
        '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
        '$exe=""',
        'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {',
        '  # Fix case when both the Windows and Linux builds of Node',
        '  $exe=".exe"',
        '}',
        '$ret=0',
        'if (Test-Path "$basedir/node$exe") {',
        '  if ($MyInvocation.ExpectingInput) {',
        '    $input | & "$basedir/node$exe" "$basedir/node_modules/@openai/codex/bin/codex.js" $args',
        '  } else {',
        '    & "$basedir/node$exe" "$basedir/node_modules/@openai/codex/bin/codex.js" $args',
        '  }',
        '  $ret=$LASTEXITCODE',
        '} else {',
        '  if ($MyInvocation.ExpectingInput) {',
        '    $input | & "node$exe" "$basedir/node_modules/@openai/codex/bin/codex.js" $args',
        '  } else {',
        '    & "node$exe" "$basedir/node_modules/@openai/codex/bin/codex.js" $args',
        '  }',
        '  $ret=$LASTEXITCODE',
        '}',
        'exit $ret',
      ].join('\r\n'),
      'utf8'
    );
    fs.writeFileSync(path.join(ps1Dir, 'node.exe'), makePeHeader(0x8664));
    assert.equal(
      detectHarnessArch(
        { path: ps1Shim },
        { source: 'npm (@openai/codex)', packageDir: dualWinPkg, npmPackage: '@openai/codex' },
        { platform: 'win32', pathDirs: [pathArmDir], fallbackArch: 'arm64' }
      ),
      'x64'
    );

    // 8. Customized .ps1 that comments out local-node branch MUST NOT match shim-local node.exe
    const commentedPs1Dir = path.join(tmp, 'commented-ps1');
    fs.mkdirSync(commentedPs1Dir, { recursive: true });
    const commentedPs1 = path.join(commentedPs1Dir, 'codex.ps1');
    fs.writeFileSync(
      commentedPs1,
      [
        '#!/usr/bin/env pwsh',
        '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
        '# if (Test-Path "$basedir/node$exe") {',
        '#   & "$basedir/node$exe" "$basedir/cli.js" $args',
        '# }',
        '& "node.exe" "$basedir/cli.js" $args',
      ].join('\r\n'),
      'utf8'
    );
    fs.writeFileSync(path.join(commentedPs1Dir, 'node.exe'), makePeHeader(0x8664));
    assert.equal(
      detectHarnessArch(
        { path: commentedPs1 },
        { source: 'npm global' },
        { platform: 'win32', pathDirs: [pathArmDir], fallbackArch: 'x64' }
      ),
      'js/arm64'
    );

    // 9. Compound / multi-line .cmd & uninitialized-$exe .ps1 wrappers MUST NOT be misclassified as local-only Node shims
    const compoundCmdDir = path.join(tmp, 'compound-cmd');
    fs.mkdirSync(compoundCmdDir, { recursive: true });
    const compoundCmd = path.join(compoundCmdDir, 'tool.cmd');
    fs.writeFileSync(
      compoundCmd,
      '@ECHO off\r\n"%~dp0\\node.exe" --version >nul && node cli.js %*\r\n',
      'utf8'
    );
    fs.writeFileSync(path.join(compoundCmdDir, 'node.exe'), makePeHeader(0x8664));
    assert.equal(
      detectHarnessArch(
        { path: compoundCmd },
        { source: 'npm global' },
        { platform: 'win32', pathDirs: [pathArmDir], fallbackArch: 'x64' }
      ),
      'js/arm64'
    );

    const multiLineCmdDir = path.join(tmp, 'multiline-cmd');
    fs.mkdirSync(multiLineCmdDir, { recursive: true });
    const multiLineCmd = path.join(multiLineCmdDir, 'tool.cmd');
    fs.writeFileSync(
      multiLineCmd,
      '@ECHO off\r\n"%~dp0\\node.exe"\r\nnode cli.js %*\r\n',
      'utf8'
    );
    fs.writeFileSync(path.join(multiLineCmdDir, 'node.exe'), makePeHeader(0x8664));
    assert.equal(
      detectHarnessArch(
        { path: multiLineCmd },
        { source: 'npm global' },
        { platform: 'win32', pathDirs: [pathArmDir], fallbackArch: 'x64' }
      ),
      'js/arm64'
    );

    const uninitExePs1Dir = path.join(tmp, 'uninit-exe-ps1');
    fs.mkdirSync(uninitExePs1Dir, { recursive: true });
    const uninitExePs1 = path.join(uninitExePs1Dir, 'tool.ps1');
    fs.writeFileSync(
      uninitExePs1,
      [
        '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
        'if (Test-Path "$basedir/node$exe") {',
        '  & "$basedir/node$exe" "$basedir/cli.js" $args',
        '} else {',
        '  & "node.exe" "$basedir/cli.js" $args',
        '}',
      ].join('\r\n'),
      'utf8'
    );
    fs.writeFileSync(path.join(uninitExePs1Dir, 'node.exe'), makePeHeader(0x8664));
    assert.equal(
      detectHarnessArch(
        { path: uninitExePs1 },
        { source: 'npm global' },
        { platform: 'win32', pathDirs: [pathArmDir], fallbackArch: 'x64' }
      ),
      'js/arm64'
    );

    const compoundPs1Dir = path.join(tmp, 'compound-ps1');
    fs.mkdirSync(compoundPs1Dir, { recursive: true });
    const compoundPs1 = path.join(compoundPs1Dir, 'tool.ps1');
    fs.writeFileSync(
      compoundPs1,
      [
        '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
        'if (Test-Path "$basedir/node.exe") {',
        '  & "$basedir/node.exe" --version; & "node.exe" "$basedir/cli.js" $args',
        '} else {',
        '  & "node.exe" "$basedir/cli.js" $args',
        '}',
      ].join('\r\n'),
      'utf8'
    );
    fs.writeFileSync(path.join(compoundPs1Dir, 'node.exe'), makePeHeader(0x8664));
    assert.equal(
      detectHarnessArch(
        { path: compoundPs1 },
        { source: 'npm global' },
        { platform: 'win32', pathDirs: [pathArmDir], fallbackArch: 'x64' }
      ),
      'js/arm64'
    );

    // 10. Existing but unreadable (EACCES) shim-local node.exe MUST NOT fall through to PATH node.exe
    const eaccesDir = path.join(tmp, 'eacces-local');
    fs.mkdirSync(eaccesDir, { recursive: true });
    const eaccesCmd = path.join(eaccesDir, 'codex.cmd');
    const eaccesLocalNode = path.join(eaccesDir, 'node.exe');
    fs.writeFileSync(eaccesCmd, modernShimBody, 'utf8');
    const eaccesFs = {
      constants: fs.constants,
      openSync(p, flags) {
        if (path.resolve(p).toLowerCase() === path.resolve(eaccesLocalNode).toLowerCase()) {
          const err = new Error('EACCES: permission denied');
          err.code = 'EACCES';
          throw err;
        }
        return fs.openSync(p, flags);
      },
      fstatSync: (fd) => fs.fstatSync(fd),
      readSync: (fd, buf, off, len, pos) => fs.readSync(fd, buf, off, len, pos),
      closeSync: (fd) => fs.closeSync(fd),
    };
    assert.equal(
      detectHarnessArch(
        { path: eaccesCmd },
        { source: 'npm global' },
        { platform: 'win32', pathDirs: [pathArmDir], fallbackArch: 'x64', fs: eaccesFs }
      ),
      'js/x64'
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#144: createLinuxX64EmulationProbe caches default-host Linux probes within TTL, refreshes on expiry/forceRefresh, and isolates overrides', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-binfmt-cache-'));
  try {
    const defaultDir = path.join(tmp, 'default-binfmt');
    const overrideDir = path.join(tmp, 'override-binfmt');
    fs.mkdirSync(defaultDir, { recursive: true });
    fs.mkdirSync(overrideDir, { recursive: true });

    const x64Entry = [
      'enabled',
      'interpreter /usr/bin/qemu-x86_64-static',
      'flags: OCF',
      'offset 0',
      'magic 7f454c4602010100000000000000000002003e00',
      'mask fffffffffffefe00fffffffffffffffffeffffff',
    ].join('\n');
    fs.writeFileSync(path.join(defaultDir, 'status'), 'enabled\n', 'utf8');
    fs.writeFileSync(path.join(defaultDir, 'qemu-x86_64'), x64Entry, 'utf8');
    fs.writeFileSync(path.join(overrideDir, 'status'), 'disabled\n', 'utf8');

    let defaultOpenCalls = 0;
    let defaultReaddirCalls = 0;
    const countingFs = {
      constants: fs.constants,
      openSync(p, flags) {
        defaultOpenCalls++;
        return fs.openSync(p, flags);
      },
      fstatSync: (fd) => fs.fstatSync(fd),
      readSync: (fd, buf, off, len, pos) => fs.readSync(fd, buf, off, len, pos),
      closeSync: (fd) => fs.closeSync(fd),
      readdirSync(dir) {
        defaultReaddirCalls++;
        return fs.readdirSync(dir);
      },
    };

    let fakeNow = 10_000;
    const probe = createLinuxX64EmulationProbe({
      hostPlatform: 'linux',
      defaultFs: countingFs,
      defaultBinfmtDir: defaultDir,
      now: () => fakeNow,
      ttlMs: 5000,
    });

    // 1. Initial default-host call populates cache
    assert.equal(probe(), true);
    assert.equal(defaultReaddirCalls, 1);
    const opensAfterFirst = defaultOpenCalls;
    assert.ok(opensAfterFirst > 0);

    // 2. Explicit platform === hostPlatform ('linux') and explicit default fs reuse cache with zero new reads
    assert.equal(probe({ platform: 'linux' }), true);
    assert.equal(probe({ platform: 'linux', fs: countingFs }), true);
    assert.equal(defaultReaddirCalls, 1);
    assert.equal(defaultOpenCalls, opensAfterFirst);

    // 3. Within TTL, mutating binfmt_misc does not trigger a reread
    fs.writeFileSync(path.join(defaultDir, 'status'), 'disabled\n', 'utf8');
    fakeNow += 2500;
    assert.equal(probe({ platform: 'linux' }), true);
    assert.equal(defaultReaddirCalls, 1);
    assert.equal(defaultOpenCalls, opensAfterFirst);

    // 4. forceRefresh bypasses TTL immediately and refreshes the cache
    assert.equal(probe({ platform: 'linux', forceRefresh: true }), false);
    assert.equal(defaultOpenCalls, opensAfterFirst + 1);
    const opensAfterForced = defaultOpenCalls;
    // Subsequent call within TTL reuses refreshed false value
    assert.equal(probe({ platform: 'linux' }), false);
    assert.equal(defaultOpenCalls, opensAfterForced);

    // 5. After TTL expires, probe rereads and observes re-enabled binfmt_misc
    fs.writeFileSync(path.join(defaultDir, 'status'), 'enabled\n', 'utf8');
    fakeNow += 5000;
    assert.equal(probe({ platform: 'linux' }), true);
    assert.equal(defaultReaddirCalls, 2);
    const opensAfterExpiry = defaultOpenCalls;
    assert.ok(opensAfterExpiry > opensAfterForced);

    // 5b. Backward clock jump treats negative age as a cache miss and rereads
    fs.writeFileSync(path.join(defaultDir, 'status'), 'disabled\n', 'utf8');
    fakeNow -= 1000;
    assert.equal(probe({ platform: 'linux' }), false);
    assert.ok(defaultOpenCalls > opensAfterExpiry);
    // Restore enabled state for remaining checks
    fs.writeFileSync(path.join(defaultDir, 'status'), 'enabled\n', 'utf8');
    assert.equal(probe({ platform: 'linux', forceRefresh: true }), true);

    // 6. binfmtDir / custom fs / non-Linux platform overrides bypass cache without poisoning default-host state
    assert.equal(probe({ platform: 'linux', binfmtDir: overrideDir }), false);
    assert.equal(probe({ platform: 'darwin' }), false);
    let customCalls = 0;
    assert.equal(
      probe({
        platform: 'linux',
        fs: {
          readdirSync() {
            customCalls++;
            return [];
          },
          openSync() {
            throw new Error('ENOENT');
          },
        },
      }),
      false
    );
    assert.equal(customCalls, 1);
    // Default-host cache still holds true within TTL
    const opensBeforeFinalCheck = defaultOpenCalls;
    assert.equal(probe({ platform: 'linux' }), true);
    assert.equal(defaultOpenCalls, opensBeforeFinalCheck);

    // Exported default helper smoke check
    assert.equal(hasLinuxX64Emulation({ platform: process.platform }), hasLinuxX64Emulation());
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

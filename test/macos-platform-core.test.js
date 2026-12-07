import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  getHostArch,
  readMachOArch,
  readNativeBinaryArch,
  inspectNpmPackageArch,
  detectHarnessArch,
  evaluateArchMatch,
} from '../src/arch.js';
import {
  DESKTOP_CATALOG,
  parseXmlPlist,
  parseBinaryPlist,
  parseInfoPlist,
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
  assert.deepEqual(evaluateArchMatch('x64', 'arm64'), {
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

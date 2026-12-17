import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseInfoPlist, scanMacDesktopApps, scanDesktopApps, DESKTOP_CATALOG } from '../../src/desktop.js';
import { buildAppUpdateTarget } from '../../src/update-targets.js';
import { buildUnifiedInstalledRows } from '../../src/utilities.js';

const CPU_TYPE_ARM64 = 0x0100000c;

function makeThinMachO(cpuType) {
  const buf = Buffer.alloc(32);
  buf.writeUInt32BE(0xcffaedfe, 0);
  buf.writeUInt32LE(cpuType >>> 0, 4);
  return buf;
}

function encodeBplist00AsciiDict(entries) {
  const encodeLen = (typeNibble, count) => {
    if (count < 0x0f) return Buffer.from([(typeNibble << 4) | count]);
    return Buffer.from([(typeNibble << 4) | 0x0f, 0x10, count]);
  };
  const keys = Object.keys(entries);
  const objects = [null]; // index 0 = root dict
  const keyRefs = [];
  const valRefs = [];
  for (const k of keys) {
    keyRefs.push(objects.length);
    const kb = Buffer.from(k, 'latin1');
    objects.push(Buffer.concat([encodeLen(0x5, kb.length), kb]));
  }
  for (const k of keys) {
    valRefs.push(objects.length);
    const vb = Buffer.from(String(entries[k]), 'latin1');
    objects.push(Buffer.concat([encodeLen(0x5, vb.length), vb]));
  }
  objects[0] = Buffer.concat([encodeLen(0xd, keys.length), Buffer.from(keyRefs), Buffer.from(valRefs)]);
  const header = Buffer.from('bplist00', 'ascii');
  const offsets = [];
  let cursor = header.length;
  for (const obj of objects) {
    offsets.push(cursor);
    cursor += obj.length;
  }
  const offsetTableOffset = cursor;
  const offsetTable = Buffer.from(offsets);
  const trailer = Buffer.alloc(32, 0);
  trailer[6] = 1; // offsetIntSize
  trailer[7] = 1; // objectRefSize
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(offsetTableOffset), 24);
  return Buffer.concat([header, ...objects, offsetTable, trailer]);
}

function createFakeMacApp(rootDir, appName, { plistXml, plistBuf, executableName, binaryBuf, electronPkgVer } = {}) {
  const appPath = path.join(rootDir, appName);
  const contentsDir = path.join(appPath, 'Contents');
  fs.mkdirSync(contentsDir, { recursive: true });
  if (plistBuf) {
    fs.writeFileSync(path.join(contentsDir, 'Info.plist'), plistBuf);
  } else if (plistXml !== undefined) {
    fs.writeFileSync(path.join(contentsDir, 'Info.plist'), plistXml, 'utf8');
  }
  if (executableName) {
    const macOsDir = path.join(contentsDir, 'MacOS');
    fs.mkdirSync(macOsDir, { recursive: true });
    fs.writeFileSync(path.join(macOsDir, executableName), binaryBuf || makeThinMachO(CPU_TYPE_ARM64));
  }
  if (electronPkgVer !== undefined) {
    const appDir = path.join(contentsDir, 'Resources', 'app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ version: electronPkgVer }), 'utf8');
  }
  return appPath;
}

test('#936: parseInfoPlist treats placeholder 0.0.0 / 0.0.0.0 versions as unknown (null) while preserving real versions', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-plist-936-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  for (const [idx, raw] of ['0.0.0', '0.0.0.0', 'v0.0.0', 'V0.0.0.0', '0.0', '0', ' 0.0.0\x1b[31m '].entries()) {
    const p = path.join(tmp, `placeholder-${idx}.plist`);
    fs.writeFileSync(
      p,
      `<plist version="1.0"><dict>
        <key>CFBundleShortVersionString</key><string>${raw}</string>
        <key>CFBundleExecutable</key><string>Hermes</string>
      </dict></plist>`,
      'utf8'
    );
    const meta = parseInfoPlist(p);
    assert.ok(meta, `expected parsed metadata for ${raw}`);
    assert.equal(meta.shortVersion, null, `shortVersion must be null for placeholder ${raw}`);
    assert.equal(meta.bundleVersion, null);
    assert.equal(meta.version, null, `version must be null for placeholder ${raw}`);
    assert.equal(meta.placeholderVersion, true, `placeholderVersion must be true for ${raw}`);
  }

  // Both CFBundleShortVersionString and CFBundleVersion are placeholders
  const bothZero = path.join(tmp, 'both-zero.plist');
  fs.writeFileSync(
    bothZero,
    `<plist version="1.0"><dict>
      <key>CFBundleShortVersionString</key><string>0.0.0</string>
      <key>CFBundleVersion</key><string>0.0.0.0</string>
    </dict></plist>`,
    'utf8'
  );
  const bothMeta = parseInfoPlist(bothZero);
  assert.equal(bothMeta.version, null);
  assert.equal(bothMeta.placeholderVersion, true);

  // Placeholder shortVersion falls back to non-placeholder CFBundleVersion
  const fallbackBundle = path.join(tmp, 'fallback-bundle.plist');
  fs.writeFileSync(
    fallbackBundle,
    `<plist version="1.0"><dict>
      <key>CFBundleShortVersionString</key><string>0.0.0</string>
      <key>CFBundleVersion</key><string>2026.09.12</string>
    </dict></plist>`,
    'utf8'
  );
  const fbMeta = parseInfoPlist(fallbackBundle);
  assert.equal(fbMeta.shortVersion, null);
  assert.equal(fbMeta.bundleVersion, '2026.09.12');
  assert.equal(fbMeta.version, '2026.09.12');
  assert.equal(fbMeta.placeholderVersion, false);

  // Binary bplist00 with placeholder 0.0.0
  const binPath = path.join(tmp, 'zero-bin.plist');
  fs.writeFileSync(
    binPath,
    encodeBplist00AsciiDict({ CFBundleShortVersionString: '0.0.0', CFBundleVersion: '0.0.0' })
  );
  const binMeta = parseInfoPlist(binPath);
  assert.equal(binMeta.version, null);
  assert.equal(binMeta.placeholderVersion, true);

  // Real versions near zero are preserved
  for (const [idx, valid] of ['0.0.1', '0.1.0', '1.0.0.0', '0.0.0-dev'].entries()) {
    const p = path.join(tmp, `valid-${idx}.plist`);
    fs.writeFileSync(
      p,
      `<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>${valid}</string></dict></plist>`,
      'utf8'
    );
    const meta = parseInfoPlist(p);
    assert.equal(meta.version, valid);
    assert.equal(meta.placeholderVersion, false);
  }

  // Valid plist with no version keys sets placeholderVersion: false
  const noVer = path.join(tmp, 'no-ver.plist');
  fs.writeFileSync(
    noVer,
    `<plist version="1.0"><dict><key>CFBundleExecutable</key><string>App</string></dict></plist>`,
    'utf8'
  );
  const noVerMeta = parseInfoPlist(noVer);
  assert.equal(noVerMeta.version, null);
  assert.equal(noVerMeta.placeholderVersion, false);
});

test('#936: scanMacDesktopApps and async scanDesktopApps treat placeholder 0.0.0 Info.plist as null and prefer build stamp/Electron fallbacks', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mac-936-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const appDir = path.join(tmp, 'Applications');
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  // 1. Hermes.app with placeholder 0.0.0 Info.plist (and placeholder package.json), no build stamp -> version: null
  createFakeMacApp(appDir, 'Hermes.app', {
    plistXml: `<plist><dict>
      <key>CFBundleIdentifier</key><string>com.nousresearch.hermes.desktop</string>
      <key>CFBundleShortVersionString</key><string>0.0.0</string>
      <key>CFBundleVersion</key><string>0.0.0</string>
      <key>CFBundleExecutable</key><string>Hermes</string>
    </dict></plist>`,
    executableName: 'Hermes',
    electronPkgVer: '0.0.0',
  });

  // 2. Claude.app with 4-part placeholder 0.0.0.0 -> version: null
  createFakeMacApp(appDir, 'Claude.app', {
    plistXml: `<plist><dict>
      <key>CFBundleShortVersionString</key><string>0.0.0.0</string>
      <key>CFBundleExecutable</key><string>Claude</string>
    </dict></plist>`,
    executableName: 'Claude',
  });

  // 3. Cursor.app with placeholder 0.0.0 Info.plist but real Electron package.json -> falls back to 0.48.2
  createFakeMacApp(appDir, 'Cursor.app', {
    plistXml: `<plist><dict>
      <key>CFBundleShortVersionString</key><string>0.0.0</string>
      <key>CFBundleExecutable</key><string>Cursor</string>
    </dict></plist>`,
    executableName: 'Cursor',
    electronPkgVer: '0.48.2',
  });

  // 4. OpenCode.app with corrupt Info.plist -> retains 'installed' fallback
  createFakeMacApp(appDir, 'OpenCode.app', {
    plistXml: '<<<CORRUPT>>>',
    executableName: 'OpenCode',
  });

  const syncRes = scanMacDesktopApps({
    appDirs: [appDir],
    home: fakeHome,
    hostArch: 'arm64',
    ollamaBins: [],
  });
  const byId = new Map(syncRes.apps.map((a) => [a.id, a]));

  const hermes = byId.get('hermes-desktop');
  assert.equal(hermes.installed, true);
  assert.equal(hermes.version, null);

  const claude = byId.get('claude-desktop');
  assert.equal(claude.installed, true);
  assert.equal(claude.version, null);

  const cursor = byId.get('cursor-ide');
  assert.equal(cursor.installed, true);
  assert.equal(cursor.version, '0.48.2');

  const opencode = byId.get('opencode-desktop');
  assert.equal(opencode.installed, true);
  assert.equal(opencode.version, 'installed');

  // Async scanDesktopApps on darwin produces the exact same version semantics
  const asyncRes = await scanDesktopApps({
    platform: 'darwin',
    appDirs: [appDir],
    home: fakeHome,
    hostArch: 'arm64',
    ollamaBins: [],
  });
  const asyncById = new Map(asyncRes.apps.map((a) => [a.id, a]));
  assert.equal(asyncById.get('hermes-desktop').version, null);
  assert.equal(asyncById.get('claude-desktop').version, null);
  assert.equal(asyncById.get('cursor-ide').version, '0.48.2');

  // Downstream consumers do not trigger bogus version comparisons when version is null
  const updateTarget = buildAppUpdateTarget(hermes, null, { platform: 'darwin' });
  assert.equal(updateTarget.installedVersion, null);
  const rows = buildUnifiedInstalledRows({
    harnesses: [],
    desktopInfo: { installed: [{ ...hermes, latestVersion: '1.0.0' }] },
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].version, null);
  assert.equal(rows[0].outdated, false);

  // When ~/.hermes/desktop-build-stamp.json exists with placeholder version + builtAt, extract build date consistently
  const stampPath = path.join(fakeHome, '.hermes', 'desktop-build-stamp.json');
  fs.mkdirSync(path.dirname(stampPath), { recursive: true });
  fs.writeFileSync(
    stampPath,
    JSON.stringify({ version: '0.0.0', builtAt: '2026-09-12T15:30:00.000Z' }),
    'utf8'
  );
  const stampedRes = scanMacDesktopApps({
    appDirs: [appDir],
    home: fakeHome,
    hostArch: 'arm64',
    ollamaBins: [],
  });
  assert.equal(stampedRes.apps.find((a) => a.id === 'hermes-desktop').version, 'built 2026-09-12');

  // When stamp only has commit metadata, extract commit consistently
  fs.writeFileSync(stampPath, JSON.stringify({ version: '0.0.0', commit: 'a1b2c3d4e5f6' }), 'utf8');
  const commitRes = scanMacDesktopApps({
    appDirs: [appDir],
    home: fakeHome,
    hostArch: 'arm64',
    ollamaBins: [],
  });
  assert.equal(commitRes.apps.find((a) => a.id === 'hermes-desktop').version, 'commit a1b2c3d4');
});

test('#936: cross-platform placeholder versions in Linux/Windows desktop stamps and MSIX/exe probes do not report 0.0.0', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-xplat-936-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Linux build stamp with placeholder version falls back to builtAt date
  const linuxHome = path.join(tmp, 'linux-home');
  const linuxStamp = path.join(linuxHome, '.hermes', 'desktop-build-stamp.json');
  fs.mkdirSync(path.dirname(linuxStamp), { recursive: true });
  fs.writeFileSync(linuxStamp, JSON.stringify({ version: '0.0.0', builtAt: '2026-09-12T00:00:00Z' }), 'utf8');
  const linuxRes = await scanDesktopApps({
    platform: 'linux',
    home: linuxHome,
    hostArch: 'x64',
    desktopDirs: [],
    binDirs: [],
    flatpakDirs: [],
    snapDirs: [],
    catalog: DESKTOP_CATALOG.filter((e) => e.id === 'hermes-desktop'),
  });
  assert.equal(linuxRes.installed.length, 1);
  assert.equal(linuxRes.installed[0].version, 'built 2026-09-12');

  // Windows MSIX with placeholder 0.0.0.0 reports 'unknown' instead of '0.0.0.0'
  const winStamp = path.join(tmp, 'win-stamp', 'desktop-build-stamp.json');
  fs.mkdirSync(path.dirname(winStamp), { recursive: true });
  fs.writeFileSync(winStamp, JSON.stringify({ version: '0.0.0', builtAt: '2026-09-12T00:00:00Z' }), 'utf8');
  const winCatalog = [
    {
      ...DESKTOP_CATALOG.find((e) => e.id === 'claude-desktop'),
      exePaths: [],
    },
    {
      ...DESKTOP_CATALOG.find((e) => e.id === 'hermes-desktop'),
      exePaths: [],
      stampPath: winStamp,
    },
  ];
  const fakePwsh = path.join(tmp, 'pwsh.exe');
  const fakeWinPs = path.join(tmp, 'powershell.exe');
  const winRes = await scanDesktopApps({
    platform: 'win32',
    hostArch: 'arm64',
    catalog: winCatalog,
    resolveWindowsCommand: () => ({ path: fakePwsh, blockedCwdShadow: false, isBatch: false }),
    resolveWindowsPowerShellExe: () => fakeWinPs,
    execCapture: async () => ({
      code: 0,
      stdout: JSON.stringify({
        appxOk: true,
        appx: [{ Name: 'Claude', Version: '0.0.0.0', Architecture: 'Arm64', InstallLocation: 'C:\\WindowsApps\\Claude' }],
        exeVersions: {},
      }),
      stderr: '',
    }),
  });
  const winById = new Map(winRes.apps.map((a) => [a.id, a]));
  assert.equal(winById.get('claude-desktop').version, 'unknown');
  assert.equal(winById.get('hermes-desktop').version, 'built 2026-09-12');
});

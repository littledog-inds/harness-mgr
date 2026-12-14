import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandTsconfigPattern, typecheckedFiles } from './helpers/typecheck-coverage.js';
import { rmTemp } from './helpers/rm-temp.js';
import { measureSource } from '../scripts/lib/size-ratchet.mjs';
import { findUnexplainedEmptyCatches } from '../scripts/lib/empty-catch.mjs';
import { scanTrustIndex } from '../scripts/generate-trust-index.mjs';

import * as desktop from '../src/desktop.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

// Exact pre-split public API of src/desktop.js (23 exports).
const EXPECTED_DESKTOP_EXPORTS = [
  'DESKTOP_CATALOG',
  'attachDesktopApps',
  'buildDesktopArchNote',
  'detectCompanionBinaries',
  'evaluateLinuxDesktopArch',
  'execCaptureAbortable',
  'getPathAnchoredProcessNames',
  'isCompanionProcessPathAnchored',
  'isLinuxZedEditorBinary',
  'isUsrSbinMerged',
  'launchDesktopApp',
  'matchesMacBundleIdAllowlist',
  'parseBinaryPlist',
  'parseDesktopExecLine',
  'parseInfoPlist',
  'parseXmlPlist',
  'probeWindowsDesktopMeta',
  'resolveCompanionCandidatePaths',
  'runExecCapture',
  'scanDesktopApps',
  'scanMacDesktopApps',
  'selectLinuxDesktopEntry',
  'verifyMacAppBundleIdentity',
];

const DESKTOP_SUBMODULE_HOME = {
  DESKTOP_CATALOG: 'catalog.js',
  resolveCompanionCandidatePaths: 'companions.js',
  getPathAnchoredProcessNames: 'companions.js',
  isCompanionProcessPathAnchored: 'companions.js',
  detectCompanionBinaries: 'companions.js',
  buildDesktopArchNote: 'shared.js',
  execCaptureAbortable: 'shared.js',
  runExecCapture: 'shared.js',
  probeWindowsDesktopMeta: 'probe-win.js',
  parseDesktopExecLine: 'probe-linux.js',
  isUsrSbinMerged: 'probe-linux.js',
  isLinuxZedEditorBinary: 'probe-linux.js',
  selectLinuxDesktopEntry: 'probe-linux.js',
  evaluateLinuxDesktopArch: 'probe-linux.js',
  parseXmlPlist: 'plist.js',
  parseBinaryPlist: 'plist.js',
  parseInfoPlist: 'plist.js',
  matchesMacBundleIdAllowlist: 'probe-mac.js',
  verifyMacAppBundleIdentity: 'probe-mac.js',
  scanMacDesktopApps: 'probe-mac.js',
  scanDesktopApps: 'index.js',
  attachDesktopApps: 'index.js',
  launchDesktopApp: 'index.js',
};

function listJs(relDir) {
  return fs
    .readdirSync(path.join(REPO_ROOT, relDir))
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => `${relDir}/${name}`);
}

function readRel(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

function countPhysicalLines(src) {
  if (!src) return 0;
  const parts = src.split(/\r\n|\n|\r/);
  if (parts[parts.length - 1] === '') parts.pop();
  return parts.length;
}

function findImportCycles(files) {
  const fileSet = new Set(files);
  const graph = new Map();
  for (const rel of files) {
    const abs = path.join(REPO_ROOT, rel);
    const deps = new Set();
    const re = /(?:import|export)\s+[^'"]*?from\s+['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(readRel(rel))) !== null) {
      const target = path.relative(REPO_ROOT, path.resolve(path.dirname(abs), m[1])).replace(/\\/g, '/');
      if (fileSet.has(target)) deps.add(target);
    }
    graph.set(rel, [...deps]);
  }
  const visiting = new Set();
  const visited = new Set();
  const cycles = [];
  const dfs = (node, stack) => {
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      if (visiting.has(dep)) cycles.push([...stack, dep].join(' -> '));
      else if (!visited.has(dep)) dfs(dep, [...stack, dep]);
    }
    visiting.delete(node);
    visited.add(node);
  };
  for (const rel of files) if (!visited.has(rel)) dfs(rel, [rel]);
  return cycles;
}

test('#878: src/desktop.js is a thin barrel preserving all 23 pre-split exports verbatim', async () => {
  assert.deepEqual(Object.keys(desktop).sort(), [...EXPECTED_DESKTOP_EXPORTS].sort());

  const barrelSrc = readRel('src/desktop.js');
  assert.doesNotMatch(barrelSrc, /^(?:export\s+)?(?:async\s+)?function\s/m, 'barrel must not define functions');
  assert.doesNotMatch(barrelSrc, /^(?:export\s+)?(?:const|let|var)\s/m, 'barrel must not define bindings');
  assert.ok(countPhysicalLines(barrelSrc) <= 100, 'barrel stays thin (<= 100 LOC)');

  for (const [name, file] of Object.entries(DESKTOP_SUBMODULE_HOME)) {
    const mod = await import(`../src/desktop/${file}`);
    assert.ok(name in mod, `src/desktop/${file} must export ${name}`);
    assert.strictEqual(desktop[name], mod[name], `desktop.${name} must be identical to src/desktop/${file}`);
  }
});

test('#878: every module under src/desktop/ and src/desktop.js is <= 1,000 LOC with <= 200-LOC functions and zero circular imports', () => {
  const submodules = listJs('src/desktop');
  assert.ok(submodules.length >= 6, `expected focused submodules under src/desktop/, found ${submodules.length}`);

  const desktopFiles = ['src/desktop.js', ...submodules];
  for (const rel of desktopFiles) {
    const src = readRel(rel);
    const lines = countPhysicalLines(src);
    assert.ok(lines <= 1000, `${rel} has ${lines} lines (cap 1000)`);

    const metrics = measureSource(src);
    assert.ok(metrics.lines <= 1000, `${rel} measured ${metrics.lines} lines (cap 1000)`);
    for (const fn of metrics.functions) {
      assert.ok(fn.lines <= 200, `${rel}::${fn.name} has ${fn.lines} lines (cap 200)`);
    }

    assert.deepEqual(
      findUnexplainedEmptyCatches(src),
      [],
      `${rel} must not contain unexplained empty catch blocks`
    );
  }

  const graphFiles = [...desktopFiles, 'src/desktop-cli-companions.js', 'src/desktop-registry.js'];
  assert.deepEqual(findImportCycles(graphFiles), [], 'desktop module graph must be acyclic');
});

test('#878: jsconfig.typecheck.json covers src/desktop.js and all src/desktop/ submodules, and .size-ratchet.json drops desktop ceilings', () => {
  const tcConfig = JSON.parse(readRel('jsconfig.typecheck.json'));
  const checked = typecheckedFiles(REPO_ROOT, tcConfig);
  const expected = ['src/desktop.js', ...listJs('src/desktop')];
  for (const rel of expected) {
    assert.ok(checked.has(rel), `jsconfig.typecheck.json must cover ${rel}`);
  }
  for (const rel of tcConfig.include) {
    assert.ok(expandTsconfigPattern(REPO_ROOT, rel).length > 0, `jsconfig.typecheck.json includes missing pattern ${rel}`);
  }

  const ratchet = JSON.parse(readRel('.size-ratchet.json'));
  assert.equal('src/desktop.js' in ratchet.files, false, 'src/desktop.js must no longer be over the file LOC cap');
  for (const key of Object.keys(ratchet.files)) {
    assert.equal(key.startsWith('src/desktop/'), false, `new submodule ${key} must not appear in .size-ratchet.json`);
  }
  for (const key of Object.keys(ratchet.functions)) {
    assert.equal(key.startsWith('src/desktop.js::') || key.startsWith('src/desktop/'), false, `desktop function ${key} must not exceed 200 LOC`);
  }
});

test('#878: all desktop @feature/@boundary annotations stay intact under src/desktop/', () => {
  const scan = scanTrustIndex(REPO_ROOT, { scanDirs: ['src'] });
  assert.equal(scan.ok, true, `trust scan errors: ${scan.errors.join('; ')}`);
  assert.deepEqual(scan.coverageErrors, [], `trust coverage errors: ${scan.coverageErrors.join('; ')}`);

  const desktopEntries = scan.entries.filter((e) => e.file === 'src/desktop.js' || e.file.startsWith('src/desktop/'));
  const bySymbol = new Map(desktopEntries.map((e) => [e.symbol, e]));
  assert.deepEqual(
    [...bySymbol.keys()].sort(),
    ['isLinuxZedEditorBinary', 'launchDesktopApp', 'parseInfoPlist', 'probeWindowsDesktopMeta']
  );
  for (const entry of desktopEntries) {
    assert.equal(entry.domain, 'subprocess');
    assert.ok(entry.file.startsWith('src/desktop/'), `${entry.symbol} lives under src/desktop/`);
  }
});

test('#878: cross-platform scan, attach, and launch behavior stays intact across Windows, macOS, Linux, and WSL', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-878-desktop-'));
  t.after(() => rmTemp(tmp));

  // Windows: direct exe + MSIX + build stamp + aborted signal
  const winExe = path.join(tmp, 'Code.exe');
  fs.writeFileSync(winExe, 'MZ', 'utf8');
  const winStamp = path.join(tmp, 'desktop-build-stamp.json');
  fs.writeFileSync(winStamp, JSON.stringify({ version: '1.2.3' }), 'utf8');
  const winCatalog = [
    { id: 'vscode', name: 'VS Code', harnessId: 'copilot', appxNames: [], exePaths: [winExe] },
    { id: 'claude-desktop', name: 'Claude Desktop', harnessId: 'claude', appxNames: ['Claude'], exePaths: [] },
    { id: 'hermes-desktop', name: 'Hermes Desktop', harnessId: 'hermes', appxNames: [], exePaths: [], stampPath: winStamp, launchCmd: { cmd: 'hermes', args: ['desktop'], label: 'hermes desktop' } },
  ];
  const winRes = await desktop.scanDesktopApps({
    platform: 'win32',
    hostArch: 'arm64',
    catalog: winCatalog,
    cliCompanions: false,
    readPeArch: () => 'arm64',
    resolveWindowsCommand: () => ({ path: path.join(tmp, 'pwsh.exe'), blockedCwdShadow: false, isBatch: false }),
    execCapture: async () => ({
      code: 0,
      stdout: JSON.stringify({
        appxOk: true,
        appx: [{ Name: 'Claude', Version: '2.0.0', Architecture: 'Arm64', InstallLocation: 'C:\\WindowsApps\\Claude', PackageFamilyName: 'Claude_123', AppId: 'App' }],
        exeVersions: { [winExe]: '1.99.0' },
      }),
      stderr: '',
    }),
  });
  assert.equal(winRes.appxAvailable, true);
  assert.equal(winRes.installed.length, 3);
  assert.equal(winRes.apps[0].version, '1.99.0');
  assert.equal(winRes.apps[1].launchAction?.type, 'msix');
  assert.equal(winRes.apps[2].version, '1.2.3');

  // attachDesktopApps links detected apps onto harness entries
  const harnesses = [{ id: 'claude' }, { id: 'copilot' }, { id: 'codex' }];
  desktop.attachDesktopApps(harnesses, winRes);
  assert.equal(harnesses[0].desktopApp?.id, 'claude-desktop');
  assert.equal(harnesses[1].desktopApp?.id, 'vscode');
  assert.equal(harnesses[2].desktopApp, null);

  // macOS: .app bundle + Info.plist + bundle ID allowlist
  const macAppsDir = path.join(tmp, 'Applications');
  const ghosttyPlist = path.join(macAppsDir, 'Ghostty.app', 'Contents', 'Info.plist');
  const ghosttyBin = path.join(macAppsDir, 'Ghostty.app', 'Contents', 'MacOS', 'ghostty');
  fs.mkdirSync(path.dirname(ghosttyBin), { recursive: true });
  fs.writeFileSync(ghosttyBin, '', 'utf8');
  fs.writeFileSync(
    ghosttyPlist,
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
      <key>CFBundleShortVersionString</key><string>1.1.0</string>
      <key>CFBundleIdentifier</key><string>com.mitchellh.ghostty</string>
      <key>CFBundleExecutable</key><string>ghostty</string>
    </dict></plist>`,
    'utf8'
  );
  const macRes = await desktop.scanDesktopApps({
    platform: 'darwin',
    hostArch: 'arm64',
    appDirs: [macAppsDir],
    catalog: [desktop.DESKTOP_CATALOG.find((e) => e.id === 'ghostty')],
    cliCompanions: false,
    readMachOArch: () => 'arm64',
  });
  assert.equal(macRes.installed.length, 1);
  assert.equal(macRes.installed[0].version, '1.1.0');
  assert.equal(macRes.installed[0].bundleId, 'com.mitchellh.ghostty');
  assert.equal(macRes.installed[0].launchAction?.cmd, '/usr/bin/open');

  // Linux / WSL: .desktop entry parsing + WSL /mnt PATH exclusion
  const desktopDir = path.join(tmp, 'xdg-apps');
  fs.mkdirSync(desktopDir, { recursive: true });
  fs.writeFileSync(
    path.join(desktopDir, 'ghostty.desktop'),
    '[Desktop Entry]\nName=Ghostty\nExec=flatpak run com.mitchellh.ghostty %u\n',
    'utf8'
  );
  const linuxRes = await desktop.scanDesktopApps({
    platform: 'linux',
    isWsl: true,
    hostArch: 'x64',
    desktopDirs: [desktopDir],
    pathEnv: '/mnt/c/Windows/System32',
    catalog: [{ id: 'ghostty', name: 'Ghostty', linuxSpec: { bins: [], desktopRe: /ghostty/i } }],
    cliCompanions: false,
  });
  assert.equal(linuxRes.installed.length, 1);
  assert.equal(linuxRes.installed[0].launchAction, null, 'WSL /mnt PATH never supplies Linux gio/gtk-launch');

  // Pre-aborted signal short-circuits cleanly on every platform
  const ac = new AbortController();
  ac.abort();
  for (const plat of ['win32', 'darwin', 'linux']) {
    const aborted = await desktop.scanDesktopApps({ platform: plat, catalog: [], cliCompanions: false, signal: ac.signal });
    assert.equal(aborted.aborted, true);
    assert.deepEqual(aborted.installed, []);
  }

  // launchDesktopApp enforces shell: false and handles unsupported / missing actions
  const spawned = [];
  const fakeSpawn = (cmd, args, opts) => {
    spawned.push({ cmd, args, opts });
    return { on() {}, unref() {} };
  };
  assert.deepEqual(desktop.launchDesktopApp({}), { ok: false, error: 'No launch action available' });
  assert.deepEqual(desktop.launchDesktopApp({ launchAction: { type: 'unknown' } }, { spawn: fakeSpawn }), {
    ok: false,
    error: 'Unsupported launch action',
  });
  assert.deepEqual(
    desktop.launchDesktopApp({ launchAction: { type: 'msix', aumid: 'Claude_123!App' } }, { spawn: fakeSpawn, resolveExplorer: () => null }),
    { ok: false, error: 'Could not locate a trusted Windows explorer.exe' }
  );
  assert.deepEqual(
    desktop.launchDesktopApp(
      { launchAction: { type: 'cmd', cmd: '/usr/bin/open', args: ['-a', '/Applications/Ghostty.app'] } },
      { spawn: fakeSpawn }
    ),
    { ok: true }
  );
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].opts.shell, false);
});

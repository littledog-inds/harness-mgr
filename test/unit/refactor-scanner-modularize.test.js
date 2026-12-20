import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandTsconfigPattern, listFilesRecursive, typecheckedFiles } from '../helpers/typecheck-coverage.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { extractModuleSpecifiers } from '../../scripts/lint.mjs';
import { measureSource } from '../../scripts/lib/size-ratchet.mjs';
import { findUnexplainedEmptyCatches } from '../../scripts/lib/empty-catch.mjs';

import * as scanner from '../../src/scanner.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// Exact public export surface of src/scanner.js before the #872 modularization.
const EXPECTED_SCANNER_EXPORTS = [
  'applyCachedProbeFallback',
  'buildArchNote',
  'buildFixArchAction',
  'buildRemoveAction',
  'classifyHermesProbeResult',
  'classifyInstall',
  'classifyScriptRuntimeArch',
  'createBinaryOwnerLookup',
  'execCapture',
  'getBinaryFileSignature',
  'getKnownInstallDirs',
  'parseVersionString',
  'resolveBinaryOwnerUpdate',
  'resolveHealthWithPath',
  'resolveInstallAction',
  'resolveUpdateAction',
  'sanitizeBrewPkgName',
  'sanitizeNpmPkgName',
  'sanitizeWingetPackageId',
  'scanHostHarnesses',
  'scanHostHarnessesFast',
  'scanLeftoverArtifacts',
];

const SCANNER_SUBMODULE_HOME = {
  getKnownInstallDirs: 'paths.js',
  execCapture: 'exec.js',
  parseVersionString: 'exec.js',
  classifyInstall: 'classify.js',
  resolveInstallAction: 'update-actions.js',
  resolveUpdateAction: 'update-actions.js',
  buildRemoveAction: 'update-actions.js',
  createBinaryOwnerLookup: 'owner.js',
  resolveBinaryOwnerUpdate: 'owner.js',
  classifyHermesProbeResult: 'probe.js',
  getBinaryFileSignature: 'probe.js',
  applyCachedProbeFallback: 'probe.js',
  resolveHealthWithPath: 'probe.js',
  scanLeftoverArtifacts: 'artifacts.js',
  classifyScriptRuntimeArch: 'arch-actions.js',
  buildArchNote: 'arch-actions.js',
  buildFixArchAction: 'arch-actions.js',
  scanHostHarnesses: 'harnesses.js',
  scanHostHarnessesFast: 'harnesses.js',
};

function listJs(relDir) {
  return listFilesRecursive(REPO_ROOT, relDir).filter((rel) => rel.endsWith('.js'));
}

function readRel(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

function findImportCycles(files, read = readRel) {
  const fileSet = new Set(files);
  const graph = new Map();
  for (const rel of files) {
    const deps = new Set();
    for (const { specifier } of extractModuleSpecifiers(read(rel))) {
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue;
      const target = path.posix.join(path.posix.dirname(rel), specifier);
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

test('#872: the cycle guard follows side-effect and default imports and ignores comments', () => {
  const sources = {
    'scanner.js': "export default 1; export * from './scanner/nested/helper.js';",
    'scanner/nested/helper.js': "import '../../scanner.js';",
  };
  const cycles = () => findImportCycles(Object.keys(sources), (rel) => sources[rel]);
  assert.deepEqual(cycles(), ['scanner.js -> scanner/nested/helper.js -> scanner.js']);
  sources['scanner/nested/helper.js'] = "import from from '../../scanner.js';";
  assert.deepEqual(cycles(), ['scanner.js -> scanner/nested/helper.js -> scanner.js']);
  sources['scanner/nested/helper.js'] = "// import { scan } from '../../scanner.js';";
  assert.deepEqual(cycles(), []);
});

test('#872: src/scanner.js is a thin barrel preserving the exact pre-split public API', async () => {
  assert.deepEqual(Object.keys(scanner).sort(), [...EXPECTED_SCANNER_EXPORTS].sort());

  const barrelSrc = readRel('src/scanner.js');
  assert.doesNotMatch(barrelSrc, /^(?:export\s+)?(?:async\s+)?function\s/m, 'barrel must not define functions');
  assert.doesNotMatch(barrelSrc, /^(?:export\s+)?(?:const|let|var)\s/m, 'barrel must not define bindings');
  const barrelLines = measureSource(barrelSrc).lines;
  assert.ok(barrelLines <= 150, `src/scanner.js barrel has ${barrelLines} lines (expected <= 150)`);

  for (const [name, file] of Object.entries(SCANNER_SUBMODULE_HOME)) {
    const mod = await import(`../../src/scanner/${file}`);
    assert.ok(name in mod, `src/scanner/${file} must export ${name}`);
    assert.strictEqual(scanner[name], mod[name], `scanner.${name} must re-export src/scanner/${file}`);
  }
});

test('#872: every module under src/scanner/ and facade src/scanner.js is <= 1,000 LOC, functions <= 200 LOC, zero cycles', () => {
  const submodules = listJs('src/scanner');
  assert.ok(submodules.length >= 6, `expected cohesive submodules under src/scanner/, found ${submodules.length}`);

  const allFiles = ['src/scanner.js', ...submodules];
  for (const rel of allFiles) {
    const src = readRel(rel);
    const metrics = measureSource(src);
    assert.ok(metrics.lines <= 1000, `${rel} has ${metrics.lines} LOC (cap 1,000)`);
    for (const fn of metrics.functions) {
      assert.ok(fn.lines <= 200, `${rel}::${fn.name} has ${fn.lines} LOC (cap 200)`);
    }
    assert.deepEqual(
      findUnexplainedEmptyCatches(src),
      [],
      `${rel} must have zero unexplained empty catch blocks`
    );
  }

  assert.deepEqual(findImportCycles(allFiles), [], 'src/scanner module graph must have zero circular imports');
});

test('#872: jsconfig.typecheck.json covers src/scanner.js and every submodule under src/scanner/', () => {
  const tcConfig = JSON.parse(readRel('jsconfig.typecheck.json'));
  const checked = typecheckedFiles(REPO_ROOT, tcConfig);
  const expected = ['src/scanner.js', ...listJs('src/scanner')];
  for (const rel of expected) {
    assert.ok(checked.has(rel), `jsconfig.typecheck.json must include ${rel}`);
  }
  for (const rel of tcConfig.include) {
    assert.ok(expandTsconfigPattern(REPO_ROOT, rel).length > 0, `jsconfig.typecheck.json includes missing pattern ${rel}`);
  }
});

test('#872: scanner entries are removed from .size-ratchet.json and empty-catch-baseline.json', () => {
  const ratchet = JSON.parse(readRel('.size-ratchet.json'));
  const scannerFileKeys = Object.keys(ratchet.files).filter((k) => k === 'src/scanner.js' || k.startsWith('src/scanner/'));
  const scannerFnKeys = Object.keys(ratchet.functions).filter((k) => k.startsWith('src/scanner.js::') || k.startsWith('src/scanner/'));
  assert.deepEqual(scannerFileKeys, [], 'no scanner file may remain in .size-ratchet.json');
  assert.deepEqual(scannerFnKeys, [], 'no scanner function may remain in .size-ratchet.json');

  const catchBaseline = JSON.parse(readRel('scripts/empty-catch-baseline.json'));
  const scannerCatchKeys = Object.keys(catchBaseline.files).filter((k) => k === 'src/scanner.js' || k.startsWith('src/scanner/'));
  assert.deepEqual(scannerCatchKeys, [], 'no scanner file may remain in empty-catch-baseline.json');
});

test('#872: cross-platform getKnownInstallDirs handles win32, darwin, linux and rejects unsafe env roots', () => {
  const winDirs = scanner.getKnownInstallDirs(null, {
    platform: 'win32',
    homeDir: 'C:\\Users\\demo',
    env: {
      LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
      APPDATA: 'C:\\Users\\demo\\AppData\\Roaming',
      SCOOP: 'D:\\CustomScoop',
      SCOOP_GLOBAL: '\\\\evil\\share',
      PNPM_HOME: 'C:\\Users\\demo\\..\\escape',
      VOLTA_HOME: 'D:\\Volta',
      BUN_INSTALL: 'D:\\Bun',
    },
  });
  assert.ok(winDirs.includes('D:\\CustomScoop\\shims'));
  assert.ok(winDirs.includes('D:\\Volta\\bin'));
  assert.ok(winDirs.includes('D:\\Bun\\bin'));
  assert.ok(!winDirs.some((d) => d.includes('evil') || d.includes('escape')));

  const macDirs = scanner.getKnownInstallDirs(null, {
    platform: 'darwin',
    homeDir: '/Users/demo',
    env: {},
  });
  assert.ok(macDirs.includes('/Applications/Cursor.app/Contents/Resources/app/bin'));
  assert.ok(!macDirs.includes('/home/linuxbrew/.linuxbrew/bin'), 'macOS avoids /home autofs misses');

  const linuxDirs = scanner.getKnownInstallDirs(null, {
    platform: 'linux',
    homeDir: '/home/demo',
    env: { PNPM_HOME: '/opt/pnpm', BUN_INSTALL: '/opt/bun' },
  });
  assert.ok(linuxDirs.includes('/opt/pnpm'));
  assert.ok(linuxDirs.includes('/opt/bun/bin'));
  assert.ok(linuxDirs.includes('/home/linuxbrew/.linuxbrew/bin'));
});

test('#872: cross-platform classifyInstall, resolveUpdateAction, buildRemoveAction, and resolveBinaryOwnerUpdate preserve behavior', () => {
  const noFs = { existsSync: () => false, statSync: () => { throw new Error('ENOENT'); }, realpathSync: (p) => p };
  const harness = { id: 'codex', commands: ['codex'], npmPackages: ['@openai/codex'], brewFormula: 'codex', wingetId: 'OpenAI.Codex' };

  const macApp = scanner.classifyInstall(
    { path: '/Applications/Codex.app/Contents/Resources/codex', dir: '/Applications/Codex.app/Contents/Resources', command: 'codex' },
    harness,
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/demo', fs: noFs }
  );
  assert.equal(macApp.packageManager, 'app-bundle');
  assert.equal(scanner.buildRemoveAction(macApp, '/Applications/Codex.app/Contents/Resources/codex'), null);
  assert.equal(scanner.resolveUpdateAction({ ...harness, ...macApp }).cmd, null);

  const winWinget = scanner.classifyInstall(
    { path: 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenAI.Codex_Microsoft.Winget.Source_8wekyb3d8bbwe\\codex.exe', command: 'codex' },
    harness,
    new Map(),
    null,
    { platform: 'win32', homeDir: 'C:\\Users\\demo', fs: noFs }
  );
  assert.equal(winWinget.packageManager, 'winget');
  assert.equal(winWinget.packageName, 'OpenAI.Codex');
  assert.deepEqual(scanner.resolveUpdateAction({ ...harness, ...winWinget }).args, ['upgrade', '--id', 'OpenAI.Codex', '-e']);

  const linuxBrew = scanner.classifyInstall(
    { path: '/home/linuxbrew/.linuxbrew/Cellar/codex/1.0.0/bin/codex', command: 'codex' },
    harness,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/demo', fs: noFs }
  );
  assert.equal(linuxBrew.packageManager, 'homebrew');
  assert.equal(linuxBrew.brewPrefix, '/home/linuxbrew/.linuxbrew');
  assert.equal(scanner.resolveUpdateAction({ ...harness, ...linuxBrew }).cmd, '/home/linuxbrew/.linuxbrew/bin/brew');

  const owner = scanner.resolveBinaryOwnerUpdate(
    '/opt/homebrew/Cellar/typescript-language-server/4.3.0/bin/typescript-language-server',
    { id: 'ts-ls', npmPackages: ['typescript-language-server'] },
    { platform: 'darwin', homeDir: '/Users/demo', fs: noFs, disableHostDiscoveryRoots: true }
  );
  assert.equal(owner?.meta.packageManager, 'homebrew');
  assert.equal(owner?.updateAction.cmd, '/opt/homebrew/bin/brew');
});

test('#872: scanHostHarnesses and scanLeftoverArtifacts respect isolated discovery roots with zero host leakage', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-scan-872-'));
  t.after(() => rmTemp(tmp));

  const leftoverDir = path.join(tmp, 'bin');
  fs.mkdirSync(leftoverDir, { recursive: true });
  fs.writeFileSync(path.join(leftoverDir, 'claude.old.1'), 'old', 'utf8');
  fs.writeFileSync(path.join(leftoverDir, 'unrelated.old.1'), 'ignore', 'utf8');

  const res = await scanner.scanHostHarnesses({
    discoveryRoots: { pathDirs: [], knownBinDirs: [], npmPrefixDirs: [], artifactDirs: [leftoverDir] },
    skipCacheWrite: true,
    config: { customHarnesses: [], ignoredHarnesses: [], pinnedVersions: {}, updateOverrides: {} },
  });
  assert.ok(Array.isArray(res.harnesses) && res.harnesses.length > 0);
  assert.equal(res.harnesses.some((h) => h.installed), false, 'isolated empty roots report zero installed harnesses');
  assert.deepEqual(res.artifacts.map((a) => a.name), ['claude.old.1']);

  const fastRes = await scanner.scanHostHarnessesFast({
    discoveryRoots: { pathDirs: [], knownBinDirs: [], npmPrefixDirs: [], artifactDirs: [leftoverDir] },
    config: { customHarnesses: [], ignoredHarnesses: [], pinnedVersions: {}, updateOverrides: {} },
  });
  assert.equal(fastRes.harnesses.some((h) => h.installed), false);
  assert.deepEqual(fastRes.artifacts, []);
});

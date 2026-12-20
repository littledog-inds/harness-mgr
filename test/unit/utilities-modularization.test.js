import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as utilities from '../../src/utilities.js';
import * as pathsMod from '../../src/utilities/paths.js';
import * as osOwnersMod from '../../src/utilities/os-owners.js';
import * as classifyMod from '../../src/utilities/classify.js';
import * as installersMod from '../../src/utilities/installers.js';
import * as actionsMod from '../../src/utilities/actions.js';
import * as probeMod from '../../src/utilities/probe.js';
import * as detectMod from '../../src/utilities/detect.js';
import * as latestMod from '../../src/utilities/latest.js';
import * as unifiedRowsMod from '../../src/utilities/unified-rows.js';
import * as wingetOwnerMod from '../../src/winget-owner.js';
import { measureSource } from '../../scripts/lib/size-ratchet.mjs';
import { tokenizeJs } from '../../scripts/lib/js-tokenize.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const UTILITIES_DIR = path.join(REPO_ROOT, 'src', 'utilities');
const FACADE_PATH = path.join(REPO_ROOT, 'src', 'utilities.js');

function listUtilityModuleFiles() {
  const entries = fs.readdirSync(UTILITIES_DIR, { withFileTypes: true });
  const files = entries
    .filter((e) => e.isFile() && e.name.endsWith('.js'))
    .map((e) => `src/utilities/${e.name}`)
    .sort();
  return ['src/utilities.js', ...files];
}

test('#875: every module under src/utilities/ and the src/utilities.js facade is <= 1,000 LOC (and functions <= 200 LOC)', () => {
  const files = listUtilityModuleFiles();
  assert.ok(files.length >= 2, 'src/utilities/ must contain cohesive submodules');

  for (const rel of files) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const metrics = measureSource(src);
    assert.ok(
      metrics.lines <= 1000,
      `${rel} exceeds the 1,000 LOC guardrail (${metrics.lines} lines)`
    );
    for (const fn of metrics.functions) {
      assert.ok(
        fn.lines <= 200,
        `${rel}::${fn.name} exceeds the 200 LOC function limit (${fn.lines} lines)`
      );
    }
  }

  const facadeMetrics = measureSource(fs.readFileSync(FACADE_PATH, 'utf8'));
  assert.ok(
    facadeMetrics.lines <= 120,
    `src/utilities.js facade should stay thin (<= 120 lines, got ${facadeMetrics.lines})`
  );
});

test('#875: src/utilities.js preserves all 30 public exports with identical submodule references', () => {
  const expectedMapping = {
    // paths.js
    isUncPath: pathsMod.isUncPath,
    // os-owners.js
    OS_MANAGED_UTILITY_SOURCES: osOwnersMod.OS_MANAGED_UTILITY_SOURCES,
    isOsManagedUtilitySource: osOwnersMod.isOsManagedUtilitySource,
    createOsPackageOwnerResolver: osOwnersMod.createOsPackageOwnerResolver,
    buildUtilityUpdateGuidance: osOwnersMod.buildUtilityUpdateGuidance,
    describeUtilityPackageOwner: osOwnersMod.describeUtilityPackageOwner,
    // classify.js
    detectBundledUtilityHarness: classifyMod.detectBundledUtilityHarness,
    classifyUtilitySource: classifyMod.classifyUtilitySource,
    isNonActionableUtility: classifyMod.isNonActionableUtility,
    // installers.js
    resolveStandaloneUtilityInstallAction: installersMod.resolveStandaloneUtilityInstallAction,
    resolveStandaloneInstallerCommand: installersMod.resolveStandaloneInstallerCommand,
    resolveInstallItemOutsideCheckout: installersMod.resolveInstallItemOutsideCheckout,
    checkBundledPathPrecedence: installersMod.checkBundledPathPrecedence,
    // actions.js
    buildUtilityUpdateWithheldReason: actionsMod.buildUtilityUpdateWithheldReason,
    buildUtilityUpdateAction: actionsMod.buildUtilityUpdateAction,
    buildUtilityUninstallAction: actionsMod.buildUtilityUninstallAction,
    // probe.js
    extractSemver: probeMod.extractSemver,
    resolveUtilityProbeInvocation: probeMod.resolveUtilityProbeInvocation,
    probeUtilityVersionAsync: probeMod.probeUtilityVersionAsync,
    // detect.js
    buildUtilityScanContext: detectMod.buildUtilityScanContext,
    scanInstalledUtilities: detectMod.scanInstalledUtilities,
    getInstalledUtilities: detectMod.getInstalledUtilities,
    scanInstalledUtilitiesAsync: detectMod.scanInstalledUtilitiesAsync,
    getInstalledUtilitiesAsync: detectMod.getInstalledUtilitiesAsync,
    // winget-owner.js
    createWingetUtilityOwnerResolver: wingetOwnerMod.createWingetUtilityOwnerResolver,
    probeWingetUtilityPackageAsync: wingetOwnerMod.probeWingetUtilityPackageAsync,
    // latest.js
    checkUtilityLatestVersions: latestMod.checkUtilityLatestVersions,
    // unified-rows.js
    INSTALLED_UNIFIED_FILTERS: unifiedRowsMod.INSTALLED_UNIFIED_FILTERS,
    buildUnifiedInstalledRows: unifiedRowsMod.buildUnifiedInstalledRows,
    filterUnifiedInstalledRows: unifiedRowsMod.filterUnifiedInstalledRows,
  };

  assert.deepEqual(Object.keys(utilities).sort(), Object.keys(expectedMapping).sort());
  for (const [name, expectedRef] of Object.entries(expectedMapping)) {
    assert.notEqual(expectedRef, undefined, `submodule export ${name} must be defined`);
    assert.strictEqual(utilities[name], expectedRef, `utilities.${name} must re-export exact reference`);
  }
});

function extractRelativeSpecifiers(src) {
  const tokens = tokenizeJs(src);
  const specifiers = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== 'ident' || (tok.value !== 'import' && tok.value !== 'export')) continue;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    if (prev?.type === 'punct' && prev.value === '.') continue;
    if (!next || (next.type === 'punct' && next.value === ':')) continue;

    if (tok.value === 'import') {
      if (next.type === 'punct' && next.value === '.') continue;
      if (next.type === 'punct' && next.value === '(') {
        const arg = tokens[i + 2];
        const after = tokens[i + 3];
        if (arg?.type === 'string' && after?.type === 'punct' && (after.value === ')' || after.value === ',')) {
          if (arg.value.startsWith('.')) specifiers.push(arg.value);
        }
        continue;
      }
      if (next.type === 'string') {
        if (next.value.startsWith('.')) specifiers.push(next.value);
        continue;
      }
      let j = i + 1;
      let depth = 0;
      while (j < tokens.length) {
        const cur = tokens[j];
        if (cur.type === 'punct' && cur.value === '{') depth++;
        else if (cur.type === 'punct' && cur.value === '}') {
          if (--depth < 0) break;
        } else if (depth === 0 && cur.type === 'ident' && cur.value === 'from') {
          const spec = tokens[j + 1];
          if (spec?.type === 'string' && spec.value.startsWith('.')) specifiers.push(spec.value);
          break;
        } else if (depth === 0 && cur.type === 'punct' && cur.value === ';') {
          break;
        }
        j++;
      }
      continue;
    }

    if (next.type === 'punct' && next.value === '*') {
      let j = i + 2;
      if (tokens[j]?.type === 'ident' && tokens[j].value === 'as') j += 2;
      if (tokens[j]?.type === 'ident' && tokens[j].value === 'from' && tokens[j + 1]?.type === 'string') {
        if (tokens[j + 1].value.startsWith('.')) specifiers.push(tokens[j + 1].value);
      }
      continue;
    }

    if (next.type === 'punct' && next.value === '{') {
      let j = i + 2;
      while (j < tokens.length && !(tokens[j].type === 'punct' && tokens[j].value === '}')) j++;
      if (tokens[j]?.type === 'punct' && tokens[j].value === '}') {
        j++;
        if (tokens[j]?.type === 'ident' && tokens[j].value === 'from' && tokens[j + 1]?.type === 'string') {
          if (tokens[j + 1].value.startsWith('.')) specifiers.push(tokens[j + 1].value);
        }
      }
    }
  }
  return specifiers;
}

test('#875: src/utilities.js and src/utilities/* form a strict DAG with zero circular imports', () => {
  // Verify extractor catches side-effect, named, re-export, and dynamic imports without skipping across statements
  assert.deepEqual(
    extractRelativeSpecifiers(
      `import './classify.js';\nimport { IS_WIN } from '../platform.js';\nexport { x } from './probe.js';\nconst m = await import('./detect.js');\n`
    ),
    ['./classify.js', '../platform.js', './probe.js', './detect.js']
  );

  const files = listUtilityModuleFiles();
  const fileSet = new Set(files);
  const graph = new Map();

  for (const rel of files) {
    const abs = path.join(REPO_ROOT, rel);
    const src = fs.readFileSync(abs, 'utf8');
    const deps = new Set();
    for (const spec of extractRelativeSpecifiers(src)) {
      const target = path.relative(REPO_ROOT, path.resolve(path.dirname(abs), spec)).replace(/\\/g, '/');
      if (fileSet.has(target)) deps.add(target);
    }
    graph.set(rel, [...deps]);
  }

  assert.deepEqual(
    graph.get('src/utilities/paths.js'),
    [],
    'src/utilities/paths.js must be a leaf module with no sibling src/utilities/* imports'
  );

  const visiting = new Set();
  const visited = new Set();
  function dfs(node, trail) {
    if (visiting.has(node)) {
      assert.fail(`Circular import detected: ${[...trail, node].join(' -> ')}`);
    }
    if (visited.has(node)) return;
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      dfs(dep, [...trail, node]);
    }
    visiting.delete(node);
    visited.add(node);
  }
  for (const rel of files) dfs(rel, []);
});

test('#875: .size-ratchet.json has no entries for src/utilities* and @boundary is preserved in os-owners.js', () => {
  const ratchet = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.size-ratchet.json'), 'utf8'));
  const fileEntries = Object.keys(ratchet.files || {}).filter((k) => k === 'src/utilities.js' || k.startsWith('src/utilities/'));
  const fnEntries = Object.keys(ratchet.functions || {}).filter(
    (k) => k.startsWith('src/utilities.js::') || k.startsWith('src/utilities/')
  );
  assert.deepEqual(fileEntries, [], '.size-ratchet.json should not need file ceilings for src/utilities*');
  assert.deepEqual(fnEntries, [], '.size-ratchet.json should not need function ceilings for src/utilities*');

  const osOwnersSrc = fs.readFileSync(path.join(UTILITIES_DIR, 'os-owners.js'), 'utf8');
  assert.match(osOwnersSrc, /@feature\s+subprocess/);
  assert.match(osOwnersSrc, /@boundary\s+Executes read-only OS package ownership queries/);
  const probeSrc = fs.readFileSync(path.join(UTILITIES_DIR, 'probe.js'), 'utf8');
  assert.match(probeSrc, /@feature\s+subprocess/);
  assert.match(probeSrc, /@boundary\s+/);
  const detectSrc = fs.readFileSync(path.join(UTILITIES_DIR, 'detect.js'), 'utf8');
  assert.match(detectSrc, /@feature\s+subprocess/);
  assert.match(detectSrc, /@boundary\s+/);
});

test('#875: cross-platform classification, guidance, semver, and unified row helpers remain consistent across Windows/macOS/Linux/WSL', () => {
  // UNC & cross-platform paths
  assert.equal(utilities.isUncPath('\\\\wsl$\\Ubuntu\\usr\\bin'), true);
  assert.equal(utilities.isUncPath('\\\\wsl.localhost\\Ubuntu\\usr\\bin'), true);
  assert.equal(utilities.isUncPath('//server/share/bin'), true);
  assert.equal(utilities.isUncPath('/usr/local/bin'), false);

  // Windows bundled harness path
  const winBundled = utilities.detectBundledUtilityHarness('C:\\Users\\dev\\AppData\\Local\\hermes\\bin\\rg.exe', {
    platform: 'win32',
    homeDir: 'C:\\Users\\dev',
  });
  assert.deepEqual(winBundled, {
    harnessId: 'hermes',
    harnessName: 'Hermes Agent',
    source: 'bundled (Hermes)',
  });

  // macOS Homebrew Cellar formula
  assert.equal(
    utilities.classifyUtilitySource('/opt/homebrew/Cellar/ripgrep/14.1.0/bin/rg', '/opt/homebrew/Cellar/ripgrep/14.1.0/bin', true, null, {
      platform: 'darwin',
      realpathSync: (p) => p,
    }),
    'brew'
  );

  // Linux dpkg ownership + guidance
  const aptResolver = utilities.createOsPackageOwnerResolver({
    platform: 'linux',
    realpathSync: (p) => p,
    readlinkSync: () => {
      throw new Error('EINVAL');
    },
    runner: (cmd) =>
      cmd === '/usr/bin/dpkg'
        ? { status: 0, stdout: 'ripgrep: /usr/bin/rg\n', error: null }
        : { status: 1, stdout: '', error: { code: 'ENOENT' } },
  });
  assert.equal(
    utilities.classifyUtilitySource('/usr/bin/rg', '/usr/bin', true, null, {
      platform: 'linux',
      osPkgResolver: aptResolver,
      realpathSync: (p) => p,
    }),
    'apt'
  );
  assert.deepEqual(
    utilities.describeUtilityPackageOwner({ id: 'util-rg' }, 'apt', '/usr/bin/rg', {
      platform: 'linux',
      osPkgResolver: aptResolver,
    }),
    {
      osPackageManager: 'apt',
      osPackageName: 'ripgrep',
      updateGuidance: 'sudo apt update && sudo apt install --only-upgrade ripgrep',
    }
  );

  // Semver extraction (including ANSI and 2-part versions)
  assert.equal(utilities.extractSemver('\x1b[32mtool v2.4.1-rc.1\x1b[0m'), '2.4.1-rc.1');
  assert.equal(utilities.extractSemver('jq-1.7'), '1.7.0');

  // Unified rows across all 6 kinds + duplicate key handling + filtering
  const rows = utilities.buildUnifiedInstalledRows({
    harnesses: [
      { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.0.0', latestVersion: '1.1.0', inPath: true },
      { id: 'claude', name: 'Claude Code Dup', installed: true, installedVersion: '1.0.0', inPath: false },
    ],
    desktopInfo: { installed: [{ id: 'cursor', name: 'Cursor', version: '0.50.0' }] },
    utilities: [
      { id: 'util-rg', name: 'ripgrep', installed: true, version: '14.0.0', latestVersion: '14.1.0', source: 'brew', inPath: true },
      { id: 'util-jq', name: 'jq', installed: true, version: '1.6.0', latestVersion: '1.7.1', source: 'system', inPath: true },
    ],
    ecosystem: {
      mcpServers: [{ id: 'fs', name: 'filesystem', transport: 'stdio', broken: true }],
      skills: [{ id: 'tdd', name: 'tdd', version: '1.0.0' }],
      lsps: [{ id: 'ts-lsp', name: 'typescript-language-server', inPath: true, isWsl: true }],
    },
  });

  assert.deepEqual(
    rows.map((r) => r.key),
    ['cli:claude', 'cli:claude:2', 'app:cursor', 'utility:util-rg', 'utility:util-jq', 'mcp:fs', 'skill:tdd', 'lsp:ts-lsp']
  );
  // Non-actionable system utility is never flagged outdated
  assert.equal(rows.find((r) => r.id === 'util-jq')?.outdated, false);
  assert.equal(rows.find((r) => r.id === 'util-rg')?.outdated, true);
  assert.deepEqual(
    utilities.filterUnifiedInstalledRows(rows, 'updates').map((r) => r.id),
    ['claude', 'util-rg']
  );
  assert.deepEqual(
    utilities.filterUnifiedInstalledRows(rows, 'issues').map((r) => r.key),
    ['cli:claude:2', 'mcp:fs']
  );
  assert.deepEqual(
    utilities.filterUnifiedInstalledRows(rows, 'wsl').map((r) => r.id),
    ['ts-lsp']
  );
  assert.deepEqual(
    utilities.filterUnifiedInstalledRows(rows, 'all', 'ripgrep').map((r) => r.id),
    ['util-rg']
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { typecheckedFiles } from '../helpers/typecheck-coverage.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { measureSource, DEFAULT_LIMITS } from '../../scripts/lib/size-ratchet.mjs';
import { parseTrustAnnotationsFromSource } from '../../scripts/generate-trust-index.mjs';
import { EMPTY_CATCH_AUDITED_FILES } from '../../scripts/lib/empty-catch.mjs';

import * as selfUpdate from '../../src/self-update.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

// Exact public export surface of src/self-update.js prior to the #870 split.
const EXPECTED_SELF_UPDATE_EXPORTS = [
  'HM_GITHUB_REPO',
  'HM_NPM_URL',
  'HM_RELEASES_URL',
  'buildNpmEexistRemediation',
  'checkSelfUpdate',
  'detectInstallMode',
  'getAppVersion',
  'getRepoRoot',
  'hasActiveProtectedSwap',
  'inspectCollidingHmLauncher',
  'isExpectedNpmPrefixDestination',
  'isGitCheckout',
  'parseNpmEexistCollision',
  'readAppVersionFresh',
  'removeVerifiedCollidingLauncher',
  'resolveSelfUpdateBash',
  'resolveSelfUpdateNpm',
  'runSelfUpdate',
];

const SELF_UPDATE_SUBMODULE_HOME = {
  HM_NPM_URL: 'constants.js',
  readAppVersionFresh: 'detect.js',
  isGitCheckout: 'detect.js',
  detectInstallMode: 'detect.js',
  checkSelfUpdate: 'check.js',
  resolveSelfUpdateBash: 'subprocess-env.js',
  resolveSelfUpdateNpm: 'subprocess-env.js',
  parseNpmEexistCollision: 'npm-collision.js',
  inspectCollidingHmLauncher: 'npm-collision.js',
  isExpectedNpmPrefixDestination: 'npm-collision.js',
  buildNpmEexistRemediation: 'npm-collision.js',
  removeVerifiedCollidingLauncher: 'npm-staging.js',
  runSelfUpdate: 'apply.js',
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

function countLoc(src) {
  if (!src) return 0;
  const lines = src.split(/\r\n|\n|\r/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.length;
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

test('#870: src/self-update.js is a thin facade preserving the exact pre-split public API', async () => {
  assert.deepEqual(Object.keys(selfUpdate).sort(), [...EXPECTED_SELF_UPDATE_EXPORTS].sort());

  const barrelSrc = readRel('src/self-update.js');
  assert.doesNotMatch(barrelSrc, /^(?:export\s+)?(?:async\s+)?function\s/m, 'facade must not define functions');
  assert.doesNotMatch(barrelSrc, /^(?:export\s+)?(?:const|let|var)\s/m, 'facade must not define bindings');
  assert.ok(countLoc(barrelSrc) <= 100, `facade stays thin (${countLoc(barrelSrc)} lines)`);

  for (const [name, file] of Object.entries(SELF_UPDATE_SUBMODULE_HOME)) {
    const mod = await import(`../../src/self-update/${file}`);
    assert.ok(name in mod, `src/self-update/${file} must export ${name}`);
    assert.strictEqual(selfUpdate[name], mod[name], `selfUpdate.${name} must be the src/self-update/${file} implementation`);
  }
});

test('#870: every module under src/self-update/ and the facade is <= 1,000 LOC (functions <= 200 LOC) with zero import cycles', () => {
  const submodules = listJs('src/self-update');
  assert.ok(submodules.length >= 6, `self-update is split into focused submodules (found ${submodules.length})`);

  const allFiles = ['src/self-update.js', ...submodules];
  for (const rel of allFiles) {
    const src = readRel(rel);
    const loc = countLoc(src);
    assert.ok(loc <= 1000, `${rel} has ${loc} lines (cap 1000)`);

    const metrics = measureSource(src);
    assert.ok(metrics.lines <= DEFAULT_LIMITS.file, `${rel} measured ${metrics.lines} lines (cap ${DEFAULT_LIMITS.file})`);
    for (const fn of metrics.functions) {
      assert.ok(
        fn.lines <= DEFAULT_LIMITS.function,
        `${rel}::${fn.name} is ${fn.lines} lines (cap ${DEFAULT_LIMITS.function})`
      );
    }
  }

  assert.deepEqual(findImportCycles(allFiles), []);
});

test('#870: jsconfig.typecheck.json covers every self-update submodule and .size-ratchet.json has no self-update entries', () => {
  const tcConfig = JSON.parse(readRel('jsconfig.typecheck.json'));
  const checked = typecheckedFiles(REPO_ROOT, tcConfig);
  const allFiles = ['src/self-update.js', ...listJs('src/self-update')];
  for (const rel of allFiles) {
    assert.ok(checked.has(rel), `jsconfig.typecheck.json must cover ${rel}`);
    assert.ok(EMPTY_CATCH_AUDITED_FILES.includes(rel), `EMPTY_CATCH_AUDITED_FILES must audit ${rel}`);
  }

  const ratchet = JSON.parse(readRel('.size-ratchet.json'));
  for (const key of Object.keys(ratchet.files || {})) {
    assert.ok(!key.startsWith('src/self-update'), `.size-ratchet.json files must not retain ${key}`);
  }
  for (const key of Object.keys(ratchet.functions || {})) {
    assert.ok(!key.startsWith('src/self-update'), `.size-ratchet.json functions must not retain ${key}`);
  }
});

test('#870: security-boundary annotations are preserved across src/self-update/ submodules', () => {
  const symbols = new Set();
  for (const rel of listJs('src/self-update')) {
    const parsed = parseTrustAnnotationsFromSource(readRel(rel), rel);
    assert.deepEqual(parsed.errors, [], `${rel} must have valid trust annotations`);
    for (const entry of parsed.entries) symbols.add(entry.symbol);
  }
  for (const required of ['detectInstallMode', 'checkSelfUpdate', 'runSelfUpdate']) {
    assert.ok(symbols.has(required), `trust annotations must preserve ${required}`);
  }
});

test('#870: cross-platform self-update behavior matches through facade and submodules', (t) => {
  // Windows and POSIX npm EEXIST collision parsing & remediation
  const winCollision = selfUpdate.parseNpmEexistCollision([
    'npm error code EEXIST',
    'npm error File exists: C:\\Users\\dev\\AppData\\Roaming\\npm\\hm.cmd',
  ]);
  assert.deepEqual(winCollision, { code: 'EEXIST', path: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\hm.cmd' });

  const posixCollision = selfUpdate.parseNpmEexistCollision([
    'npm ERR! code EEXIST',
    'npm ERR! dest /usr/local/bin/hm',
  ]);
  assert.deepEqual(posixCollision, { code: 'EEXIST', path: '/usr/local/bin/hm' });

  // Windows UNC prefix rejection vs expected npm destinations
  assert.equal(
    selfUpdate.isExpectedNpmPrefixDestination(
      '\\\\untrusted-host\\share\\hm.cmd',
      'C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules',
      { platform: 'win32' }
    ),
    false
  );
  assert.equal(
    selfUpdate.isExpectedNpmPrefixDestination('/opt/npm/bin/hm', '/opt/npm/lib/node_modules', {
      platform: 'linux',
      fsOps: { ...fs, realpathSync: (p) => p },
    }),
    true
  );

  // PowerShell literal escaping & POSIX shell formatting in remediation
  const winRem = selfUpdate.buildNpmEexistRemediation(
    winCollision,
    { exists: true, verified: true, kind: 'standalone-win-cmd-shim', path: winCollision.path },
    { platform: 'win32', ownedByActivePrefix: true, physicalPathResolved: true }
  );
  assert.equal(winRem.canAutoRemove, true);
  assert.match(winRem.remediationCommand, /Remove-Item -LiteralPath/);

  // Install-mode detection on a temporary directory
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-870-detect-'));
  t.after(() => rmTemp(tmpDir));
  assert.equal(selfUpdate.readAppVersionFresh(tmpDir), '0.0.0');
  assert.equal(selfUpdate.detectInstallMode(tmpDir).mode, 'manual');
  assert.equal(
    selfUpdate.detectInstallMode('/opt/homebrew/Cellar/harness-mgr/2.14.0/libexec', { isWin: false }).mode,
    'homebrew'
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { typecheckedFiles } from '../helpers/typecheck-coverage.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { measureSource } from '../../scripts/lib/size-ratchet.mjs';
import { findUnexplainedEmptyCatches } from '../../scripts/lib/empty-catch.mjs';

import * as updater from '../../src/updater.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// Exact pre-split public export surface of src/updater.js (40 exports).
const EXPECTED_UPDATER_EXPORTS = [
  'MAX_STREAM_LINE_CHARS',
  'addDirToUserPath',
  'approveAndRebuildNpmScripts',
  'buildNpmAllowScriptsRemediation',
  'buildSafeCmdBatchArgs',
  'cleanLeftoverArtifacts',
  'createStreamLineParser',
  'deriveNpmPackageNameFromLockfilePath',
  'enforceBashPipefail',
  'evaluateNpmAllowScriptsPolicy',
  'fixHarnessArch',
  'forceKillActiveStreamingProcesses',
  'formatBytes',
  'formatRedactedCommandForLog',
  'installDiscoverHarness',
  'isPinnableNpmTarballUrl',
  'isSafeNpmPackageName',
  'isSafeNpmPackageSpec',
  'killProcessTree',
  'parseNpmBlockedInstallScripts',
  'parseNpmBlockedInstallScriptsDetailed',
  'planBackupCleanup',
  'removeDirFromEnvPath',
  'removeInstallAction',
  'repairHostHarness',
  'resolveLocalNpmPrefixFromInvocation',
  'resolveNpmGlobalPrefix',
  'resolveUserPathProfile',
  'resolveWindowsCmdExe',
  'resolveWindowsCommand',
  'resolveWindowsNpmNodeShim',
  'resolveWindowsPowerShellExe',
  'resolveWindowsTaskkillExe',
  'runDedupeRemovalPlan',
  'runNativeDoctor',
  'runStreamingCommand',
  'updateHostHarness',
  'updateWslHarness',
  'validateUserPathDir',
  'wrapBashPipefail',
];

const UPDATER_SUBMODULE_HOME = {
  forceKillActiveStreamingProcesses: 'process.js',
  killProcessTree: 'process.js',
  resolveWindowsTaskkillExe: 'windows.js',
  resolveWindowsNpmNodeShim: 'windows.js',
  resolveWindowsCmdExe: 'windows.js',
  resolveWindowsPowerShellExe: 'windows.js',
  resolveWindowsCommand: 'windows.js',
  buildSafeCmdBatchArgs: 'windows.js',
  wrapBashPipefail: 'shell.js',
  enforceBashPipefail: 'shell.js',
  formatRedactedCommandForLog: 'shell.js',
  MAX_STREAM_LINE_CHARS: 'shell.js',
  createStreamLineParser: 'shell.js',
  isSafeNpmPackageName: 'npm-scripts-policy.js',
  parseNpmBlockedInstallScriptsDetailed: 'npm-scripts-policy.js',
  parseNpmBlockedInstallScripts: 'npm-scripts-policy.js',
  isSafeNpmPackageSpec: 'npm-scripts-policy.js',
  resolveLocalNpmPrefixFromInvocation: 'npm-scripts-policy.js',
  buildNpmAllowScriptsRemediation: 'npm-scripts-policy.js',
  deriveNpmPackageNameFromLockfilePath: 'npm-scripts-policy.js',
  evaluateNpmAllowScriptsPolicy: 'npm-scripts-policy.js',
  isPinnableNpmTarballUrl: 'npm-scripts-policy.js',
  approveAndRebuildNpmScripts: 'npm-scripts-approve.js',
  runStreamingCommand: 'runner.js',
  resolveNpmGlobalPrefix: 'runner.js',
  updateHostHarness: 'actions.js',
  installDiscoverHarness: 'actions.js',
  updateWslHarness: 'actions.js',
  repairHostHarness: 'actions.js',
  runNativeDoctor: 'actions.js',
  fixHarnessArch: 'actions.js',
  removeInstallAction: 'actions.js',
  runDedupeRemovalPlan: 'actions.js',
  validateUserPathDir: 'user-path.js',
  removeDirFromEnvPath: 'user-path.js',
  resolveUserPathProfile: 'user-path.js',
  addDirToUserPath: 'user-path.js',
  planBackupCleanup: 'cleanup.js',
  cleanLeftoverArtifacts: 'cleanup.js',
  formatBytes: 'cleanup.js',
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

test('#877: src/updater.js is a thin facade preserving every pre-split export by identity', async () => {
  assert.deepEqual(Object.keys(updater).sort(), [...EXPECTED_UPDATER_EXPORTS].sort());

  const barrelSrc = readRel('src/updater.js');
  assert.doesNotMatch(barrelSrc, /^(?:export\s+)?(?:async\s+)?function\s/m, 'facade must not define functions');
  assert.doesNotMatch(barrelSrc, /^(?:export\s+)?(?:const|let|var)\s/m, 'facade must not define bindings');
  assert.ok(barrelSrc.split('\n').length <= 150, 'facade stays thin');

  for (const [name, file] of Object.entries(UPDATER_SUBMODULE_HOME)) {
    const mod = await import(`../../src/updater/${file}`);
    assert.ok(name in mod, `src/updater/${file} must export ${name}`);
    assert.strictEqual(updater[name], mod[name], `updater.${name} must be the src/updater/${file} implementation`);
  }
});

test('#877: every src/updater/ module and facade is <= 1000 LOC, functions <= 200 LOC, and zero cycles', () => {
  const submodules = listJs('src/updater');
  assert.ok(submodules.length >= 6, `expected cohesive split under src/updater/, found ${submodules.length}`);

  const allFiles = ['src/updater.js', ...submodules];
  for (const rel of allFiles) {
    const src = readRel(rel);
    const metrics = measureSource(src);
    assert.ok(metrics.lines <= 1000, `${rel} has ${metrics.lines} LOC (cap 1000)`);
    for (const fn of metrics.functions) {
      assert.ok(fn.lines <= 200, `${rel}::${fn.name} has ${fn.lines} LOC (cap 200)`);
    }
    assert.deepEqual(findUnexplainedEmptyCatches(src), [], `${rel} must have no unexplained empty catches`);
    assert.equal(
      /^import\s+[\s\S]*?from\s+['"]\.{1,2}\/cli\/shared\.js['"]/m.test(src),
      false,
      `${rel} must not statically import cli/shared.js`
    );
  }

  assert.deepEqual(findImportCycles(allFiles), []);
});

test('#877: .size-ratchet.json has no legacy src/updater.js ceilings and typecheck covers all submodules', () => {
  const ratchet = JSON.parse(readRel('.size-ratchet.json'));
  for (const key of Object.keys(ratchet.files || {})) {
    assert.ok(!key.startsWith('src/updater'), `.size-ratchet.json files should not need ceiling for ${key}`);
  }
  for (const key of Object.keys(ratchet.functions || {})) {
    assert.ok(!key.startsWith('src/updater'), `.size-ratchet.json functions should not need ceiling for ${key}`);
  }

  const tcConfig = JSON.parse(readRel('jsconfig.typecheck.json'));
  const checked = typecheckedFiles(REPO_ROOT, tcConfig);
  for (const rel of ['src/updater.js', ...listJs('src/updater')]) {
    assert.ok(checked.has(rel), `jsconfig.typecheck.json must include ${rel}`);
  }

  const trustIndex = readRel('docs/trust-index.md');
  for (const expectedRef of [
    'src/updater/actions.js',
    'src/updater/cleanup.js',
    'src/updater/npm-scripts-approve.js',
    'src/updater/process.js',
    'src/updater/runner.js',
    'src/updater/user-path.js',
  ]) {
    assert.ok(trustIndex.includes(expectedRef), `docs/trust-index.md must index ${expectedRef}`);
  }
});

test('#877: cross-platform Windows/POSIX/WSL behavior preserved across extracted submodules', async () => {
  // Windows command quoting and CWD-shadow refusal
  assert.deepEqual(updater.buildSafeCmdBatchArgs('C:\\Tools\\npm.cmd', ['install', 'a&b', '%PATH%']), [
    '/d',
    '/s',
    '/c',
    '""C:\\Tools\\npm.cmd" "install" "a&b" "%%PATH%%""',
  ]);
  assert.throws(() => updater.buildSafeCmdBatchArgs('C:\\Tools\\npm.cmd', ['bad\narg']), /NUL or newline/);
  assert.deepEqual(updater.resolveWindowsCommand('npm', { platform: 'linux' }), { path: 'npm', isBatch: false });

  // Shell pipefail wrapping (direct bash + WSL) and log redaction
  assert.equal(updater.wrapBashPipefail('curl -fsSL https://example.test | bash'), 'set -o pipefail; curl -fsSL https://example.test | bash');
  assert.equal(updater.wrapBashPipefail('set -o pipefail; echo ok'), 'set -o pipefail; echo ok');
  const wslHardened = updater.enforceBashPipefail('wsl.exe', ['-d', 'Ubuntu', '--', 'bash', '-lc', 'echo hi | cat']);
  assert.equal(wslHardened.args[5], 'set -o pipefail; echo hi | cat');
  assert.equal(
    updater.formatRedactedCommandForLog('curl', ['-H', 'Authorization: Bearer secret123', '--token', 'tok_abc']),
    '$ curl -H Authorization: [REDACTED] --token [REDACTED]'
  );

  // User PATH validation, removal, and profile resolution across Windows/macOS/Linux
  assert.deepEqual(updater.validateUserPathDir('/opt/bin', ':'), { ok: true, dir: '/opt/bin' });
  assert.equal(updater.validateUserPathDir('/opt/a:/opt/b', ':').ok, false);
  assert.equal(updater.validateUserPathDir('C:\\bad;dir', ';').ok, false);
  assert.equal(updater.validateUserPathDir('/opt/bad\ndir', ':').ok, false);

  const winEnv = { PATH: 'C:\\Windows;C:\\Tools\\Bin\\;C:\\Other', Path: 'C:\\Windows;C:\\Tools\\Bin\\;C:\\Other' };
  const removedWin = updater.removeDirFromEnvPath('c:/tools/bin', winEnv, { isWin: true });
  assert.deepEqual(removedWin, { changed: true, path: 'C:\\Windows;C:\\Other' });
  assert.equal(winEnv.Path, 'C:\\Windows;C:\\Other');

  const posixEnv = { PATH: '/usr/bin:/opt/custom/:/bin' };
  assert.deepEqual(updater.removeDirFromEnvPath('/opt/custom', posixEnv, { isWin: false }), {
    changed: true,
    path: '/usr/bin:/bin',
  });

  assert.equal(updater.resolveUserPathProfile({ isWin: true }), null);
  const fishProfile = updater.resolveUserPathProfile({ isWin: false, homeDir: '/tmp/u', env: { SHELL: '/usr/bin/fish' } });
  assert.equal(fishProfile?.shellName, 'fish');
  assert.ok(fishProfile?.profilePath.endsWith(path.join('.config', 'fish', 'conf.d', 'harness-mgr.fish')));
  assert.ok(fishProfile?.legacyFishPath?.endsWith(path.join('.config', 'fish', 'conf.d', 'harness-manager.fish')));

  // npm install-scripts policy + remediation
  const parsed = updater.parseNpmBlockedInstallScriptsDetailed('npm warn install-scripts esbuild@0.25.0 (postinstall)');
  assert.equal(parsed.incomplete, false);
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].spec, 'esbuild@0.25.0');
  assert.equal(updater.evaluateNpmAllowScriptsPolicy({ 'esbuild@0.25.0': true, 'esbuild@*': false }, 'esbuild', '0.25.0'), 'denied');
  assert.equal(updater.isPinnableNpmTarballUrl('https://registry.npmjs.org/@scope/pkg/-/pkg-1.2.3.tgz', '@scope/pkg', '1.2.3'), true);
  assert.equal(updater.isPinnableNpmTarballUrl('https://registry.npmjs.org/@other/pkg/-/pkg-1.2.3.tgz', '@scope/pkg', '1.2.3'), false);

  // Offline guards and runner pre-abort handling
  const ac = new AbortController();
  ac.abort();
  const aborted = await updater.runStreamingCommand(process.execPath, ['-e', 'process.exit(0)'], { signal: ac.signal });
  assert.deepEqual(aborted, { ok: false, cancelled: true, code: -1 });

  const offlineUpdate = await updater.updateHostHarness({ name: 'test-harness', updateAction: { cmd: 'npm', args: ['i'] } }, () => {}, { offline: true });
  assert.equal(offlineUpdate.ok, false);
  assert.equal(offlineUpdate.offline, true);
  assert.equal(offlineUpdate.skipped, true);

  // Cleanup planning and byte formatting
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-877-cleanup-'));
  try {
    const old1 = path.join(tmpDir, 'tool.old.1');
    const old2 = path.join(tmpDir, 'tool.old.2');
    const plan = updater.planBackupCleanup(
      [
        { path: old1, name: 'tool.old.1', type: 'old-binary', mtimeMs: 1000, sizeBytes: 100, isDirectory: false },
        { path: old2, name: 'tool.old.2', type: 'old-binary', mtimeMs: 2000, sizeBytes: 200, isDirectory: false },
      ],
      { keepLatestOld: true }
    );
    assert.equal(plan.kept.length, 1);
    assert.equal(plan.kept[0].path, old2);
    assert.equal(plan.toRemove.length, 1);
    assert.equal(plan.toRemove[0].path, old1);
    assert.equal(updater.formatBytes(1536), '1.5 KB');
  } finally {
    rmTemp(tmpDir);
  }
});

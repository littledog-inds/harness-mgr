// #867: src/backup.js is modularized into cohesive submodules under src/backup/.
// Guardrails: every module stays <= 1,000 lines, every function stays <= 200 lines,
// src/backup.js stays a thin re-export facade preserving all 73 exports, zero circular imports,
// full typecheck/empty-catch/size-ratchet compliance, and cross-platform + lifecycle behavior.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as backupFacade from '../../src/backup.js';
import * as backupIndex from '../../src/backup/index.js';
import { EMPTY_CATCH_AUDITED_FILES } from '../../scripts/lib/empty-catch.mjs';
import { measureSource } from '../../scripts/lib/size-ratchet.mjs';
import { rmTemp } from '../helpers/rm-temp.js';
import { expandTsconfigPattern, typecheckedFiles } from '../helpers/typecheck-coverage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BACKUP_DIR = path.join(REPO_ROOT, 'src', 'backup');
const MODULE_LINE_CAP = 1000;
const FUNCTION_LINE_CAP = 200;

// Exact 73-export surface of src/backup.js before the #867 split.
const BACKUP_EXPORT_HOME = {
  BACKUP_SCHEMA_VERSION: 'constants.js',
  MAX_AUTO_SNAPSHOT_ENTRIES: 'constants.js',
  MAX_FILE_BYTES: 'constants.js',
  MAX_MANIFEST_BYTES: 'constants.js',
  MAX_SKILL_DIR_BYTES: 'constants.js',
  MAX_SNAPSHOTS: 'constants.js',
  MAX_STORE_BYTES: 'constants.js',
  exactFsKey: 'constants.js',
  generateSnapshotId: 'constants.js',
  isBackupTempFileName: 'constants.js',
  isValidSnapshotId: 'constants.js',

  classifyBackupTargetEligibility: 'policy.js',
  classifyLiveBackupPath: 'policy.js',
  classifyPathExclusion: 'policy.js',
  computeBackupScope: 'policy.js',
  computeCompatibleBackupScopes: 'policy.js',
  getAllowedBackupRoots: 'policy.js',
  getBackupStoreDir: 'policy.js',
  isBinaryBuffer: 'policy.js',
  isCapturableLink: 'policy.js',
  isPathInsideOrEqual: 'policy.js',
  isProtectedBackupAuthPath: 'policy.js',
  localCodexHome: 'policy.js',
  remapLegacyConfigEntryPath: 'policy.js',
  resolveBackupConfigDir: 'policy.js',
  resolveBackupPolicy: 'policy.js',

  ensureDefaultBackupStoreMigrated: 'store.js',
  hasExplicitBackupStoreOverride: 'store.js',
  withBackupStoreLock: 'store.js',
  withBackupStoreLockAsync: 'store.js',

  readAndVerifyBlob: 'blobs.js',
  readAndVerifyBlobAsync: 'blobs.js',
  readFileSingleFdForBackup: 'blobs.js',
  writeBlobAtomic: 'blobs.js',
  writeFileAtomicSecure: 'blobs.js',

  loadAllSnapshotsDetailed: 'manifests.js',
  readSnapshotManifestFile: 'manifests.js',
  validateManifestEntry: 'manifests.js',

  createLocalAncestryCheck: 'discovery.js',
  discoverBackupTargets: 'discovery.js',
  discoverBackupTargetsDetailed: 'discovery.js',
  discoverBackupTargetsDetailedAsync: 'discovery.js',

  pruneBackupStore: 'retention.js',
  pruneBackupStoreAsync: 'retention.js',
  pruneBackupStoreUnlocked: 'retention.js',
  pruneBackupStoreUnlockedAsync: 'retention.js',

  createBackupSnapshot: 'snapshot.js',
  createBackupSnapshotUnlocked: 'snapshot.js',
  createPreMutationBackup: 'snapshot.js',

  createBackupSnapshotAsync: 'snapshot-async.js',
  createBackupSnapshotUnlockedAsync: 'snapshot-async.js',
  createPreMutationBackupAsync: 'snapshot-async.js',

  deleteBackupSnapshot: 'queries.js',
  deleteBackupSnapshotAsync: 'queries.js',
  findUndoBackupSnapshot: 'queries.js',
  getBackupSnapshot: 'queries.js',
  getBackupSnapshotAsync: 'queries.js',
  listBackupSnapshots: 'queries.js',
  listBackupSnapshotsAsync: 'queries.js',
  publishDoctorCreation: 'queries.js',
  publishDotfilesCreations: 'queries.js',
  readBackupEntryBytes: 'queries.js',
  resolveBackupSnapshotRef: 'queries.js',
  setBackupSnapshotPinned: 'queries.js',
  setBackupSnapshotPinnedAsync: 'queries.js',
  tryWithBackupStoreLock: 'queries.js',

  diffBackupSnapshot: 'diff.js',
  diffBackupSnapshotAsync: 'diff.js',

  restoreBackupSnapshot: 'restore.js',
  restoreBackupSnapshotAsync: 'restore.js',

  exportBackupSnapshot: 'export.js',
  exportBackupSnapshotAsync: 'export.js',
  importBackupSnapshot: 'export.js',
};

const EXPECTED_BACKUP_EXPORTS = Object.keys(BACKUP_EXPORT_HOME).sort();

function listBackupSubmodules() {
  return fs
    .readdirSync(BACKUP_DIR, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.js'))
    .map((e) => e.name)
    .sort();
}

function readRel(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

function relativeStaticSpecifiers(src) {
  return [...src.matchAll(/^\s*(?:import|export)\b[^;]*?(['"])(\.{1,2}\/[^'"]+)\1\s*;/gm)].map((m) => m[2]);
}

function findImportCycles(files) {
  const fileSet = new Set(files);
  const graph = new Map();
  for (const rel of files) {
    const abs = path.join(REPO_ROOT, rel);
    const deps = new Set();
    for (const spec of relativeStaticSpecifiers(readRel(rel))) {
      const target = path.relative(REPO_ROOT, path.resolve(path.dirname(abs), spec)).replace(/\\/g, '/');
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

test('#867: src/backup.js is a thin facade preserving all 73 exports with identical references', async () => {
  assert.equal(EXPECTED_BACKUP_EXPORTS.length, 73);
  assert.deepEqual(Object.keys(backupFacade).sort(), EXPECTED_BACKUP_EXPORTS);
  assert.deepEqual(Object.keys(backupIndex).sort(), EXPECTED_BACKUP_EXPORTS);

  const facadeSrc = readRel('src/backup.js');
  assert.ok(facadeSrc.split('\n').length <= 120, 'facade stays thin');
  const code = facadeSrc.replace(/^\s*\/\/.*$/gm, '').trim();
  const stripped = code.replace(/export\s*\{[^}]*\}\s*from\s*'[^']+';/g, '').trim();
  assert.equal(stripped, '', `facade must hold only re-exports, found:\n${stripped}`);
  assert.doesNotMatch(code, /\b(?:function|class|const|let|var|import)\b/);

  for (const [name, file] of Object.entries(BACKUP_EXPORT_HOME)) {
    const mod = await import(`../../src/backup/${file}`);
    assert.ok(name in mod, `src/backup/${file} must export ${name}`);
    assert.strictEqual(backupFacade[name], mod[name], `backup.${name} must match src/backup/${file}`);
    assert.strictEqual(backupIndex[name], mod[name], `backup/index.${name} must match src/backup/${file}`);
  }
});

test('#867: every src/backup/ module and src/backup.js stays <= 1,000 LOC (functions <= 200 LOC) with zero circular imports', () => {
  const submodules = listBackupSubmodules();
  assert.ok(submodules.length >= 10, `expected cohesive src/backup/ modules, found ${submodules.length}`);
  const allRelFiles = ['src/backup.js', ...submodules.map((name) => `src/backup/${name}`)];

  for (const rel of allRelFiles) {
    const src = readRel(rel);
    const rawLines = src.split('\n').length;
    assert.ok(rawLines <= MODULE_LINE_CAP, `${rel} has ${rawLines} raw lines (cap ${MODULE_LINE_CAP})`);
    const metrics = measureSource(src);
    assert.ok(metrics.lines <= MODULE_LINE_CAP, `${rel} has ${metrics.lines} ratchet lines (cap ${MODULE_LINE_CAP})`);
    for (const fn of metrics.functions) {
      assert.ok(fn.lines <= FUNCTION_LINE_CAP, `${rel}::${fn.name} has ${fn.lines} lines (cap ${FUNCTION_LINE_CAP})`);
    }
  }

  for (const name of submodules) {
    const rel = `src/backup/${name}`;
    for (const spec of relativeStaticSpecifiers(readRel(rel))) {
      const target = path.resolve(BACKUP_DIR, spec);
      assert.notEqual(target, path.join(REPO_ROOT, 'src', 'backup.js'), `${rel} must not import facade src/backup.js`);
    }
  }

  assert.deepEqual(findImportCycles(allRelFiles), []);
});

test('#867: typecheck coverage, empty-catch audit list, and size-ratchet cleanliness cover src/backup/', () => {
  const tcConfig = JSON.parse(readRel('jsconfig.typecheck.json'));
  const checked = typecheckedFiles(REPO_ROOT, tcConfig);
  const allRelFiles = ['src/backup.js', ...listBackupSubmodules().map((n) => `src/backup/${n}`)];
  for (const rel of allRelFiles) {
    assert.ok(checked.has(rel), `jsconfig.typecheck.json must include ${rel}`);
    assert.ok(EMPTY_CATCH_AUDITED_FILES.includes(rel), `EMPTY_CATCH_AUDITED_FILES must include ${rel}`);
  }
  for (const rel of tcConfig.include) {
    assert.ok(expandTsconfigPattern(REPO_ROOT, rel).length > 0, `jsconfig.typecheck.json includes missing pattern ${rel}`);
  }

  const ratchet = JSON.parse(readRel('.size-ratchet.json'));
  const fileOffenders = Object.keys(ratchet.files).filter((k) => k === 'src/backup.js' || k.startsWith('src/backup/'));
  const fnOffenders = Object.keys(ratchet.functions).filter((k) => k.startsWith('src/backup.js::') || k.startsWith('src/backup/'));
  assert.deepEqual(fileOffenders, [], 'no backup file should exceed the 1000-LOC size ratchet');
  assert.deepEqual(fnOffenders, [], 'no backup function should exceed the 200-LOC size ratchet');
});

test('#867: cross-platform path guards, auth exclusions, UNC rejection, and scope hashing remain intact', () => {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-867-policy-'));
  const root = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(rawRoot) : fs.realpathSync(rawRoot);
  try {
    const homeDir = path.join(root, 'home');
    const configDir = path.join(root, 'config', 'harness-mgr');
    const storeDir = path.join(configDir, 'backups');
    const allowedDir = path.join(homeDir, '.claude');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });

    const validCfg = path.join(allowedDir, 'settings.json');
    fs.writeFileSync(validCfg, '{"ok":true}\n', 'utf8');
    const authFile = path.join(homeDir, '.ssh', 'id_ed25519');
    fs.mkdirSync(path.dirname(authFile), { recursive: true });
    fs.writeFileSync(authFile, 'secret', 'utf8');

    assert.equal(backupFacade.isValidSnapshotId('20261216T120000Z-abcd1234'), true);
    assert.equal(backupFacade.isValidSnapshotId('../escape'), false);
    assert.equal(backupFacade.isProtectedBackupAuthPath(authFile), true);
    assert.equal(backupFacade.isProtectedBackupAuthPath(validCfg), false);

    // UNC and WSL network shares are rejected without touching the network
    assert.equal(
      backupFacade.classifyBackupTargetEligibility('\\\\server\\share\\settings.json', { homeDir, configDir }).reason,
      'outside-root'
    );
    assert.equal(
      backupFacade.classifyBackupTargetEligibility('\\\\wsl$\\Ubuntu\\home\\user\\.claude\\settings.json', { homeDir, configDir }).reason,
      'outside-root'
    );

    const okElig = backupFacade.classifyBackupTargetEligibility(validCfg, { homeDir, configDir, storeDir });
    assert.equal(okElig.eligible, true);

    const authElig = backupFacade.classifyBackupTargetEligibility(authFile, { homeDir, configDir, storeDir });
    assert.equal(authElig.eligible, false);
    assert.equal(authElig.reason, 'protected-auth');

    const scope1 = backupFacade.computeBackupScope({ homeDir, configDir });
    const scope2 = backupFacade.computeBackupScope({ homeDir, configDir, xdgConfigHome: path.join(homeDir, '.config') });
    assert.equal(scope1, scope2);
    assert.equal(scope1.length, 16);

    const key = backupFacade.exactFsKey(`${validCfg}/`);
    assert.equal(key.endsWith('/') || key.endsWith('\\'), false);
  } finally {
    rmTemp(rawRoot);
  }
});

test('#867: full sync and async backup/diff/restore/export/import/pin/prune/delete lifecycle through facade', async (t) => {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-867-lifecycle-'));
  t.after(() => rmTemp(rawRoot));
  const root = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(rawRoot) : fs.realpathSync(rawRoot);
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'config', 'harness-mgr');
  const claudeDir = path.join(homeDir, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });

  const cfgPath = path.join(claudeDir, 'CLAUDE.md');
  fs.writeFileSync(cfgPath, '# Original Rules\n', 'utf8');
  const opts = { homeDir, configDir, targets: [cfgPath], nowMs: Date.UTC(2026, 11, 16, 12, 0, 0) };

  // 1. Sync create -> list -> get -> diff -> pin
  const snapSync = backupFacade.createBackupSnapshot({ ...opts, note: 'sync-1' });
  assert.equal(snapSync.ok, true);
  const id1 = snapSync.snapshot.id;

  const listed = backupFacade.listBackupSnapshots({ homeDir, configDir });
  assert.equal(listed.ok, true);
  assert.equal(listed.snapshots.length, 1);
  assert.equal(backupFacade.getBackupSnapshot(id1, { homeDir, configDir }).snapshot.id, id1);

  fs.writeFileSync(cfgPath, '# Modified Rules\n', 'utf8');
  const diff1 = backupFacade.diffBackupSnapshot(id1, undefined, { homeDir, configDir });
  assert.equal(diff1.ok, true);
  assert.equal(diff1.files[0].status, 'modified');

  // 2. Async create -> dry-run restore -> live async restore -> verify content
  const snapAsync = await backupFacade.createBackupSnapshotAsync({
    ...opts,
    nowMs: Date.UTC(2026, 11, 16, 12, 1, 0),
    note: 'async-2',
  });
  assert.equal(snapAsync.ok, true);
  const id2 = snapAsync.snapshot.id;

  const dryRestore = await backupFacade.restoreBackupSnapshotAsync(id1, { homeDir, configDir, dryRun: true });
  assert.equal(dryRestore.ok, true);
  assert.equal(dryRestore.dryRun, true);
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), '# Modified Rules\n');

  const liveRestore = await backupFacade.restoreBackupSnapshotAsync(id1, { homeDir, configDir });
  assert.equal(liveRestore.ok, true);
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), '# Original Rules\n');

  // 3. Export (redacted & unredacted) + Import (rejects redacted, accepts unredacted)
  const redactedDir = path.join(root, 'export-redacted');
  const expRedacted = await backupFacade.exportBackupSnapshotAsync(id1, redactedDir, { homeDir, configDir, redact: true });
  assert.equal(expRedacted.ok, true);
  const impRedacted = backupFacade.importBackupSnapshot(redactedDir, { homeDir, configDir });
  assert.equal(impRedacted.ok, false);
  assert.equal(impRedacted.code, 'EREDACTED');

  const plainDir = path.join(root, 'export-plain');
  const expPlain = backupFacade.exportBackupSnapshot(id2, plainDir, { homeDir, configDir, redact: false });
  assert.equal(expPlain.ok, true);
  const impPlain = backupFacade.importBackupSnapshot(plainDir, { homeDir, configDir });
  assert.equal(impPlain.ok, true);
  assert.equal(impPlain.imported.length, 1);

  // 4. Pin -> Prune -> Delete
  const pinRes = await backupFacade.setBackupSnapshotPinnedAsync(id1, true, { homeDir, configDir });
  assert.equal(pinRes.ok, true);
  const pruneRes = await backupFacade.pruneBackupStoreAsync({ homeDir, configDir, includeManual: true, maxSnapshots: 1 });
  assert.equal(pruneRes.ok, true);
  assert.equal(backupFacade.getBackupSnapshot(id1, { homeDir, configDir }).ok, true);

  await backupFacade.setBackupSnapshotPinnedAsync(id1, false, { homeDir, configDir });
  const delRes = await backupFacade.deleteBackupSnapshotAsync(id1, { homeDir, configDir });
  assert.equal(delRes.ok, true);
});

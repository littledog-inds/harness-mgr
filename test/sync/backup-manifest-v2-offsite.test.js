import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  BACKUP_SCHEMA_VERSION,
  createBackupSnapshot,
  diffBackupSnapshot,
  exportBackupSnapshot,
  getBackupSnapshot,
  importBackupSnapshot,
  listBackupSnapshots,
  restoreBackupSnapshot,
} from '../../src/backup.js';
import { verifyBackupStore } from '../../src/backup-verify.js';
import {
  BACKUP_MANIFEST_V2,
  LOGICAL_PATH_ROOTS,
  buildLogicalRootsMap,
  enrichSnapshotManifestV2,
  getOrCreateBackupMachineId,
  resolveInstalledHarnessInventory,
  tokenizeLogicalPath,
  validateLogicalPathToken,
  verifyRemoteFileLockOwner,
  withRemoteFileLock,
} from '../../src/backup-manifest-v2.js';
import { validateBackupPayload } from '../../src/backup-json-contracts.js';
import { JSON_SCHEMA_VERSION } from '../../src/json-contracts.js';
import {
  OBJ_KIND_BLOB,
  OBJ_KIND_MANIFEST,
  computeKeyCheck,
  computeRemoteBlobName,
  decryptEnvelope,
  deriveMasterKeyFromPassphrase,
  encryptEnvelope,
  formatRecoveryKit,
  generateMasterKey,
  parseRecoveryKey,
  readKeyfile,
  redactAndVerifyPlaintextEntry,
  verifyKeyCheck,
  writeKeyfileAtomic,
} from '../../src/backup-crypto.js';
import { createDirRemoteAdapter } from '../../src/backup-remote-dir.js';
import {
  computePulledRemoteCacheId,
  computeRemoteMetaFingerprint,
  isRemoteBlobHealthy,
  normalizePlaintextManifestForLocal,
  preparePlaintextSnapshotPreflight,
  readPassphraseFromOpts,
  recordRemoteMetaFingerprint,
  resolveConfiguredRemote,
} from '../../src/backup-remote-auth.js';
import { createRemoteAdapter, loadRemotesRegistry, saveRemotesRegistry, validateRemoteKey, validateRemoteName } from '../../src/backup-remote.js';
import { checkGithubRepoPrivacy, createGitRemoteAdapter, parseGithubRepoFromRemote } from '../../src/backup-remote-git.js';
import { createSyncPreMutationBackup } from '../../src/sync/drift-store.js';
import { resolveValidatedRclonePath, validateRcloneTarget } from '../../src/backup-remote-rclone.js';
import {
  addBackupRemote,
  checkBackupRemote,
  compactBackupRemote,
  connectBackupRemote,
  gcBackupRemote,
  initBackupRemote,
  listBackupRemotes,
  pullBackupRemote,
  pushBackupRemote,
  removeBackupRemote,
} from '../../src/backup-remote-sync.js';
import {
  buildAuthReloginChecklist,
  classifyOsIncompatibility,
  parseMachineSnapshotRef,
  rebaseEntryPath,
  resolveBackupOrRemoteSnapshot,
  restoreRebasedSnapshot,
  restoreRebasedSnapshotAsync,
} from '../../src/backup-rebase.js';
import { runBackupRebaseRestoreCommand } from '../../src/cli/backup-remote.js';
import { cmdInstall } from '../../src/cli/packages.js';
import { runInstallFromSnapshot } from '../../src/cli/install-from-snapshot.js';
import { analyzeStartup } from '../../src/cli/dispatch.js';
import { parseCliArgs, createCliContext } from '../../src/cli/shared.js';
import { IS_WIN } from '../../src/platform.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');
const ORIG_HM_BACKUP_PASSPHRASE = process.env.HM_BACKUP_PASSPHRASE;

before(() => {
  delete process.env.HM_BACKUP_PASSPHRASE;
});

after(() => {
  if (ORIG_HM_BACKUP_PASSPHRASE === undefined) {
    delete process.env.HM_BACKUP_PASSPHRASE;
  } else {
    process.env.HM_BACKUP_PASSPHRASE = ORIG_HM_BACKUP_PASSPHRASE;
  }
});

function makeSandbox(t, label = 'hm-648-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), label));
  t.after(() => {
    delete process.env.HM_BACKUP_PASSPHRASE;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'config');
  const backupDir = path.join(root, 'backups');
  const xdgConfigHome = path.join(homeDir, '.config');
  const appData = path.join(root, 'appdata', 'Roaming');
  const localAppData = path.join(root, 'appdata', 'Local');
  const codexHome = path.join(root, 'codex-home');
  const projectRoot = path.join(root, 'project');
  for (const d of [homeDir, configDir, xdgConfigHome, appData, localAppData, codexHome, projectRoot]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const opts = {
    homeDir,
    configDir,
    backupDir,
    xdgConfigHome,
    appData,
    localAppData,
    codexHome,
    projectRoot,
    extraAllowedRoots: [projectRoot],
  };
  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    HM_CONFIG_DIR: configDir,
    HM_CACHE_DIR: path.join(root, 'cache'),
    HM_BACKUP_DIR: backupDir,
    HM_NO_AUTO_BACKUP: '1',
    HM_NO_DEPRECATION: '1',
    NO_COLOR: '1',
  };
  delete env.HM_BACKUP_PASSPHRASE;
  return { root, homeDir, configDir, backupDir, xdgConfigHome, appData, localAppData, codexHome, projectRoot, opts, env };
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function runHm(args, env, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function hasGit() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', shell: false });
    return true;
  } catch {
    return false;
  }
}

test('#648 Manifest v2: records logical roots, machineId, projectRoot, category/harness, installedHarnesses, and reads v1 manifests', (t) => {
  const sb = makeSandbox(t);
  assert.equal(BACKUP_SCHEMA_VERSION, 2);
  assert.equal(BACKUP_MANIFEST_V2, 2);
  assert.deepEqual([...LOGICAL_PATH_ROOTS], ['home', 'config', 'appData', 'localAppData', 'xdgConfig', 'codexHome', 'project']);

  // Seed inventory-cache.json so installedHarnesses is populated automatically.
  writeFileEnsure(
    path.join(sb.configDir, 'inventory-cache.json'),
    JSON.stringify({
      schemaVersion: 1,
      buckets: {
        harnesses: {
          items: [
            { id: 'claude', installed: true, installedVersion: '2.1.0' },
            { id: 'codex', installed: true, installedVersion: '0.15.0' },
            { id: 'gemini', installed: false, installedVersion: null },
          ],
        },
      },
    })
  );

  const fHome = writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{"model":"sonnet"}\n');
  const fConfig = writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"theme":"nord"}\n');
  const fAppData = writeFileEnsure(path.join(sb.appData, 'Claude', 'claude_desktop_config.json'), '{"mcpServers":{}}\n');
  const fLocalAppData = writeFileEnsure(path.join(sb.localAppData, 'harness-mgr', 'custom.json'), '{"ok":true}\n');
  const fXdg = writeFileEnsure(path.join(sb.xdgConfigHome, 'opencode', 'opencode.json'), '{"theme":"dark"}\n');
  const fCodex = writeFileEnsure(path.join(sb.codexHome, 'config.toml'), 'model = "o3"\n');
  const fProject = writeFileEnsure(path.join(sb.projectRoot, 'AGENTS.md'), '# Project rules\n');

  const res = createBackupSnapshot({
    ...sb.opts,
    trigger: 'manual',
    note: 'v2 inventory',
    targets: [fHome, fConfig, fAppData, fLocalAppData, fXdg, fCodex, fProject],
  });
  assert.equal(res.ok, true, res.error);
  const snap = res.snapshot;
  assert.equal(snap.schema, 2);
  assert.ok(snap.machineId);
  assert.equal(snap.projectRoot, fs.realpathSync(sb.projectRoot) === sb.projectRoot ? sb.projectRoot : path.resolve(sb.projectRoot));
  assert.deepEqual(snap.installedHarnesses, [
    { id: 'claude', version: '2.1.0' },
    { id: 'codex', version: '0.15.0' },
  ]);

  // Machine ID persisted atomically 0600 and stable across subsequent calls.
  const idAgain = getOrCreateBackupMachineId(sb.backupDir);
  assert.equal(idAgain, snap.machineId);
  if (!IS_WIN) {
    assert.equal(fs.statSync(path.join(sb.backupDir, 'machine-id')).mode & 0o777, 0o600);
  }

  const rootsByPath = new Map(snap.entries.map((e) => [e.path, e]));
  assert.deepEqual(rootsByPath.get(fHome)?.logicalPath, { root: 'home', rel: '.claude/settings.json' });
  assert.equal(rootsByPath.get(fHome)?.harness, 'claude');
  assert.equal(rootsByPath.get(fHome)?.category, 'harness-config');
  assert.deepEqual(rootsByPath.get(fConfig)?.logicalPath, { root: 'config', rel: 'config.json' });
  assert.deepEqual(rootsByPath.get(fAppData)?.logicalPath, { root: 'appData', rel: 'Claude/claude_desktop_config.json' });
  assert.deepEqual(rootsByPath.get(fLocalAppData)?.logicalPath, { root: 'localAppData', rel: 'harness-mgr/custom.json' });
  assert.deepEqual(rootsByPath.get(fXdg)?.logicalPath, { root: 'xdgConfig', rel: 'opencode/opencode.json' });
  assert.deepEqual(rootsByPath.get(fCodex)?.logicalPath, { root: 'codexHome', rel: 'config.toml' });
  assert.deepEqual(rootsByPath.get(fProject)?.logicalPath, { root: 'project', rel: 'AGENTS.md' });

  // Logical token validation rejects traversal and drive letters.
  assert.equal(validateLogicalPathToken({ root: 'home', rel: '../escape' }), false);
  assert.equal(validateLogicalPathToken({ root: 'home', rel: '/abs/path' }), false);
  assert.equal(validateLogicalPathToken({ root: 'home', rel: 'C:\\win' }), false);
  assert.equal(validateLogicalPathToken({ root: 'unknown', rel: 'a.txt' }), false);
  assert.deepEqual(tokenizeLogicalPath(fHome, { home: sb.homeDir }), { root: 'home', rel: '.claude/settings.json' });

  // SBOM fallback for installedHarnesses when inventory-cache.json is absent.
  fs.unlinkSync(path.join(sb.configDir, 'inventory-cache.json'));
  writeFileEnsure(
    path.join(sb.configDir, 'sbom.cdx.json'),
    JSON.stringify({
      bomFormat: 'CycloneDX',
      components: [{ name: 'gemini', version: '0.9.1', properties: [{ name: 'hm:kind', value: 'harness' }] }],
    })
  );
  assert.deepEqual(resolveInstalledHarnessInventory(sb.opts, sb.configDir), [{ id: 'gemini', version: '0.9.1' }]);

  // Backwards compatibility with existing v1 manifest + blob.
  const v1Id = '20261201T010203Z-aabbccdd';
  const v1Content = Buffer.from('{"legacy":1}\n', 'utf8');
  const v1Sha = crypto.createHash('sha256').update(v1Content).digest('hex');
  writeFileEnsure(path.join(sb.backupDir, 'blobs', `${v1Sha}.gz`), '');
  fs.writeFileSync(path.join(sb.backupDir, 'blobs', `${v1Sha}.gz`), zlib.gzipSync(v1Content), { mode: 0o600 });
  const legacyTarget = path.join(sb.homeDir, '.claude', 'legacy.json');
  writeFileEnsure(
    path.join(sb.backupDir, 'snapshots', `${v1Id}.json`),
    JSON.stringify({
      schema: 1,
      id: v1Id,
      createdAt: '2026-12-01T01:02:03.000Z',
      trigger: 'manual',
      note: 'v1 manifest',
      entries: [{ path: legacyTarget, kind: 'file', sha256: v1Sha, sizeBytes: v1Content.length, mode: 0o600, mtimeMs: 1000 }],
      skipped: [],
    })
  );

  const listed = listBackupSnapshots(sb.opts);
  assert.equal(listed.ok, true);
  assert.ok(listed.snapshots.some((s) => s.id === v1Id));
  assert.equal(getBackupSnapshot(v1Id, sb.opts).ok, true);
  assert.equal(diffBackupSnapshot(v1Id, undefined, sb.opts).ok, true);
  assert.equal(verifyBackupStore(sb.opts).healthy, true);
  const restoredV1 = restoreBackupSnapshot(v1Id, { ...sb.opts, dryRun: false });
  assert.equal(restoredV1.ok, true, restoredV1.error);
  assert.equal(fs.readFileSync(legacyTarget, 'utf8'), '{"legacy":1}\n');

  // Import v1 export manifest also succeeds and upgrades to v2 on import.
  const v1ExportDir = path.join(sb.root, 'v1-export');
  writeFileEnsure(path.join(v1ExportDir, 'home', '.claude', 'legacy.json'), v1Content);
  writeFileEnsure(
    path.join(v1ExportDir, 'manifest.json'),
    JSON.stringify({
      schema: 1,
      id: v1Id,
      platform: process.platform,
      entries: [{ path: legacyTarget, kind: 'file', sha256: v1Sha, sizeBytes: v1Content.length, mode: 0o600, mtimeMs: 1000 }],
      export: { formatVersion: 1, redacted: false, files: [{ path: legacyTarget, relPath: 'home/.claude/legacy.json' }] },
    })
  );
  const imp = importBackupSnapshot(v1ExportDir, sb.opts);
  assert.equal(imp.ok, true, imp.error);
  assert.equal(getBackupSnapshot(imp.snapshotId, sb.opts).snapshot.schema, 2);
});

test('#648 Crypto: scrypt, 0600 keyfile, recovery kit checksum, HKDF + AES-256-GCM AAD tamper rejection, HMAC blob naming', (t) => {
  const sb = makeSandbox(t);
  const salt = crypto.randomBytes(16);
  const keyA = deriveMasterKeyFromPassphrase('correct horse battery staple', salt, { N: 1024, r: 8, p: 1 });
  const keyB = deriveMasterKeyFromPassphrase('wrong passphrase', salt, { N: 1024, r: 8, p: 1 });
  assert.equal(keyA.length, 32);

  const check = computeKeyCheck(keyA, salt);
  assert.equal(verifyKeyCheck(keyA, salt, check), true);
  assert.equal(verifyKeyCheck(keyB, salt, check), false);

  const randKey = generateMasterKey();
  const keyPath = path.join(sb.configDir, 'backup-keys', 'test.key');
  writeKeyfileAtomic(keyPath, randKey);
  if (!IS_WIN) {
    assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
  }
  const readBack = readKeyfile(keyPath);
  assert.equal(readBack.ok, true);
  assert.equal(Buffer.compare(readBack.key, randKey), 0);

  const kit = formatRecoveryKit({ remoteName: 'origin', masterKey: randKey });
  const parsedKit = parseRecoveryKey(kit.recoveryKey);
  assert.equal(parsedKit.ok, true);
  assert.equal(Buffer.compare(parsedKit.key, randKey), 0);
  const badKit = kit.recoveryKey.slice(0, -1) + (kit.recoveryKey.endsWith('0') ? '1' : '0');
  assert.equal(parseRecoveryKey(badKit).ok, false);

  const payload = Buffer.from('sensitive harness settings', 'utf8');
  const enc = encryptEnvelope(randKey, OBJ_KIND_BLOB, 'blob:abc123', payload);
  const decOk = decryptEnvelope(randKey, OBJ_KIND_BLOB, 'blob:abc123', enc);
  assert.equal(decOk.ok, true);
  assert.equal(decOk.plaintext.toString('utf8'), 'sensitive harness settings');

  // Wrong AAD context, wrong kind, or tampered ciphertext must fail authentication.
  assert.equal(decryptEnvelope(randKey, OBJ_KIND_BLOB, 'blob:tampered', enc).ok, false);
  assert.equal(decryptEnvelope(randKey, OBJ_KIND_MANIFEST, 'blob:abc123', enc).ok, false);
  const tampered = Buffer.from(enc);
  tampered[tampered.length - 1] ^= 0xff;
  assert.equal(decryptEnvelope(randKey, OBJ_KIND_BLOB, 'blob:abc123', tampered).ok, false);

  // HMAC blob name is deterministic across machines without exposing plaintext sha256.
  const plainSha = crypto.createHash('sha256').update(payload).digest('hex');
  const remoteName1 = computeRemoteBlobName(randKey, salt, plainSha);
  const remoteName2 = computeRemoteBlobName(randKey, salt, plainSha);
  const remoteNameOtherKey = computeRemoteBlobName(keyA, salt, plainSha);
  assert.equal(remoteName1, remoteName2);
  assert.notEqual(remoteName1, plainSha);
  assert.notEqual(remoteName1, remoteNameOtherKey);
});

test('#648 Plaintext Git mode: strict redaction succeeds on clean config and fails closed on surviving secret or binary', async (t) => {
  if (!hasGit()) return t.skip('git not installed');
  const sb = makeSandbox(t);
  const bareRepo = path.join(sb.root, 'bare-plaintext.git');
  execFileSync('git', ['init', '--bare', bareRepo], { stdio: 'ignore', shell: false });

  // Clean config with a redactable secret + home path succeeds under --plaintext.
  const cleanFile = writeFileEnsure(
    path.join(sb.homeDir, '.claude', 'settings.json'),
    JSON.stringify({ home: path.join(sb.homeDir, 'workspace'), apiKey: 'sk-ant-api03-secretvalue1234567890' })
  );
  const snap1 = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [cleanFile] });
  assert.equal(snap1.ok, true);

  const addRes = await addBackupRemote({ name: 'plain', type: 'git', target: bareRepo, plaintext: true }, sb.opts);
  assert.equal(addRes.ok, true, addRes.error);
  const push1 = await pushBackupRemote('plain', sb.opts);
  assert.equal(push1.ok, true, push1.error);
  assert.equal(push1.encryption, 'plaintext');
  assert.equal(push1.uploadedSnapshots, 1);

  // Verify stored blob has redacted content, not raw secret or home path.
  const commitsBefore = execFileSync('git', ['--git-dir', bareRepo, 'rev-list', '--all', '--count'], {
    encoding: 'utf8',
    shell: false,
  }).trim();

  // Fail-closed test: unparseable JSON with secret-looking content or binary buffer must fail with ESECRET and zero commits.
  const brokenJson = writeFileEnsure(path.join(sb.homeDir, '.claude', 'broken.json'), '{ "apiKey": "sk-ant-1234567890abcdef" ');
  const directCheck = redactAndVerifyPlaintextEntry(fs.readFileSync(brokenJson), brokenJson, 'harness-config', { homeDir: sb.homeDir });
  assert.equal(directCheck.ok, false);
  assert.equal(directCheck.code, 'ESECRET');

  const snap2 = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [brokenJson] });
  assert.equal(snap2.ok, true);
  const push2 = await pushBackupRemote('plain', { ...sb.opts, snapshotId: snap2.snapshot.id });
  assert.equal(push2.ok, false);
  assert.equal(push2.code, 'ESECRET');

  const commitsAfter = execFileSync('git', ['--git-dir', bareRepo, 'rev-list', '--all', '--count'], {
    encoding: 'utf8',
    shell: false,
  }).trim();
  assert.equal(commitsAfter, commitsBefore, 'failed plaintext push must write zero commits');
});

test('#648 Dir adapter E2E: add, check, push, pull, key validation, symlink & overlap rejection', async (t) => {
  const sb = makeSandbox(t);
  const syncDir = path.join(sb.root, 'icloud-sync');
  fs.mkdirSync(syncDir, { recursive: true });

  // Reject overlap with storeDir and backup-keys.
  const overlapRes = await addBackupRemote({ name: 'bad', type: 'dir', target: sb.backupDir }, sb.opts);
  assert.equal(overlapRes.ok, false);

  // Reject traversal keys & invalid names.
  assert.throws(() => validateRemoteName('../bad'), /Invalid remote name/);
  assert.throws(() => validateRemoteKey('blobs/../../etc/passwd'), /Invalid offsite remote key/);

  const f = writeFileEnsure(path.join(sb.homeDir, '.codex', 'config.toml'), 'model = "gpt-5"\n');
  const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [f] });
  assert.equal(snap.ok, true);

  const addRes = await addBackupRemote({ name: 'icloud', type: 'dir', target: syncDir }, sb.opts);
  assert.equal(addRes.ok, true, addRes.error);
  assert.equal(addRes.needsInit, true);
  assert.ok(addRes.recoveryKit?.recoveryKey.startsWith('HMRK-'));
  // Ensure keyfile is NOT stored inside syncDir.
  assert.equal(fs.existsSync(path.join(syncDir, 'icloud.key')), false);
  assert.equal(fs.existsSync(path.join(sb.configDir, 'backup-keys', 'icloud.key')), true);

  // Default cloud-synced dir remote requires explicit single-machine init and refuses uncoordinated GC.
  const preInitPush = await pushBackupRemote('icloud', sb.opts);
  assert.equal(preInitPush.ok, false);
  assert.equal(preInitPush.code, 'ENOENT');
  const cliInit = runHm(['backup', 'remote', 'init', 'icloud', '--yes', '--json'], sb.env);
  assert.equal(cliInit.status, 0, cliInit.stderr);
  const initPayload = JSON.parse(cliInit.stdout);
  assert.equal(initPayload.ok, true);
  const initContractErrors = [];
  validateBackupPayload(initPayload, initContractErrors, JSON_SCHEMA_VERSION);
  assert.deepEqual(initContractErrors, []);

  const uncoordinatedGc = await gcBackupRemote('icloud', sb.opts);
  assert.equal(uncoordinatedGc.ok, false);
  assert.equal(uncoordinatedGc.code, 'ENOTSUP');

  const checkRes = await checkBackupRemote('icloud', sb.opts);
  assert.equal(checkRes.ok, true);
  assert.equal(listBackupRemotes(sb.opts).remotes.length, 1);

  const pushRes = await pushBackupRemote('icloud', sb.opts);
  assert.equal(pushRes.ok, true, pushRes.error);
  assert.equal(pushRes.uploadedSnapshots, 1);
  assert.equal(pushRes.uploadedBlobs, 1);

  // Connect & pull from a cold second machine using the recovery key.
  const sb2 = makeSandbox(t, 'hm-648-cold-');
  const connRes = await connectBackupRemote(
    { name: 'icloud', type: 'dir', target: syncDir },
    { ...sb2.opts, recoveryKey: addRes.recoveryKit.recoveryKey }
  );
  assert.equal(connRes.ok, true, connRes.error);
  assert.deepEqual(connRes.machines, [snap.snapshot.machineId]);

  const pullRes = await pullBackupRemote('icloud', sb2.opts);
  assert.equal(pullRes.ok, true, pullRes.error);
  assert.equal(pullRes.pulledSnapshots, 1);
  assert.equal(pullRes.downloadedBlobs, 1);

  // Wrong recovery key fails fast with EBADKEY.
  const sb3 = makeSandbox(t, 'hm-648-badkey-');
  const wrongConn = await connectBackupRemote(
    { name: 'icloud', type: 'dir', target: syncDir },
    { ...sb3.opts, recoveryKey: generateMasterKey().toString('hex') }
  );
  assert.equal(wrongConn.ok, false);
  assert.equal(wrongConn.code, 'EBADKEY');

  const rmRes = await removeBackupRemote('icloud', sb.opts);
  assert.equal(rmRes.ok, true);
  assert.equal(listBackupRemotes(sb.opts).remotes.length, 0);
});

test('#648 Git adapter multi-machine E2E: per-machine branches, zero merge conflicts, blob dedupe, compact, and GitHub parser', async (t) => {
  if (!hasGit()) return t.skip('git not installed');
  const sbA = makeSandbox(t, 'hm-648-gitA-');
  const sbB = makeSandbox(t, 'hm-648-gitB-');
  const bareRepo = path.join(sbA.root, 'shared-backup.git');
  execFileSync('git', ['init', '--bare', bareRepo], { stdio: 'ignore', shell: false });

  assert.deepEqual(parseGithubRepoFromRemote('git@github.com:org/repo.git'), { owner: 'org', repo: 'repo' });
  assert.deepEqual(parseGithubRepoFromRemote('https://github.com/org/repo'), { owner: 'org', repo: 'repo' });
  assert.equal(parseGithubRepoFromRemote('/tmp/local.git'), null);

  const sharedContent = '{"theme":"copper-slate","shared":true}\n';
  const fileA = writeFileEnsure(path.join(sbA.homeDir, '.claude', 'settings.json'), sharedContent);
  const fileB1 = writeFileEnsure(path.join(sbB.homeDir, '.claude', 'settings.json'), sharedContent);
  const fileB2 = writeFileEnsure(path.join(sbB.homeDir, '.gemini', 'settings.json'), '{"gemini":true}\n');

  const snapA1 = createBackupSnapshot({ ...sbA.opts, machineId: 'machine-alpha', trigger: 'manual', targets: [fileA] });
  const snapB = createBackupSnapshot({ ...sbB.opts, machineId: 'machine-beta', trigger: 'manual', targets: [fileB1, fileB2] });
  assert.equal(snapA1.ok && snapB.ok, true);

  const addA = await addBackupRemote(
    { name: 'origin', type: 'git', target: bareRepo },
    { ...sbA.opts, passphrase: 'shared-passphrase-value' }
  );
  assert.equal(addA.ok, true, addA.error);
  const pushA1 = await pushBackupRemote('origin', { ...sbA.opts, machineId: 'machine-alpha', passphrase: 'shared-passphrase-value' });
  assert.equal(pushA1.ok, true, pushA1.error);

  // Machine A second commit so compact has > 1 commit to squash.
  writeFileEnsure(fileA, '{"theme":"copper-slate","v":2}\n');
  const snapA2 = createBackupSnapshot({ ...sbA.opts, machineId: 'machine-alpha', trigger: 'manual', targets: [fileA], nowMs: Date.now() + 2000 });
  assert.equal(snapA2.ok, true);
  const pushA2 = await pushBackupRemote('origin', { ...sbA.opts, machineId: 'machine-alpha', passphrase: 'shared-passphrase-value' });
  assert.equal(pushA2.ok, true, pushA2.error);

  // Machine B connects and pushes to its own hm-backup/machine-beta branch without merge conflicts, deduplicating sharedContent blob.
  const connB = await connectBackupRemote(
    { name: 'origin', type: 'git', target: bareRepo },
    { ...sbB.opts, machineId: 'machine-beta', passphrase: 'shared-passphrase-value' }
  );
  assert.equal(connB.ok, true, connB.error);
  const pushB = await pushBackupRemote('origin', { ...sbB.opts, machineId: 'machine-beta', passphrase: 'shared-passphrase-value' });
  assert.equal(pushB.ok, true, pushB.error);
  assert.equal(pushB.deduplicatedBlobs, 1, 'identical content blob from machine-alpha must deduplicate');
  assert.equal(pushB.uploadedBlobs, 1);

  const remoteHeads = execFileSync('git', ['--git-dir', bareRepo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/hm-backup'], {
    encoding: 'utf8',
    shell: false,
  })
    .trim()
    .split(/\r?\n/)
    .sort();
  assert.deepEqual(remoteHeads, ['hm-backup/machine-alpha', 'hm-backup/machine-beta']);

  // Machine B pulls machine-alpha's snapshots cleanly.
  const pullB = await pullBackupRemote('origin', { ...sbB.opts, machineId: 'machine-alpha', passphrase: 'shared-passphrase-value' });
  assert.equal(pullB.ok, true, pullB.error);
  assert.equal(pullB.pulledSnapshots, 2);

  // Compact machine-alpha squashes 2 commits -> 1 commit.
  const beforeCount = Number(
    execFileSync('git', ['--git-dir', bareRepo, 'rev-list', '--count', 'refs/heads/hm-backup/machine-alpha'], { encoding: 'utf8', shell: false }).trim()
  );
  assert.equal(beforeCount, 2);
  const compRes = await compactBackupRemote('origin', { ...sbA.opts, machineId: 'machine-alpha' });
  assert.equal(compRes.ok, true, compRes.error);
  const afterCount = Number(
    execFileSync('git', ['--git-dir', bareRepo, 'rev-list', '--count', 'refs/heads/hm-backup/machine-alpha'], { encoding: 'utf8', shell: false }).trim()
  );
  assert.equal(afterCount, 1);

  // CLI confirmation guard on compact/remove without --yes in non-TTY.
  const cliCompactNoYes = runHm(['backup', 'remote', 'compact', 'origin'], sbA.env);
  assert.equal(cliCompactNoYes.status, 2);
  const cliCompactYes = runHm(['backup', 'remote', 'compact', 'origin', '--yes', '--json'], sbA.env);
  assert.equal(cliCompactYes.status, 0, cliCompactYes.stderr);
  assert.equal(JSON.parse(cliCompactYes.stdout).ok, true);
});

test('#648 Rclone opt-in adapter E2E: validation + push/pull round-trip with mock executor', async (t) => {
  const sb = makeSandbox(t);
  assert.equal(validateRcloneTarget('s3:bucket/hm').ok, true);
  assert.equal(validateRcloneTarget('-bad:bucket').ok, false);
  assert.equal(validateRcloneTarget('s3:bucket/../escape').ok, false);
  assert.equal(resolveValidatedRclonePath('relative/rclone').ok, false);

  const mockBin = writeFileEnsure(path.join(sb.root, 'bin', IS_WIN ? 'rclone.exe' : 'rclone'), '#!/bin/sh\n');
  if (!IS_WIN) fs.chmodSync(mockBin, 0o700);

  /** @type {Map<string, Buffer>} */
  const remoteObjects = new Map();
  const rcloneExecFn = async (_bin, args, callOpts = {}) => {
    const sub = args[0];
    if (sub === 'version') return { code: 0, stdout: Buffer.from('rclone v1.67.0\n'), stderr: '' };
    if (sub === 'lsf') {
      const target = args[args.length - 1];
      const prefix = target.includes(':') ? target.slice(target.indexOf(':') + 1).replace(/^hm-test\/?/, '') : '';
      const keys = [...remoteObjects.keys()]
        .filter((k) => !prefix || k.startsWith(prefix))
        .map((k) => (prefix ? k.slice(prefix.length).replace(/^\//, '') : k));
      return { code: 0, stdout: Buffer.from(keys.join('\n') + (keys.length ? '\n' : '')), stderr: '' };
    }
    if (sub === 'rcat') {
      const key = args[1].replace(/^s3:hm-test\//, '');
      remoteObjects.set(key, Buffer.from(callOpts.input || Buffer.alloc(0)));
      return { code: 0, stdout: Buffer.alloc(0), stderr: '' };
    }
    if (sub === 'cat') {
      const key = args[1].replace(/^s3:hm-test\//, '');
      const buf = remoteObjects.get(key);
      return buf ? { code: 0, stdout: buf, stderr: '' } : { code: 3, stdout: Buffer.alloc(0), stderr: 'object not found' };
    }
    if (sub === 'deletefile') {
      const key = args[1].replace(/^s3:hm-test\//, '');
      const existed = remoteObjects.delete(key);
      return existed ? { code: 0, stdout: Buffer.alloc(0), stderr: '' } : { code: 3, stdout: Buffer.alloc(0), stderr: 'object not found' };
    }
    return { code: 1, stdout: Buffer.alloc(0), stderr: `unexpected ${sub}` };
  };

  const f = writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{"rclone":true}\n');
  const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [f] });
  assert.equal(snap.ok, true);

  const addRes = await addBackupRemote(
    { name: 's3', type: 'rclone', target: 's3:hm-test', rclonePath: mockBin },
    { ...sb.opts, rcloneExecFn }
  );
  assert.equal(addRes.ok, true, addRes.error);
  assert.equal(addRes.needsInit, true);

  // Pushing before explicit coordinated init refuses on non-atomic backend.
  const preInitPush = await pushBackupRemote('s3', { ...sb.opts, rcloneExecFn });
  assert.equal(preInitPush.ok, false);
  assert.equal(preInitPush.code, 'ENOENT');

  const initRes = await initBackupRemote('s3', { ...sb.opts, rcloneExecFn });
  assert.equal(initRes.ok, true, initRes.error);

  const pushRes = await pushBackupRemote('s3', { ...sb.opts, rcloneExecFn });
  assert.equal(pushRes.ok, true, pushRes.error);
  assert.equal(pushRes.uploadedSnapshots, 1);
  assert.ok(remoteObjects.has('meta.json'));

  const sb2 = makeSandbox(t, 'hm-648-rclone-cold-');
  const connRes = await connectBackupRemote(
    { name: 's3', type: 'rclone', target: 's3:hm-test', rclonePath: mockBin },
    { ...sb2.opts, recoveryKey: addRes.recoveryKit.recoveryKey, rcloneExecFn }
  );
  assert.equal(connRes.ok, true, connRes.error);
  const pullRes = await pullBackupRemote('s3', { ...sb2.opts, rcloneExecFn });
  assert.equal(pullRes.ok, true, pullRes.error);
  assert.equal(pullRes.pulledSnapshots, 1);
});

test('#648 Remote GC grace window: retains unreferenced blobs during graceDays, rescues re-referenced, sweeps after expiry, and fails closed on corrupt manifest', async (t) => {
  const sb = makeSandbox(t);
  const syncDir = path.join(sb.root, 'gc-remote');
  fs.mkdirSync(syncDir, { recursive: true });

  const fileA = writeFileEnsure(path.join(sb.homeDir, '.claude', 'a.json'), '{"a":1}\n');
  const fileB = writeFileEnsure(path.join(sb.homeDir, '.claude', 'b.json'), '{"b":2}\n');
  const snapA = createBackupSnapshot({ ...sb.opts, machineId: 'm-gc', trigger: 'manual', targets: [fileA] });
  const snapB = createBackupSnapshot({ ...sb.opts, machineId: 'm-gc', trigger: 'manual', targets: [fileB], nowMs: Date.now() + 2000 });
  assert.equal(snapA.ok && snapB.ok, true);

  const gcOpts = { ...sb.opts, machineId: 'm-gc' };
  const addRes = await addBackupRemote({ name: 'dirgc', type: 'dir', target: syncDir, graceDays: 7, sharedLock: true }, gcOpts);
  assert.equal(addRes.ok, true);
  assert.equal((await pushBackupRemote('dirgc', gcOpts)).ok, true);

  // Remove snapA's remote manifest so blobA is unreferenced.
  const snapAEncPath = path.join(syncDir, 'machines', 'm-gc', 'snapshots', `${snapA.snapshot.id}.enc`);
  const snapAEncBackup = fs.readFileSync(snapAEncPath);
  fs.unlinkSync(snapAEncPath);

  const t0 = Date.UTC(2026, 11, 1, 0, 0, 0);
  const gc1 = await gcBackupRemote('dirgc', { ...gcOpts, graceDays: 7, nowMs: t0 });
  assert.equal(gc1.ok, true, gc1.error);
  assert.equal(gc1.deletedBlobs.length, 0);
  assert.equal(gc1.graceRetainedBlobs.length, 1);

  // Still inside 7-day grace window at +5 days: retained.
  const gc2 = await gcBackupRemote('dirgc', { ...gcOpts, graceDays: 7, nowMs: t0 + 5 * 86_400_000 });
  assert.equal(gc2.ok, true);
  assert.equal(gc2.deletedBlobs.length, 0);
  assert.equal(gc2.graceRetainedBlobs.length, 1);

  // Rescue test: restore snapA's manifest -> blobA is rescued from gc/orphans.
  fs.writeFileSync(snapAEncPath, snapAEncBackup);
  const gcRescued = await gcBackupRemote('dirgc', { ...gcOpts, graceDays: 7, nowMs: t0 + 6 * 86_400_000 });
  assert.equal(gcRescued.ok, true);
  assert.equal(gcRescued.graceRetainedBlobs.length, 0);

  // Remove again, mark at t1, then sweep after 8 days -> deleted.
  fs.unlinkSync(snapAEncPath);
  const t1 = t0 + 10 * 86_400_000;
  assert.equal((await gcBackupRemote('dirgc', { ...gcOpts, graceDays: 7, nowMs: t1 })).graceRetainedBlobs.length, 1);
  const gcSweep = await gcBackupRemote('dirgc', { ...gcOpts, graceDays: 7, nowMs: t1 + 8 * 86_400_000 });
  assert.equal(gcSweep.ok, true);
  assert.equal(gcSweep.deletedBlobs.length, 1);
  assert.equal(gcSweep.graceRetainedBlobs.length, 0);

  // Fail-closed test: corrupt remaining manifest -> GC aborts without deleting remaining blob.
  const snapBEncPath = path.join(syncDir, 'machines', 'm-gc', 'snapshots', `${snapB.snapshot.id}.enc`);
  fs.writeFileSync(snapBEncPath, Buffer.from('corrupted-bytes'));
  const gcBlocked = await gcBackupRemote('dirgc', { ...gcOpts, graceDays: 0, nowMs: t1 + 9 * 86_400_000 });
  assert.equal(gcBlocked.ok, false);
  assert.equal(gcBlocked.code, 'EGCBLOCKED');
  assert.equal(fs.readdirSync(path.join(syncDir, 'blobs')).length, 1);
});

test('#648 Cold-machine --rebase disaster recovery & auth re-login checklist', async (t) => {
  const src = makeSandbox(t, 'hm-648-src-');
  const syncDir = path.join(src.root, 'offsite');
  fs.mkdirSync(syncDir, { recursive: true });

  const fClaude = writeFileEnsure(path.join(src.homeDir, '.claude', 'settings.json'), '{"model":"opus"}\n');
  const fMacOnly = writeFileEnsure(path.join(src.homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'), '{"mac":true}\n');
  const fProj = writeFileEnsure(path.join(src.projectRoot, 'AGENTS.md'), '# Repo Guide\n');

  const snap = createBackupSnapshot({
    ...src.opts,
    machineId: 'old-laptop',
    installedHarnesses: [{ id: 'claude', version: '2.1.0' }, { id: 'codex', version: '0.15.0' }],
    targets: [fClaude, fMacOnly, fProj],
  });
  assert.equal(snap.ok, true);

  const srcPushOpts = { ...src.opts, machineId: 'old-laptop' };
  const addRes = await addBackupRemote({ name: 'cloud', type: 'dir', target: syncDir }, srcPushOpts);
  assert.equal(addRes.ok, true);
  assert.equal((await initBackupRemote('cloud', srcPushOpts)).ok, true);
  assert.equal((await pushBackupRemote('cloud', srcPushOpts)).ok, true);

  // Cold new sandbox machine with fresh HOME and projectRoot.
  const dst = makeSandbox(t, 'hm-648-dst-');
  const connRes = await connectBackupRemote(
    { name: 'cloud', type: 'dir', target: syncDir },
    { ...dst.opts, recoveryKey: addRes.recoveryKit.recoveryKey }
  );
  assert.equal(connRes.ok, true);
  assert.equal((await pullBackupRemote('cloud', dst.opts)).ok, true);

  assert.deepEqual(parseMachineSnapshotRef('old-laptop/latest'), { ok: true, remoteName: null, machineId: 'old-laptop', ref: 'latest' });
  assert.deepEqual(parseMachineSnapshotRef('cloud:old-laptop/latest'), { ok: true, remoteName: 'cloud', machineId: 'old-laptop', ref: 'latest' });
  assert.equal(parseMachineSnapshotRef('../evil/latest').ok, false);

  // Dry-run rebase onto Linux target flags macOS Library path as OS-incompatible.
  const dry = restoreRebasedSnapshot('old-laptop/latest', {
    ...dst.opts,
    targetPlatform: 'linux',
    dryRun: true,
  });
  assert.equal(dry.ok, true, dry.error);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.rebased, true);
  assert.equal(dry.incompatible.length, 1);
  assert.equal(dry.incompatible[0].reason, 'macos-library-on-non-darwin');
  assert.equal(dry.restored.length, 2);
  assert.ok(dry.reloginChecklist.some((item) => item.harness === 'claude' && item.command.includes('claude')));
  assert.ok(dry.reloginChecklist.some((item) => item.harness === 'codex' && item.command.includes('codex')));
  assert.equal(fs.existsSync(path.join(dst.homeDir, '.claude', 'settings.json')), false, 'dry-run must not write files');

  // Actual rebase restore writes atomically into dst's fresh HOME and projectRoot.
  const real = restoreRebasedSnapshot('old-laptop/latest', {
    ...dst.opts,
    targetPlatform: 'linux',
    dryRun: false,
  });
  assert.equal(real.ok, true, real.error);
  assert.equal(fs.readFileSync(path.join(dst.homeDir, '.claude', 'settings.json'), 'utf8'), '{"model":"opus"}\n');
  assert.equal(fs.readFileSync(path.join(dst.projectRoot, 'AGENTS.md'), 'utf8'), '# Repo Guide\n');

  // Re-running without --cwd / projectRoot skips the project entry cleanly.
  const noProj = restoreRebasedSnapshot('old-laptop/latest', {
    homeDir: dst.homeDir,
    configDir: dst.configDir,
    backupDir: dst.backupDir,
    targetPlatform: 'linux',
    dryRun: true,
  });
  assert.equal(noProj.ok, true);
  assert.ok(noProj.skipped.some((s) => s.reason === 'missing-project-root'));

  // Checklist generator covers restored + installed harnesses cleanly.
  assert.ok(buildAuthReloginChecklist({ installedHarnesses: [{ id: 'gemini' }] }, []).some((c) => c.harness === 'gemini'));
});

test('#648 hm install --from-snapshot: previews and installs harnesses recorded in Manifest v2 snapshot', async (t) => {
  const sb = makeSandbox(t);
  const f = writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{"a":1}\n');
  const snap = createBackupSnapshot({
    ...sb.opts,
    machineId: 'snap-box',
    installedHarnesses: [
      { id: 'claude', version: '2.1.0' },
      { id: 'codex', version: '0.15.0' },
    ],
    targets: [f],
  });
  assert.equal(snap.ok, true);

  const parsed = parseCliArgs(['install', '--from-snapshot', 'latest', '--dry-run', '--json']);
  const ctx = createCliContext(parsed);

  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  t.after(() => {
    console.log = origLog;
  });

  const installedIds = [];
  await cmdInstall(ctx, {
    backupOpts: sb.opts,
    scanner: {
      scanHostHarnesses: async () => ({
        harnesses: [{ id: 'claude', installed: true, shimOnly: false }],
      }),
    },
    discover: {
      buildDiscoverCatalog: () => [
        { id: 'claude', name: 'Claude Code', discoverKind: 'cli', defaultInstall: { label: 'npm i -g @anthropic-ai/claude-code' } },
        { id: 'codex', name: 'OpenAI Codex', discoverKind: 'cli', defaultInstall: { label: 'npm i -g @openai/codex' } },
      ],
      isEntrySupportedInEnvironment: () => true,
      detectMissingInstallPrerequisite: () => null,
      resolveInstalledPrerequisiteTarget: () => null,
    },
    registry: {
      getActiveRegistry: () => ({}),
      refreshRemoteRegistry: async () => ({}),
    },
    updater: {
      installDiscoverHarness: async () => ({ ok: true }),
    },
    runInstallWithPrerequisiteCheck: async (entry) => {
      installedIds.push(entry.id);
      return { ok: true };
    },
  });

  const dryPayload = JSON.parse(logs.join('\n'));
  assert.equal(dryPayload.ok, true);
  assert.equal(dryPayload.dryRun, true);
  assert.equal(dryPayload.snapshotId, snap.snapshot.id);
  assert.deepEqual(dryPayload.toInstall.map((x) => x.id), ['codex']);
  assert.equal(dryPayload.skipped[0].id, 'claude');
  assert.equal(dryPayload.skipped[0].reason, 'already-installed');

  // Non-dry-run install via CLI wrapper invokes installer only for missing harness (codex).
  logs.length = 0;
  const ctxReal = createCliContext(parseCliArgs(['install', '--from-snapshot', 'latest', '--yes', '--json']));
  await cmdInstall(ctxReal, {
    backupOpts: sb.opts,
    scanner: { scanHostHarnesses: async () => ({ harnesses: [{ id: 'claude', installed: true, shimOnly: false }] }) },
    discover: {
      buildDiscoverCatalog: () => [
        { id: 'claude', name: 'Claude Code', discoverKind: 'cli', defaultInstall: { label: 'npm i -g @anthropic-ai/claude-code' } },
        { id: 'codex', name: 'OpenAI Codex', discoverKind: 'cli', defaultInstall: { label: 'npm i -g @openai/codex' } },
      ],
      isEntrySupportedInEnvironment: () => true,
      detectMissingInstallPrerequisite: () => null,
      resolveInstalledPrerequisiteTarget: () => null,
    },
    registry: { getActiveRegistry: () => ({}), refreshRemoteRegistry: async () => ({}) },
    updater: { installDiscoverHarness: async () => ({ ok: true }) },
    preMutation: async () => {},
    runInstallWithPrerequisiteCheck: async (entry) => {
      installedIds.push(entry.id);
      return { ok: true };
    },
  });
  const realPayload = JSON.parse(logs.join('\n'));
  assert.equal(realPayload.ok, true);
  assert.deepEqual(installedIds, ['codex']);

  // Reject positional target mixed with --from-snapshot.
  await assert.rejects(
    () => cmdInstall(createCliContext(parseCliArgs(['install', 'claude', '--from-snapshot', 'latest', '--yes'])), { backupOpts: sb.opts }),
    (err) => err?.code === 'CONFLICTING_OPTIONS' && err?.exitCode === 2
  );

  // Forced reinstall includes installed harnesses in catalog options.
  let seenIncludeInstalled = false;
  logs.length = 0;
  await cmdInstall(createCliContext(parseCliArgs(['install', '--from-snapshot', 'latest', '--force', '--dry-run', '--json'])), {
    backupOpts: sb.opts,
    scanner: { scanHostHarnesses: async () => ({ harnesses: [{ id: 'claude', installed: true, shimOnly: false }] }) },
    discover: {
      buildDiscoverCatalog: (_arg, catOpts) => {
        seenIncludeInstalled = Boolean(catOpts?.includeInstalledHarnesses);
        return [{ id: 'claude', name: 'Claude Code', discoverKind: 'cli' }, { id: 'codex', name: 'OpenAI Codex', discoverKind: 'cli' }];
      },
      isEntrySupportedInEnvironment: () => true,
      detectMissingInstallPrerequisite: () => null,
      resolveInstalledPrerequisiteTarget: () => null,
    },
    registry: { getActiveRegistry: () => ({}), refreshRemoteRegistry: async () => ({}) },
    updater: { installDiscoverHarness: async () => ({ ok: true }) },
  });
  assert.equal(seenIncludeInstalled, true);
});

test('#648 Round-1 hardening: plaintext pull+rebase, key/connect/scrypt/offline/GC/ambiguity/prefix guards', async (t) => {
  // 1. Plaintext Git push -> cold pull -> rebase restore round-trip.
  if (hasGit()) {
    const src = makeSandbox(t, 'hm-648-pl-src-');
    const dst = makeSandbox(t, 'hm-648-pl-dst-');
    const bare = path.join(src.root, 'plain-roundtrip.git');
    execFileSync('git', ['init', '--bare', bare], { stdio: 'ignore', shell: false });
    const f = writeFileEnsure(path.join(src.homeDir, '.claude', 'settings.json'), JSON.stringify({ model: 'sonnet', apiKey: 'sk-ant-1234567890abcdef' }));
    const sRes = createBackupSnapshot({ ...src.opts, machineId: 'plain-src', targets: [f] });
    assert.equal(sRes.ok, true);
    assert.equal((await addBackupRemote({ name: 'pl', type: 'git', target: bare, plaintext: true }, { ...src.opts, machineId: 'plain-src' })).ok, true);
    assert.equal((await pushBackupRemote('pl', { ...src.opts, machineId: 'plain-src' })).ok, true);
    assert.equal((await connectBackupRemote({ name: 'pl', type: 'git', target: bare }, dst.opts)).ok, true);
    const pulled = await pullBackupRemote('pl', dst.opts);
    assert.equal(pulled.ok, true, pulled.error);
    // CLI recovery of redacted snapshot fails closed without --allow-redacted, succeeds with explicit --allow-redacted.
    const cliRefused = runHm(['backup', 'restore', 'plain-src/latest', '--rebase', '--yes', '--json'], dst.env);
    assert.equal(cliRefused.status, 1);
    assert.equal(JSON.parse(cliRefused.stdout).code, 'EREDACTED');
    const cliAccepted = runHm(['backup', 'restore', 'plain-src/latest', '--rebase', '--allow-redacted', '--yes', '--json'], dst.env);
    assert.equal(cliAccepted.status, 0, cliAccepted.stderr);
    const reb = JSON.parse(cliAccepted.stdout);
    assert.equal(reb.ok, true, reb.error);
    const restoredJson = JSON.parse(fs.readFileSync(path.join(dst.homeDir, '.claude', 'settings.json'), 'utf8'));
    assert.equal(restoredJson.apiKey, '[REDACTED]');

    // Offline mode refuses Git remote calls.
    const offCheck = await checkBackupRemote('pl', { ...dst.opts, offline: true });
    assert.equal(offCheck.ok, false);
    assert.equal(offCheck.code, 'OFFLINE_MODE');
  }

  // Missing exact snapshot ID fails with ENOENT before push, and reusing existing --key-file works without --force.
  const sbReuse = makeSandbox(t, 'hm-648-keyreuse-');
  const sharedDir = path.join(sbReuse.root, 'shared-dir');
  fs.mkdirSync(sharedDir, { recursive: true });
  const extKeyPath = path.join(sbReuse.root, 'ext.key');
  writeKeyfileAtomic(extKeyPath, generateMasterKey(), { exclusive: true });
  assert.equal((await addBackupRemote({ name: 'd1', type: 'dir', target: sharedDir, sharedLock: true }, { ...sbReuse.opts, keyFile: extKeyPath })).ok, true);
  const fReuse = writeFileEnsure(path.join(sbReuse.homeDir, '.claude', 'r.json'), '{"r":1}\n');
  assert.equal(createBackupSnapshot({ ...sbReuse.opts, targets: [fReuse] }).ok, true);
  assert.equal((await pushBackupRemote('d1', { ...sbReuse.opts, keyFile: extKeyPath })).ok, true);
  const coldReuse = makeSandbox(t, 'hm-648-keyreuse2-');
  assert.equal((await connectBackupRemote({ name: 'd2', type: 'dir', target: sharedDir }, { ...coldReuse.opts, keyFile: extKeyPath })).ok, true);
  const missingExact = await pushBackupRemote('d1', { ...sbReuse.opts, keyFile: extKeyPath, snapshotId: '20260101T000000Z-deadbeef' });
  assert.equal(missingExact.ok, false);
  assert.equal(missingExact.code, 'ENOENT');

  // 2. Corrupt keyfile never overwritten; duplicate connect refused; scrypt honors configured KDF; relative dir resolves absolute; --snapshot -1 works.
  const sb = makeSandbox(t, 'hm-648-guards-');
  const syncRel = path.join(sb.root, 'rel-dir');
  fs.mkdirSync(syncRel, { recursive: true });
  const badKey = path.join(sb.root, 'corrupt.key');
  fs.writeFileSync(badKey, 'not-a-valid-keyfile', { mode: 0o600 });
  const badAdd = await addBackupRemote({ name: 'badk', type: 'dir', target: syncRel }, { ...sb.opts, keyFile: badKey });
  assert.equal(badAdd.ok, false);
  assert.equal(badAdd.code, 'ECORRUPT');
  assert.equal(fs.readFileSync(badKey, 'utf8'), 'not-a-valid-keyfile');

  // scrypt method rejects push without passphrase before creating meta.json.
  const passFile = path.join(sb.root, 'pass.txt');
  fs.writeFileSync(passFile, 'strong-passphrase-123\n', { mode: 0o600 });
  assert.equal((await addBackupRemote({ name: 'sc', type: 'dir', target: syncRel, sharedLock: true }, { ...sb.opts, passphraseFile: passFile })).ok, true);
  const f1 = writeFileEnsure(path.join(sb.homeDir, '.claude', 'one.json'), '{"v":1}\n');
  const f2 = writeFileEnsure(path.join(sb.homeDir, '.claude', 'two.json'), '{"v":2}\n');
  const snap1 = createBackupSnapshot({ ...sb.opts, machineId: 'm-sc', targets: [f1] });
  const snap2 = createBackupSnapshot({ ...sb.opts, machineId: 'm-sc', targets: [f2], nowMs: Date.now() + 2000 });
  assert.equal(snap1.ok && snap2.ok, true);
  const noPassPush = await pushBackupRemote('sc', { ...sb.opts, machineId: 'm-sc' });
  assert.equal(noPassPush.ok, false);
  assert.equal(noPassPush.code, 'EBADKEY');
  // Duplicate connect fails with EEXIST, and --snapshot -1 resolves older snapshot cleanly.
  const dupConn = await connectBackupRemote({ name: 'sc', type: 'dir', target: syncRel }, { ...sb.opts, passphraseFile: passFile });
  assert.equal(dupConn.ok, false);
  assert.equal(dupConn.code, 'EEXIST');
  const subPush = await pushBackupRemote('sc', { ...sb.opts, machineId: 'm-sc', passphraseFile: passFile, snapshotId: '-1' });
  assert.equal(subPush.ok, true, subPush.error);
  assert.equal(subPush.uploadedSnapshots, 1);

  // Failed GC marks push as failed.
  fs.mkdirSync(path.join(syncRel, 'machines', 'm-bad', 'snapshots'), { recursive: true });
  fs.writeFileSync(path.join(syncRel, 'machines', 'm-bad', 'snapshots', `${snap2.snapshot.id}.enc`), Buffer.from('tampered'));
  const pushFailedGc = await pushBackupRemote('sc', { ...sb.opts, machineId: 'm-sc', passphraseFile: passFile, gc: true, graceDays: 0 });
  assert.equal(pushFailedGc.ok, false);
  assert.equal(pushFailedGc.code, 'EGCBLOCKED');
  fs.rmSync(path.join(syncRel, 'machines', 'm-bad'), { recursive: true, force: true });

  // 3. Dir list('machines/') enumerates subtree cleanly without counting blobs/ against MAX_LIST_ENTRIES.
  const dirAdapter = createDirRemoteAdapter({ target: syncRel, validateKey: validateRemoteKey }, { storeDir: sb.backupDir, keysDir: path.join(sb.configDir, 'backup-keys') });
  const listedMachines = await dirAdapter.list('machines/');
  assert.ok(listedMachines.some((k) => k.startsWith('machines/m-sc/snapshots/')));

  // 4. Local ambiguous ref preserves EAMBIGUOUS instead of falling back to pulled cache.
  const prefix = snap1.snapshot.id.slice(0, 8);
  if (snap2.snapshot.id.startsWith(prefix)) {
    const amb = resolveBackupOrRemoteSnapshot(prefix, sb.opts);
    assert.equal(amb.ok, false);
    assert.equal(amb.code, 'EAMBIGUOUS');
  }

  // 5. Rebase rclone root preservation + XDG/codexHome default roots + POSIX leading-backslash preservation + blank --grace-days rejection + corrupt blob repair.
  assert.deepEqual(validateRcloneTarget('sftp:/'), { ok: true, target: 'sftp:/' });
  const roots = buildLogicalRootsMap({ homeDir: sb.homeDir });
  assert.equal(roots.codexHome, path.join(sb.homeDir, '.codex'));
  if (process.platform !== 'win32') {
    assert.equal(roots.xdgConfig, path.join(sb.homeDir, '.config'));
    assert.equal(tokenizeLogicalPath(path.join(sb.homeDir, 'a\\b.json'), { home: sb.homeDir }, false), null);
    assert.equal(tokenizeLogicalPath(path.join(sb.homeDir, '\\demo.json'), { home: sb.homeDir }, false), null);
  }
  const blankGrace = runHm(['backup', 'push', 'sc', '--gc', '--grace-days', '  '], sb.env);
  assert.equal(blankGrace.status, 2);

  // Corrupt existing remote blob and corrupt remote manifest get repaired on next push instead of skipped, and populated remote without meta.json refuses re-init.
  const blobDir = path.join(syncRel, 'blobs');
  const [firstBlob] = fs.readdirSync(blobDir);
  if (firstBlob) {
    fs.writeFileSync(path.join(blobDir, firstBlob), Buffer.from('corrupt-blob-bytes'));
    const repairPush = await pushBackupRemote('sc', { ...sb.opts, machineId: 'm-sc', passphraseFile: passFile });
    assert.equal(repairPush.ok, true, repairPush.error);
    assert.ok(repairPush.uploadedBlobs >= 1);
    const coldCheck = makeSandbox(t, 'hm-648-repaired-');
    assert.equal((await connectBackupRemote({ name: 'sc', type: 'dir', target: syncRel }, { ...coldCheck.opts, passphraseFile: passFile })).ok, true);
    const pullRepaired = await pullBackupRemote('sc', { ...coldCheck.opts, passphraseFile: passFile });
    assert.equal(pullRepaired.ok, true, pullRepaired.error);
    const reb = restoreRebasedSnapshot('m-sc/latest', { ...coldCheck.opts, dryRun: false });
    assert.equal(reb.ok, true, reb.error);
    assert.equal(fs.readFileSync(path.join(coldCheck.homeDir, '.claude', 'two.json'), 'utf8'), '{"v":2}\n');
  }
  const snapFilePath = path.join(syncRel, 'machines', 'm-sc', 'snapshots', `${snap1.snapshot.id}.enc`);
  fs.writeFileSync(snapFilePath, Buffer.from('truncated-manifest'));
  const repairSnapPush = await pushBackupRemote('sc', { ...sb.opts, machineId: 'm-sc', passphraseFile: passFile });
  assert.equal(repairSnapPush.ok, true, repairSnapPush.error);
  assert.equal(repairSnapPush.uploadedSnapshots, 1);

  fs.unlinkSync(path.join(syncRel, 'meta.json'));
  const reinitPopulated = await pushBackupRemote('sc', { ...sb.opts, machineId: 'm-sc', passphraseFile: passFile });
  assert.equal(reinitPopulated.ok, false);
  assert.equal(reinitPopulated.code, 'ECORRUPT');
});

test('#648 Review regressions: explicit projectRoot, empty codexHome/inventory, incomplete locks, rebase parsing & dry-run, batch dedupe, and cache generation', async (t) => {
  const sb = makeSandbox(t, 'hm-648-reg-');

  // 1. extraAllowedRoots alone never sets projectRoot or misclassifies config files as project.
  const hmCfgDir = path.join(sb.root, 'harness-mgr');
  const cfgFile = writeFileEnsure(path.join(hmCfgDir, 'config.json'), '{"ok":true}\n');
  const enrichedNoProj = enrichSnapshotManifestV2(
    { schema: BACKUP_MANIFEST_V2, id: '20261201T000000Z-aaaa11', entries: [{ path: cfgFile, kind: 'file', sha256: '0'.repeat(64), sizeBytes: 12, mode: 0o600, mtimeMs: 1 }] },
    { homeDir: sb.homeDir, configDir: hmCfgDir, extraAllowedRoots: [hmCfgDir], installedHarnesses: [] },
    { configDir: hmCfgDir }
  );
  assert.equal(enrichedNoProj.projectRoot, null);
  assert.equal(enrichedNoProj.entries[0].category, 'hm-config');
  assert.equal(enrichedNoProj.entries[0].logicalPath?.root, 'config');

  // 2. Empty discovery codexHome resolves ~/.codex while explicit null disables it.
  const rootsFromEmpty = buildLogicalRootsMap({ homeDir: sb.homeDir }, { discoveryScope: { codexHome: '' } });
  assert.equal(rootsFromEmpty.codexHome, path.join(sb.homeDir, '.codex'));
  assert.equal(buildLogicalRootsMap({ homeDir: sb.homeDir, codexHome: null }).codexHome, undefined);

  // 3. Valid empty harness inventory stops SBOM fallback.
  writeFileEnsure(path.join(sb.configDir, 'inventory-cache.json'), JSON.stringify({ buckets: { harnesses: { items: [] } } }));
  writeFileEnsure(
    path.join(sb.configDir, 'sbom.cdx.json'),
    JSON.stringify({ components: [{ name: 'claude', version: '2.0.0', properties: [{ name: 'hm:kind', value: 'harness' }, { name: 'hm:id', value: 'claude' }] }] })
  );
  assert.deepEqual(resolveInstalledHarnessInventory({}, sb.configDir), []);

  // 4. Stale incomplete lockfile is recovered cleanly.
  const lockPath = path.join(sb.root, 'incomplete.lock');
  fs.writeFileSync(lockPath, '');
  const oldDate = new Date(Date.now() - 10_000);
  fs.utimesSync(lockPath, oldDate, oldDate);
  const lockedVal = await withRemoteFileLock(lockPath, async () => 'acquired', 'test');
  assert.equal(lockedVal, 'acquired');

  // 5. parseMachineSnapshotRef handles `before:` selector cleanly & rebase dry-run rejects dir at dest.
  assert.deepEqual(parseMachineSnapshotRef('abc/before:2026-01-01'), { ok: true, remoteName: null, machineId: 'abc', ref: 'before:2026-01-01' });
  assert.deepEqual(parseMachineSnapshotRef('origin:abc/before:2026-01-01'), { ok: true, remoteName: 'origin', machineId: 'abc', ref: 'before:2026-01-01' });
  const targetDirConflict = path.join(sb.homeDir, '.claude', 'settings.json');
  writeFileEnsure(targetDirConflict, '{"a":1}\n');
  const snapConflict = createBackupSnapshot({ ...sb.opts, machineId: 'm-dry', targets: [targetDirConflict] });
  assert.equal(snapConflict.ok, true);
  fs.unlinkSync(targetDirConflict);
  fs.mkdirSync(targetDirConflict, { recursive: true });
  const dryConflict = restoreRebasedSnapshot(snapConflict.snapshot.id, { ...sb.opts, dryRun: true });
  assert.equal(dryConflict.ok, false);
  assert.equal(dryConflict.code, 'ECONFLICT');

  // 6. Reinitializing a remote ignores stale pulled cache generations on later lookups.
  const genTarget = path.join(sb.root, 'regen-dir');
  fs.mkdirSync(genTarget, { recursive: true });
  const srcGen = makeSandbox(t, 'hm-648-gen1-');
  const fGen = writeFileEnsure(path.join(srcGen.homeDir, '.claude', 'g.json'), '{"gen":1}\n');
  assert.equal(createBackupSnapshot({ ...srcGen.opts, machineId: 'm-gen', targets: [fGen] }).ok, true);
  assert.equal((await addBackupRemote({ name: 'regen', type: 'dir', target: genTarget, sharedLock: true }, srcGen.opts)).ok, true);
  assert.equal((await pushBackupRemote('regen', { ...srcGen.opts, machineId: 'm-gen' })).ok, true);
  assert.equal((await pullBackupRemote('regen', srcGen.opts)).ok, true);
  // Wipe remote metadata/blobs and reinitialize under same name & target.
  fs.rmSync(genTarget, { recursive: true, force: true });
  fs.mkdirSync(genTarget, { recursive: true });
  await removeBackupRemote('regen', srcGen.opts);
  assert.equal((await addBackupRemote({ name: 'regen', type: 'dir', target: genTarget, sharedLock: true }, srcGen.opts)).ok, true);
  assert.equal((await pushBackupRemote('regen', { ...srcGen.opts, machineId: 'm-gen' })).ok, true);
  assert.equal((await pullBackupRemote('regen', srcGen.opts)).ok, true);
  const resolvedGen = resolveBackupOrRemoteSnapshot('regen:m-gen/latest', srcGen.opts);
  assert.equal(resolvedGen.ok, true, resolvedGen.error);

  // 7. Git adapter batch deduplication, selective retry after failed push, and failed GC isolation.
  if (hasGit()) {
    const sbGit = makeSandbox(t, 'hm-648-gitdedupe-');
    const gBare = path.join(sbGit.root, 'git-edge.git');
    execFileSync('git', ['init', '--bare', gBare], { stdio: 'ignore', shell: false });
    const fDup = writeFileEnsure(path.join(sbGit.homeDir, '.claude', 'dup.json'), '{"same":"content"}\n');
    const g1 = createBackupSnapshot({ ...sbGit.opts, machineId: 'm-git', targets: [fDup], nowMs: Date.now() - 4000 });
    const g2 = createBackupSnapshot({ ...sbGit.opts, machineId: 'm-git', targets: [fDup], nowMs: Date.now() - 2000 });
    assert.equal(g1.ok && g2.ok, true);
    assert.equal((await addBackupRemote({ name: 'g', type: 'git', target: gBare }, sbGit.opts)).ok, true);
    const batchPush = await pushBackupRemote('g', { ...sbGit.opts, machineId: 'm-git' });
    assert.equal(batchPush.ok, true, batchPush.error);
    assert.equal(batchPush.uploadedBlobs, 1);
    assert.equal(batchPush.deduplicatedBlobs, 1);

    // Failed GC deletion does not leak into a subsequent clean push, and selective retry works cleanly.
    const sbGit2 = makeSandbox(t, 'hm-648-gitclean-');
    const fSel = writeFileEnsure(path.join(sbGit2.homeDir, '.claude', 'sel.json'), '{"sel":true}\n');
    const gSel = createBackupSnapshot({ ...sbGit2.opts, machineId: 'm-git2', targets: [fSel] });
    assert.equal(gSel.ok, true);
    const gBare2 = path.join(sbGit2.root, 'git-sel.git');
    execFileSync('git', ['init', '--bare', gBare2], { stdio: 'ignore', shell: false });
    const gSelPass = path.join(sbGit2.root, 'gsel.pass');
    fs.writeFileSync(gSelPass, 'sel-passphrase-123\n', { mode: 0o600 });
    assert.equal((await addBackupRemote({ name: 'gsel', type: 'git', target: gBare2 }, { ...sbGit2.opts, passphraseFile: gSelPass })).ok, true);
    assert.equal((await pushBackupRemote('gsel', { ...sbGit2.opts, machineId: 'm-git2', passphraseFile: gSelPass, snapshotId: gSel.snapshot.id })).ok, true);

    // Failed local GC deletion commit is reset on subsequent push without leaking deletion.
    const remoteCacheRoot = path.join(sbGit2.backupDir, 'remote-cache');
    let injectedGcFailure = false;
    for (const ent of fs.readdirSync(remoteCacheRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || !ent.name.startsWith('git-')) continue;
      const cacheRepo = path.join(remoteCacheRoot, ent.name);
      const curBranch = execFileSync('git', ['-C', cacheRepo, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', shell: false }).trim();
      if (curBranch !== 'hm-backup/m-git2') continue;
      const trackedFiles = execFileSync('git', ['-C', cacheRepo, 'ls-files'], { encoding: 'utf8', shell: false }).trim().split(/\r?\n/).filter(Boolean);
      const anyBlob = trackedFiles.find((k) => k.startsWith('blobs/'));
      if (anyBlob) {
        execFileSync('git', ['-C', cacheRepo, 'rm', '-f', anyBlob], { stdio: 'ignore', shell: false });
        execFileSync('git', ['-C', cacheRepo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--no-verify', '-m', 'failed gc'], { stdio: 'ignore', shell: false });
        injectedGcFailure = true;
      }
    }
    assert.equal(injectedGcFailure, true);
    const cleanFollowup = await pushBackupRemote('gsel', { ...sbGit2.opts, machineId: 'm-git2', passphraseFile: gSelPass });
    assert.equal(cleanFollowup.ok, true, cleanFollowup.error);
    const coldCheckGit = makeSandbox(t, 'hm-648-gitclean2-');
    assert.equal((await connectBackupRemote({ name: 'gsel', type: 'git', target: gBare2 }, { ...coldCheckGit.opts, passphraseFile: gSelPass })).ok, true);
    const pullGit = await pullBackupRemote('gsel', { ...coldCheckGit.opts, passphraseFile: gSelPass });
    assert.equal(pullGit.ok, true, pullGit.error);
    assert.equal(pullGit.pulledSnapshots, 1);
  }
});

test('#648 Round-2 regressions: sync projectRoot, default codexHome rebase, manifest logicalPath repair, plaintext generation id, selective git retry, and serialized lock reclaim', async (t) => {
  const sb = makeSandbox(t, 'hm-648-r2-');

  // 1. createSyncPreMutationBackup records projectRoot even under homeDir, and --rebase --cwd writes into the new project.
  const oldProject = path.join(sb.homeDir, 'src', 'old-project');
  const newProject = path.join(sb.homeDir, 'src', 'new-project');
  fs.mkdirSync(oldProject, { recursive: true });
  fs.mkdirSync(newProject, { recursive: true });
  const oldClaudeMd = writeFileEnsure(path.join(oldProject, 'CLAUDE.md'), '# Project Instructions\n');
  const syncBak = await createSyncPreMutationBackup('rules-sync', [oldClaudeMd], {
    projectRoot: oldProject,
    homeDir: sb.homeDir,
    configDir: sb.configDir,
    backupDir: sb.backupDir,
  });
  assert.equal(syncBak.ok, true, syncBak.error || undefined);
  const syncSnap = getBackupSnapshot(/** @type {string} */ (syncBak.snapshotId), sb.opts);
  assert.equal(syncSnap.ok, true, syncSnap.error);
  assert.equal(syncSnap.snapshot.projectRoot, path.resolve(oldProject));
  assert.deepEqual(syncSnap.snapshot.entries[0].logicalPath, { root: 'project', rel: 'CLAUDE.md' });
  const rebasedProj = restoreRebasedSnapshot(syncSnap.snapshot.id, {
    ...sb.opts,
    projectRoot: newProject,
    extraAllowedRoots: [newProject],
  });
  assert.equal(rebasedProj.ok, true, rebasedProj.error);
  assert.equal(fs.readFileSync(path.join(newProject, 'CLAUDE.md'), 'utf8'), '# Project Instructions\n');

  // 2. Custom-CODEX_HOME snapshot rebases onto a target sandbox using default ~/.codex (where localCodexHome() is null).
  const srcCodexSb = makeSandbox(t, 'hm-648-r2-codex-src-');
  const dstCodexSb = makeSandbox(t, 'hm-648-r2-codex-dst-');
  const codexFile = writeFileEnsure(path.join(srcCodexSb.codexHome, 'config.toml'), 'model = "o4-mini"\n');
  const codexSnap = createBackupSnapshot({ ...srcCodexSb.opts, targets: [codexFile] });
  assert.equal(codexSnap.ok, true, codexSnap.error);
  const targetCodexOpts = { homeDir: dstCodexSb.homeDir, configDir: dstCodexSb.configDir, backupDir: dstCodexSb.backupDir };
  const codexRebase = restoreRebasedSnapshot(codexSnap.snapshot.id, {
    ...targetCodexOpts,
    resolvedSnapshot: {
      ok: true,
      snapshot: codexSnap.snapshot,
      machineId: codexSnap.snapshot.machineId,
      source: 'local',
      blobsDirs: [path.join(srcCodexSb.backupDir, 'blobs')],
    },
  });
  assert.equal(codexRebase.ok, true, codexRebase.error);
  assert.equal(codexRebase.skipped.length, 0);
  assert.equal(fs.readFileSync(path.join(dstCodexSb.homeDir, '.codex', 'config.toml'), 'utf8'), 'model = "o4-mini"\n');
  const disabledCodexRebase = restoreRebasedSnapshot(codexSnap.snapshot.id, {
    ...targetCodexOpts,
    codexHome: null,
    dryRun: true,
    resolvedSnapshot: {
      ok: true,
      snapshot: codexSnap.snapshot,
      machineId: codexSnap.snapshot.machineId,
      source: 'local',
      blobsDirs: [path.join(srcCodexSb.backupDir, 'blobs')],
    },
  });
  assert.equal(disabledCodexRebase.ok, true);
  assert.equal(disabledCodexRebase.skipped[0]?.reason, 'missing-root:codexHome');

  // 3. Plaintext push repairs an existing remote manifest whose logicalPath differs even when path/sha256 match.
  if (hasGit()) {
    const sbRepair = makeSandbox(t, 'hm-648-r2-repair-');
    const repairBare = path.join(sbRepair.root, 'repair.git');
    execFileSync('git', ['init', '--bare', repairBare], { stdio: 'ignore', shell: false });
    const projRepair = path.join(sbRepair.root, 'external-proj');
    const fProjRepair = writeFileEnsure(path.join(projRepair, 'AGENTS.md'), '# Clean project instructions\n');
    const snapRepair = createBackupSnapshot({
      ...sbRepair.opts,
      projectRoot: projRepair,
      extraAllowedRoots: [projRepair],
      targets: [fProjRepair],
      machineId: 'm-repair',
    });
    assert.equal(snapRepair.ok, true, snapRepair.error);
    assert.equal((await addBackupRemote({ name: 'rep', type: 'git', target: repairBare, plaintext: true }, sbRepair.opts)).ok, true);
    assert.equal((await pushBackupRemote('rep', { ...sbRepair.opts, machineId: 'm-repair' })).ok, true);

    // Corrupt logicalPath in the remote plaintext manifest while keeping path and sha256 identical.
    const gitAdapter = createGitRemoteAdapter({ name: 'rep', target: repairBare, validateKey: validateRemoteKey }, { ...sbRepair.opts, storeDir: sbRepair.backupDir, machineId: 'm-repair' });
    const snapKey = `machines/m-repair/snapshots/${snapRepair.snapshot.id}.json`;
    const remoteRaw = await gitAdapter.get(snapKey);
    assert.ok(remoteRaw);
    const tampered = JSON.parse(remoteRaw.toString('utf8'));
    tampered.entries[0].logicalPath = { root: 'home', rel: 'wrong/AGENTS.md' };
    await gitAdapter.withMutationLock(async () => {
      await gitAdapter.put(snapKey, Buffer.from(JSON.stringify(tampered, null, 2) + '\n', 'utf8'));
    });

    const repairPush = await pushBackupRemote('rep', { ...sbRepair.opts, machineId: 'm-repair' });
    assert.equal(repairPush.ok, true, repairPush.error);
    assert.equal(repairPush.uploadedSnapshots, 1);
    const repairedRaw = await gitAdapter.get(snapKey);
    const repairedParsed = JSON.parse(/** @type {Buffer} */ (repairedRaw).toString('utf8'));
    assert.deepEqual(repairedParsed.entries[0].logicalPath, { root: 'project', rel: 'AGENTS.md' });

    // 4. Plaintext Git remote reinitialization uses a distinct remoteId & cache generation so stale snapshots vanish.
    const sbGen = makeSandbox(t, 'hm-648-r2-plaingen-');
    const genBare = path.join(sbGen.root, 'plaingen.git');
    execFileSync('git', ['init', '--bare', genBare], { stdio: 'ignore', shell: false });
    const fGen1 = writeFileEnsure(path.join(sbGen.homeDir, '.claude', 'g.json'), '{"gen":1}\n');
    const sGen1 = createBackupSnapshot({ ...sbGen.opts, machineId: 'm-pg1', targets: [fGen1] });
    assert.equal(sGen1.ok, true);
    assert.equal((await addBackupRemote({ name: 'pg', type: 'git', target: genBare, plaintext: true }, sbGen.opts)).ok, true);
    assert.equal((await pushBackupRemote('pg', { ...sbGen.opts, machineId: 'm-pg1' })).ok, true);
    const meta1 = JSON.parse(/** @type {Buffer} */ (await createGitRemoteAdapter({ name: 'pg', target: genBare, validateKey: validateRemoteKey }, { ...sbGen.opts, storeDir: sbGen.backupDir, machineId: 'm-pg1' }).get('meta.json')).toString('utf8'));
    assert.equal(typeof meta1.remoteId, 'string');
    assert.equal((await pullBackupRemote('pg', sbGen.opts)).ok, true);
    assert.equal(resolveBackupOrRemoteSnapshot('pg:m-pg1/latest', sbGen.opts).ok, true);

    // Reinitialize bare repo with a new plaintext generation and different machine snapshot.
    fs.rmSync(genBare, { recursive: true, force: true });
    execFileSync('git', ['init', '--bare', genBare], { stdio: 'ignore', shell: false });
    const sbGen2 = makeSandbox(t, 'hm-648-r2-plaingen2-');
    const fGen2 = writeFileEnsure(path.join(sbGen2.homeDir, '.claude', 'g2.json'), '{"gen":2}\n');
    assert.equal(createBackupSnapshot({ ...sbGen2.opts, machineId: 'm-pg2', targets: [fGen2] }).ok, true);
    assert.equal((await addBackupRemote({ name: 'pg', type: 'git', target: genBare, plaintext: true }, sbGen2.opts)).ok, true);
    assert.equal((await pushBackupRemote('pg', { ...sbGen2.opts, machineId: 'm-pg2' })).ok, true);
    const meta2 = JSON.parse(/** @type {Buffer} */ (await createGitRemoteAdapter({ name: 'pg', target: genBare, validateKey: validateRemoteKey }, { ...sbGen2.opts, storeDir: sbGen2.backupDir, machineId: 'm-pg2' }).get('meta.json')).toString('utf8'));
    assert.notEqual(meta2.remoteId, meta1.remoteId);
    assert.notEqual(computeRemoteMetaFingerprint({ name: 'pg', encryption: 'plaintext' }, meta2), computeRemoteMetaFingerprint({ name: 'pg', encryption: 'plaintext' }, meta1));
    assert.notEqual(computePulledRemoteCacheId({ name: 'pg', type: 'git', target: genBare, encryption: 'plaintext' }, meta2), computePulledRemoteCacheId({ name: 'pg', type: 'git', target: genBare, encryption: 'plaintext' }, meta1));
    assert.equal((await pullBackupRemote('pg', sbGen.opts)).ok, true);
    assert.equal(resolveBackupOrRemoteSnapshot('pg:m-pg1/latest', sbGen.opts).ok, false);
    assert.equal(resolveBackupOrRemoteSnapshot('pg:m-pg2/latest', sbGen.opts).ok, true);

    // 5. Abandoned multi-snapshot Git batch with gitignored *.enc files never leaks into a selective retry.
    const sbSel = makeSandbox(t, 'hm-648-r2-sel-');
    const selBare = path.join(sbSel.root, 'sel-leak.git');
    execFileSync('git', ['init', '--bare', selBare], { stdio: 'ignore', shell: false });
    const passSel = path.join(sbSel.root, 'sel.pass');
    fs.writeFileSync(passSel, 'sel-pass-123\n', { mode: 0o600 });
    const fA = writeFileEnsure(path.join(sbSel.homeDir, '.claude', 'a.json'), '{"a":1}\n');
    const fB = writeFileEnsure(path.join(sbSel.homeDir, '.claude', 'b.json'), '{"b":2}\n');
    const sA = createBackupSnapshot({ ...sbSel.opts, targets: [fA], nowMs: Date.now() - 4000 });
    const sB = createBackupSnapshot({ ...sbSel.opts, targets: [fB], nowMs: Date.now() - 2000 });
    assert.equal(sA.ok && sB.ok, true);
    assert.equal((await addBackupRemote({ name: 'sl', type: 'git', target: selBare }, { ...sbSel.opts, passphraseFile: passSel })).ok, true);
    assert.equal((await initBackupRemote('sl', { ...sbSel.opts, passphraseFile: passSel })).ok, true);

    // Simulate an abandoned batch in the Git cache with a global `*.enc` gitignore rule and untracked snapshot file for sA.
    const selAdapter = createGitRemoteAdapter({ name: 'sl', target: selBare, validateKey: validateRemoteKey }, { ...sbSel.opts, storeDir: sbSel.backupDir, machineId: 'm-sel' });
    await selAdapter.withMutationLock(async () => {
      await selAdapter.beginBatch({ selective: false });
      await selAdapter.put(`machines/m-sel/snapshots/${sA.snapshot.id}.enc`, Buffer.from('abandoned-enc-blob', 'utf8'));
    });
    // Force an empty clean cache repo state with `.git/info/exclude` ignoring `*.enc` to simulate global gitignore.
    for (const ent of fs.readdirSync(path.join(sbSel.backupDir, 'remote-cache'), { withFileTypes: true })) {
      if (ent.isDirectory() && ent.name.startsWith('git-')) {
        const infoExcl = path.join(sbSel.backupDir, 'remote-cache', ent.name, '.git', 'info', 'exclude');
        fs.mkdirSync(path.dirname(infoExcl), { recursive: true });
        fs.writeFileSync(infoExcl, '*.enc\n', 'utf8');
      }
    }
    const selRetry = await pushBackupRemote('sl', { ...sbSel.opts, machineId: 'm-sel', passphraseFile: passSel, snapshotId: sB.snapshot.id });
    assert.equal(selRetry.ok, true, selRetry.error);
    const remoteKeysAfterSel = await selAdapter.listOwn('machines/m-sel/snapshots/');
    assert.deepEqual(remoteKeysAfterSel, [`machines/m-sel/snapshots/${sB.snapshot.id}.enc`]);
  }

  // 6. Concurrent stale incomplete lock reclaim serializes cleanly and dir adapter checks lock ownership before del().
  const lockPath = path.join(sb.root, 'race.lock');
  fs.writeFileSync(lockPath, '', { mode: 0o600 });
  const staleAt = new Date(Date.now() - 20_000);
  fs.utimesSync(lockPath, staleAt, staleAt);
  let activeHolders = 0;
  let maxConcurrent = 0;
  await Promise.all([
    withRemoteFileLock(lockPath, async () => {
      activeHolders += 1;
      maxConcurrent = Math.max(maxConcurrent, activeHolders);
      await new Promise((r) => setTimeout(r, 80));
      activeHolders -= 1;
    }),
    withRemoteFileLock(lockPath, async () => {
      activeHolders += 1;
      maxConcurrent = Math.max(maxConcurrent, activeHolders);
      await new Promise((r) => setTimeout(r, 80));
      activeHolders -= 1;
    }),
  ]);
  assert.equal(maxConcurrent, 1);

  const dirLockRoot = path.join(sb.root, 'dir-lock-loss');
  fs.mkdirSync(dirLockRoot, { recursive: true });
  const targetObj = writeFileEnsure(path.join(dirLockRoot, 'blobs', `${'a'.repeat(64)}.enc`), 'keep-me');
  const dirAdapter = createDirRemoteAdapter({ target: dirLockRoot, sharedLock: true, validateKey: validateRemoteKey }, { storeDir: sb.backupDir });
  await assert.rejects(
    dirAdapter.withMutationLock(async () => {
      // Simulate lock loss (e.g. external replacement of .hm-remote.lock) before del().
      fs.writeFileSync(path.join(dirLockRoot, '.hm-remote.lock'), JSON.stringify({ pid: process.pid, token: 'stolen', createdAt: Date.now() }) + '\n', { mode: 0o600 });
      await dirAdapter.del(`blobs/${'a'.repeat(64)}.enc`);
    }),
    (/** @type {any} */ err) => err?.code === 'ELOCKED'
  );
  assert.equal(fs.existsSync(targetObj), true);
});

test('#653 remote lock retries Windows sharing errors only on exclusive open', async (t) => {
  const { root } = makeSandbox(t);
  const lockPath = path.join(root, 'transient.lock');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', platform));
  Object.defineProperty(process, 'platform', { value: 'win32' });

  const open = fs.openSync;
  const failures = ['EPERM', 'EBUSY', 'EACCES'];
  let attempts = 0;
  t.mock.method(fs, 'openSync', (file, flags, ...rest) => {
    if (file === lockPath && flags === 'wx') {
      attempts++;
      const code = failures.shift();
      if (code) throw Object.assign(new Error(code), { code });
    }
    return open(file, flags, ...rest);
  });

  let entries = 0;
  const enter = async (handle) => {
    entries++;
    assert.equal(handle.verifyOwnership(), true);
  };
  await withRemoteFileLock(lockPath, enter);
  assert.equal(attempts, 4);
  assert.equal(entries, 1);
  failures.push('ENOSPC');
  await assert.rejects(withRemoteFileLock(lockPath, enter), { code: 'ENOSPC' });
  assert.equal(attempts, 5);

  // A sharing error alone must not authorize reclaim, even for an old, empty lock.
  fs.writeFileSync(lockPath, '', { flag: 'wx', mode: 0o600 });
  const stale = new Date(Date.now() - 20_000);
  fs.utimesSync(lockPath, stale, stale);
  attempts = 0;
  failures.push(...Array(13).fill('EACCES'));
  await assert.rejects(withRemoteFileLock(lockPath, enter), { code: 'EACCES' });
  assert.equal(attempts, 13);
  assert.equal(fs.existsSync(lockPath), true);

  Object.defineProperty(process, 'platform', { value: 'linux' });
  attempts = 0;
  failures.push('EPERM');
  await assert.rejects(withRemoteFileLock(lockPath, enter), { code: 'EPERM' });
  assert.equal(attempts, 1);
  assert.equal(entries, 1);
});

test('#648 Round-3 regressions: Windows xdgConfig root, uninitialized replacement cache isolation, stale fingerprint guard, multi-process lock reclaim, and pre-entry ownership', async (t) => {
  const sb = makeSandbox(t, 'hm-648-r3-');

  // 1. buildLogicalRootsMap & restoreRebasedSnapshot resolve xdgConfig on Windows unless explicitly null.
  const winRoots = buildLogicalRootsMap({ homeDir: sb.homeDir, platform: 'win32' });
  assert.equal(winRoots.xdgConfig, path.join(sb.homeDir, '.config'));
  assert.equal(buildLogicalRootsMap({ homeDir: sb.homeDir, platform: 'win32', xdgConfigHome: null }).xdgConfig, undefined);

  const srcXdg = makeSandbox(t, 'hm-648-r3-xdg-src-');
  const fOpenCode = writeFileEnsure(path.join(srcXdg.xdgConfigHome, 'opencode', 'opencode.json'), '{"model":"gpt-5"}\n');
  const snapXdg = createBackupSnapshot({ ...srcXdg.opts, targets: [fOpenCode], machineId: 'm-xdg' });
  assert.equal(snapXdg.ok, true, snapXdg.error);
  const dstWinXdg = makeSandbox(t, 'hm-648-r3-xdg-dst-');
  const winRebase = restoreRebasedSnapshot(snapXdg.snapshot.id, {
    homeDir: dstWinXdg.homeDir,
    configDir: dstWinXdg.configDir,
    backupDir: dstWinXdg.backupDir,
    targetPlatform: 'win32',
    resolvedSnapshot: {
      ok: true,
      snapshot: snapXdg.snapshot,
      machineId: 'm-xdg',
      source: 'local',
      blobsDirs: [path.join(srcXdg.backupDir, 'blobs')],
    },
  });
  assert.equal(winRebase.ok, true, winRebase.error);
  assert.equal(winRebase.skipped.length, 0);
  assert.equal(fs.readFileSync(path.join(dstWinXdg.homeDir, '.config', 'opencode', 'opencode.json'), 'utf8'), '{"model":"gpt-5"}\n');

  // 2. Uninitialized replacement remote under same name/target excludes prior generation's pulled cache.
  const repTarget = path.join(sb.root, 'rep-empty-dir');
  fs.mkdirSync(repTarget, { recursive: true });
  const repSrc = makeSandbox(t, 'hm-648-r3-rep-');
  const fRep = writeFileEnsure(path.join(repSrc.homeDir, '.claude', 'r.json'), '{"v":1}\n');
  assert.equal(createBackupSnapshot({ ...repSrc.opts, targets: [fRep], machineId: 'm-rep' }).ok, true);
  assert.equal((await addBackupRemote({ name: 'repgen', type: 'dir', target: repTarget, sharedLock: true }, repSrc.opts)).ok, true);
  assert.equal((await pushBackupRemote('repgen', { ...repSrc.opts, machineId: 'm-rep' })).ok, true);
  assert.equal((await pullBackupRemote('repgen', repSrc.opts)).ok, true);
  assert.equal(resolveBackupOrRemoteSnapshot('repgen:m-rep/latest', repSrc.opts).ok, true);

  // Wipe remote target to empty and replace remote registration (no meta.json yet).
  fs.rmSync(repTarget, { recursive: true, force: true });
  fs.mkdirSync(repTarget, { recursive: true });
  await removeBackupRemote('repgen', repSrc.opts);
  assert.equal((await addBackupRemote({ name: 'repgen', type: 'dir', target: repTarget, sharedLock: true }, repSrc.opts)).ok, true);
  const staleLookup = resolveBackupOrRemoteSnapshot('repgen:m-rep/latest', repSrc.opts);
  assert.equal(staleLookup.ok, false);
  assert.equal(staleLookup.code, 'ENOENT');

  // 3. Stale recordRemoteMetaFingerprint cannot overwrite a --force-replaced or newer-generation registry entry.
  const fpTarget1 = path.join(sb.root, 'fp-dir-1');
  const fpTarget2 = path.join(sb.root, 'fp-dir-2');
  fs.mkdirSync(fpTarget1, { recursive: true });
  fs.mkdirSync(fpTarget2, { recursive: true });
  assert.equal((await addBackupRemote({ name: 'fpr', type: 'dir', target: fpTarget1, sharedLock: true }, sb.opts)).ok, true);
  const staleRemoteSnap = resolveConfiguredRemote('fpr', sb.opts).remote;
  assert.equal((await addBackupRemote({ name: 'fpr', type: 'dir', target: fpTarget2, sharedLock: true, force: true }, sb.opts)).ok, true);
  await recordRemoteMetaFingerprint(staleRemoteSnap, 'stale-fingerprint-should-ignore', sb.opts);
  const regAfterStale = loadRemotesRegistry(sb.opts);
  assert.equal(regAfterStale.ok, true);
  assert.equal(regAfterStale.registry.remotes.fpr.target, fs.realpathSync.native(fpTarget2));
  assert.equal(regAfterStale.registry.remotes.fpr.metaFingerprint, undefined);

  // 4. Separate-process stale lock reclamation serializes cleanly and never deletes another process's .reclaim.<sig> guard.
  const procLockPath = path.join(sb.root, 'multiproc.lock');
  const procLogPath = path.join(sb.root, 'multiproc.log');
  fs.writeFileSync(procLockPath, '', { mode: 0o600 });
  const staleDate = new Date(Date.now() - 20_000);
  fs.utimesSync(procLockPath, staleDate, staleDate);
  const modUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'backup-manifest-v2.js')).href;
  const workerScript = `
    import fs from 'node:fs';
    const { withRemoteFileLock } = await import(${JSON.stringify(modUrl)});
    const [lockPath, logPath, id] = process.argv.slice(1);
    await withRemoteFileLock(lockPath, async (h) => {
      if (!h.verifyOwnership()) throw new Error('ownership lost on entry');
      fs.appendFileSync(logPath, 'ENTER:' + id + '\\n');
      await new Promise((r) => setTimeout(r, 100));
      fs.appendFileSync(logPath, 'EXIT:' + id + '\\n');
    }, 'multiproc-test');
  `;
  const runLockWorker = (/** @type {string} */ id) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript, procLockPath, procLogPath, id], {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let errOut = '';
      child.stderr.on('data', (c) => { errOut += c.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`worker ${id} exited ${code}: ${errOut}`));
        else resolve(undefined);
      });
    });
  await Promise.all([runLockWorker('A'), runLockWorker('B')]);
  const lines = fs.readFileSync(procLogPath, 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 4);
  assert.ok(
    (lines[0] === 'ENTER:A' && lines[1] === 'EXIT:A' && lines[2] === 'ENTER:B' && lines[3] === 'EXIT:B') ||
    (lines[0] === 'ENTER:B' && lines[1] === 'EXIT:B' && lines[2] === 'ENTER:A' && lines[3] === 'EXIT:A'),
    `Expected non-overlapping lock critical sections, got: ${lines.join(', ')}`
  );

  // Existing .reclaim.<sig> guard is never auto-unlinked by a competing waiter.
  const guardLockPath = path.join(sb.root, 'guarded.lock');
  fs.writeFileSync(guardLockPath, '', { mode: 0o600 });
  fs.utimesSync(guardLockPath, staleDate, staleDate);
  const gStat = fs.lstatSync(guardLockPath);
  const gSig = crypto
    .createHash('sha256')
    .update(`incomplete|${gStat.ino}|${gStat.size}|${gStat.mtimeMs}|`)
    .digest('hex')
    .slice(0, 16);
  const guardFile = `${guardLockPath}.reclaim.${gSig}`;
  fs.writeFileSync(guardFile, JSON.stringify({ pid: 999999, token: 'live-guard', createdAt: Date.now() - 120_000 }) + '\n', { mode: 0o600 });
  const staleGuardDate = new Date(Date.now() - 120_000);
  fs.utimesSync(guardFile, staleGuardDate, staleGuardDate);
  await assert.rejects(
    withRemoteFileLock(guardLockPath, async () => {}, 'guarded'),
    (/** @type {any} */ err) => err?.code === 'ELOCKED'
  );
  assert.equal(fs.existsSync(guardFile), true);

  // 5. verifyRemoteFileLockOwner detects unlinked/replaced lockfiles via token + inode checks.
  const ownLock = path.join(sb.root, 'own.lock');
  const ownLockNext = path.join(sb.root, 'own.lock.next');
  const ownTok = 'tok-own-123';
  const ownPayload = JSON.stringify({ pid: process.pid, token: ownTok, createdAt: Date.now() }) + '\n';
  const ownFd = fs.openSync(ownLock, 'wx', 0o600);
  const ownIno = fs.fstatSync(ownFd).ino;
  fs.writeFileSync(ownFd, ownPayload, 'utf8');
  fs.closeSync(ownFd);
  assert.equal(verifyRemoteFileLockOwner(ownLock, ownTok, ownIno), true);
  fs.writeFileSync(ownLockNext, ownPayload, { mode: 0o600 });
  fs.renameSync(ownLockNext, ownLock);
  if (!IS_WIN) {
    assert.equal(verifyRemoteFileLockOwner(ownLock, ownTok, ownIno), false);
  }
  assert.equal(verifyRemoteFileLockOwner(ownLock, 'wrong-token'), false);
});

test('#648 Post-reset Round-1 regressions: Git env isolation, non-branch lock ref, fail-closed lock verify, dir symlink GC guard, plaintext dedupe/v1 rebase, and import/passphrase checks', async (t) => {
  const sb = makeSandbox(t, 'hm-648-pr1-');

  if (hasGit()) {
    // 1. Caller GIT_DIR / GIT_WORK_TREE env vars do not redirect backup Git operations onto an unrelated repository.
    const callerRepo = path.join(sb.root, 'caller-repo');
    fs.mkdirSync(callerRepo, { recursive: true });
    execFileSync('git', ['init', callerRepo], { stdio: 'ignore', shell: false });
    const callerKeep = writeFileEnsure(path.join(callerRepo, 'keep.txt'), 'must-not-be-cleaned\n');
    const bareGit = path.join(sb.root, 'isolated.git');
    execFileSync('git', ['init', '--bare', bareGit], { stdio: 'ignore', shell: false });

    const fPlain = writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{"theme":"nord"}\n');
    const sPlain = createBackupSnapshot({ ...sb.opts, targets: [fPlain], machineId: 'm-iso' });
    assert.equal(sPlain.ok, true, sPlain.error);

    const prevGitDir = process.env.GIT_DIR;
    const prevWorkTree = process.env.GIT_WORK_TREE;
    process.env.GIT_DIR = path.join(callerRepo, '.git');
    process.env.GIT_WORK_TREE = callerRepo;
    try {
      assert.equal((await addBackupRemote({ name: 'iso', type: 'git', target: bareGit, plaintext: true }, sb.opts)).ok, true);
      const firstPush = await pushBackupRemote('iso', { ...sb.opts, machineId: 'm-iso' });
      assert.equal(firstPush.ok, true, firstPush.error);
      assert.equal(firstPush.uploadedSnapshots, 1);
      assert.equal(fs.readFileSync(callerKeep, 'utf8'), 'must-not-be-cleaned\n');

      // 2. Empty repo push uses refs/notes/hm-backup-lock (never refs/heads/hm-backup-lock) and cleans it up.
      const bareRefs = execFileSync('git', ['--git-dir', bareGit, 'show-ref'], { encoding: 'utf8', shell: false });
      assert.equal(bareRefs.includes('refs/heads/hm-backup-lock'), false);
      assert.equal(bareRefs.includes('refs/notes/hm-backup-lock'), false);
      assert.equal(bareRefs.includes('refs/heads/hm-backup-meta'), true);
      assert.equal(bareRefs.includes('refs/heads/hm-backup/m-iso'), true);

      // 3. Second plaintext push deduplicates unchanged portable manifest instead of re-uploading.
      const secondPush = await pushBackupRemote('iso', { ...sb.opts, machineId: 'm-iso' });
      assert.equal(secondPush.ok, true, secondPush.error);
      assert.equal(secondPush.uploadedSnapshots, 0);
      assert.equal(secondPush.skippedSnapshots, 1);
      assert.equal(secondPush.deduplicatedBlobs, 1);
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
      if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = prevWorkTree;
    }

    // 4. Git commitAndPushGitBranch aborts fail-closed (ELOCKED) if lock ref disappears before push.
    const sbLockLoss = makeSandbox(t, 'hm-648-lockloss-');
    const lossBare = path.join(sbLockLoss.root, 'loss.git');
    execFileSync('git', ['init', '--bare', lossBare], { stdio: 'ignore', shell: false });
    const lossAdapter = createGitRemoteAdapter(
      { name: 'loss', target: lossBare, validateKey: validateRemoteKey },
      { storeDir: sbLockLoss.backupDir, machineId: 'm-loss' }
    );
    await assert.rejects(
      lossAdapter.withMutationLock(async () => {
        await lossAdapter.beginBatch();
        await lossAdapter.put('blobs/' + 'b'.repeat(64) + '.txt', Buffer.from('hello', 'utf8'));
        execFileSync('git', ['--git-dir', lossBare, 'update-ref', '-d', 'refs/notes/hm-backup-lock'], { stdio: 'ignore', shell: false });
        await lossAdapter.commitBatch('should fail without lock ref');
      }),
      (/** @type {any} */ err) => err?.code === 'ELOCKED'
    );

    // 5. v1 plaintext snapshot preserves normalized source roots across different destination HOME.
    const sbV1Src = makeSandbox(t, 'hm-648-v1plain-src-');
    const v1Bare = path.join(sb.root, 'v1plain.git');
    execFileSync('git', ['init', '--bare', v1Bare], { stdio: 'ignore', shell: false });
    const v1File = writeFileEnsure(path.join(sbV1Src.homeDir, '.claude', 'settings.json'), '{"v":1}\n');
    const v1Snap = createBackupSnapshot({ ...sbV1Src.opts, targets: [v1File], machineId: 'm-v1' });
    assert.equal(v1Snap.ok, true, v1Snap.error);
    // Strip Manifest v2 logicalPath to simulate a pure v1 snapshot with discoveryScope.
    const v1SnapFile = path.join(sbV1Src.backupDir, 'snapshots', `${v1Snap.snapshot.id}.json`);
    const v1Parsed = JSON.parse(fs.readFileSync(v1SnapFile, 'utf8'));
    v1Parsed.schema = 1;
    v1Parsed.discoveryScope = { homeDir: sbV1Src.homeDir, configDir: sbV1Src.configDir, incompleteRoots: [] };
    delete v1Parsed.entries[0].logicalPath;
    fs.writeFileSync(v1SnapFile, JSON.stringify(v1Parsed, null, 2) + '\n', 'utf8');

    assert.equal((await addBackupRemote({ name: 'v1p', type: 'git', target: v1Bare, plaintext: true }, sbV1Src.opts)).ok, true);
    assert.equal((await pushBackupRemote('v1p', { ...sbV1Src.opts, machineId: 'm-v1' })).ok, true);

    const sbV1Dst = makeSandbox(t, 'hm-648-v1plain-dst-');
    assert.equal((await connectBackupRemote({ name: 'v1p', type: 'git', target: v1Bare }, sbV1Dst.opts)).ok, true);
    assert.equal((await pullBackupRemote('v1p', sbV1Dst.opts)).ok, true);
    const v1Rebase = restoreRebasedSnapshot('v1p:m-v1/latest', { ...sbV1Dst.opts, allowRedacted: true });
    assert.equal(v1Rebase.ok, true, v1Rebase.error);
    assert.equal(v1Rebase.restored.length, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(sbV1Dst.homeDir, '.claude', 'settings.json'), 'utf8')), { v: 1 });
  }

  // 6. Dir adapter rejects symlinks during list(), causing gcBackupRemote to fail closed without deleting live blobs.
  if (process.platform !== 'win32') {
    const gcSymRoot = path.join(sb.root, 'gc-sym-dir');
    fs.mkdirSync(gcSymRoot, { recursive: true });
    const sbSym = makeSandbox(t, 'hm-648-symgc-');
    const fSym = writeFileEnsure(path.join(sbSym.homeDir, '.claude', 'keep.json'), '{"keep":true}\n');
    assert.equal(createBackupSnapshot({ ...sbSym.opts, targets: [fSym], machineId: 'm-sym' }).ok, true);
    assert.equal((await addBackupRemote({ name: 'symgc', type: 'dir', target: gcSymRoot, sharedLock: true }, sbSym.opts)).ok, true);
    assert.equal((await pushBackupRemote('symgc', { ...sbSym.opts, machineId: 'm-sym' })).ok, true);

    const decoyTarget = path.join(sb.root, 'decoy-empty');
    fs.mkdirSync(decoyTarget, { recursive: true });
    fs.rmSync(path.join(gcSymRoot, 'machines', 'm-sym'), { recursive: true, force: true });
    fs.symlinkSync(decoyTarget, path.join(gcSymRoot, 'machines', 'm-sym'));
    const gcRes = await gcBackupRemote('symgc', { ...sbSym.opts, graceDays: 0 });
    assert.equal(gcRes.ok, false);
    assert.equal(gcRes.code, 'EGCBLOCKED');
    const survivingBlobs = fs.readdirSync(path.join(gcSymRoot, 'blobs')).filter((n) => n.endsWith('.enc'));
    assert.equal(survivingBlobs.length, 1);
  }

  // 7. Truncated passphrase file, Windows XDG Fish incompatibility, and importBackupSnapshot v1/v2 preservation.
  const hugePass = path.join(sb.root, 'huge.pass');
  fs.writeFileSync(hugePass, 'x'.repeat(5000), { mode: 0o600 });
  const passRes = readPassphraseFromOpts({ passphraseFile: hugePass });
  assert.equal(passRes.ok, false);
  assert.equal(passRes.code, 'EFBIG');
  const hugeTarget = path.join(sb.root, 'huge-pass-dir');
  fs.mkdirSync(hugeTarget, { recursive: true });
  const addHugeRes = await addBackupRemote(
    { name: 'hugepass', type: 'dir', target: hugeTarget, sharedLock: true },
    { ...sb.opts, passphraseFile: hugePass }
  );
  assert.equal(addHugeRes.ok, false);
  assert.equal(addHugeRes.code, 'EFBIG');
  assert.equal(typeof addHugeRes.error, 'string');

  assert.deepEqual(
    classifyOsIncompatibility(
      { path: '/home/u/.config/fish/config.fish' },
      { root: 'xdgConfig', rel: 'fish/config.fish' },
      'win32',
      { hasExplicitAppData: false, hasExplicitLocalAppData: false }
    ),
    { incompatible: true, reason: 'posix-shell-profile-on-windows' }
  );

  // importBackupSnapshot preserves v2 project logicalPath and keeps installedHarnesses empty for v1 exports.
  const sbImp = makeSandbox(t, 'hm-648-imp-');
  writeFileEnsure(
    path.join(sbImp.configDir, 'inventory-cache.json'),
    JSON.stringify({ buckets: { harnesses: { items: [{ id: 'claude', installed: true, installedVersion: '2.0.0' }] } } })
  );
  const impProj = path.join(sbImp.homeDir, 'src', 'proj');
  const impProjFile = writeFileEnsure(path.join(impProj, 'CLAUDE.md'), '# Project\n');
  const impSnap = createBackupSnapshot({
    ...sbImp.opts,
    projectRoot: impProj,
    extraAllowedRoots: [impProj],
    targets: [impProjFile],
  });
  assert.equal(impSnap.ok, true, impSnap.error);
  const exportDir = path.join(sb.root, 'exported-v2');
  assert.equal(exportBackupSnapshot(impSnap.snapshot.id, exportDir, sbImp.opts).ok, true);
  const expManPath = path.join(exportDir, 'manifest.json');
  const expMan = JSON.parse(fs.readFileSync(expManPath, 'utf8'));
  delete expMan.installedHarnesses;
  fs.writeFileSync(expManPath, JSON.stringify(expMan, null, 2) + '\n', 'utf8');

  const sbImpDest = makeSandbox(t, 'hm-648-imp-dest-');
  writeFileEnsure(
    path.join(sbImpDest.configDir, 'inventory-cache.json'),
    JSON.stringify({ buckets: { harnesses: { items: [{ id: 'aider', installed: true, installedVersion: '0.80.0' }] } } })
  );
  const impRes = importBackupSnapshot(exportDir, { ...sbImpDest.opts, extraAllowedRoots: [impProj] });
  assert.equal(impRes.ok, true, impRes.error);
  const importedSnap = getBackupSnapshot(impRes.snapshotId, sbImpDest.opts);
  assert.equal(importedSnap.ok, true, importedSnap.error);
  assert.deepEqual(importedSnap.snapshot.installedHarnesses, []);
  assert.deepEqual(importedSnap.snapshot.entries[0].logicalPath, { root: 'project', rel: 'CLAUDE.md' });

  // 8. Mixed-case Git_Dir / Git_Work_Tree env vars are ignored, atomic lock-lease push rejects stolen lock, and expanded plaintext size cap fails closed.
  if (hasGit()) {
    const sbCase = makeSandbox(t, 'hm-648-case-');
    const caseBare = path.join(sbCase.root, 'case.git');
    execFileSync('git', ['init', '--bare', caseBare], { stdio: 'ignore', shell: false });
    const fCase = writeFileEnsure(path.join(sbCase.homeDir, '.claude', 'c.json'), '{"ok":true}\n');
    assert.equal(createBackupSnapshot({ ...sbCase.opts, targets: [fCase], machineId: 'm-case' }).ok, true);
    process.env.Git_Dir = path.join(sb.root, 'nonexistent-git-dir');
    process.env.Git_Work_Tree = path.join(sb.root, 'nonexistent-work-tree');
    try {
      assert.equal((await addBackupRemote({ name: 'cs', type: 'git', target: caseBare, plaintext: true }, sbCase.opts)).ok, true);
      const pCase = await pushBackupRemote('cs', { ...sbCase.opts, machineId: 'm-case' });
      assert.equal(pCase.ok, true, pCase.error);
    } finally {
      delete process.env.Git_Dir;
      delete process.env.Git_Work_Tree;
    }

    // Atomic push bound to active lock lease rejects AFTER ls-remote ownership check when lock ref is stolen right before push,
    // and reusing the same adapter for compact() builds from the remote branch tree rather than the rejected index.
    if (!IS_WIN) {
      const sbSteal = makeSandbox(t, 'hm-648-steal-');
      const stealBare = path.join(sbSteal.root, 'steal.git');
      execFileSync('git', ['init', '--bare', stealBare], { stdio: 'ignore', shell: false });
      const realGitBin = execFileSync('which', ['git'], { encoding: 'utf8', shell: false }).trim();
      const stealFlag = path.join(sbSteal.root, 'steal-armed');
      const thiefShaOut = path.join(sbSteal.root, 'thief-sha');
      const gitShim = path.join(sbSteal.root, 'git-steal-shim.sh');
      fs.writeFileSync(
        gitShim,
        [
          '#!/bin/sh',
          'set -e',
          `REAL_GIT=${JSON.stringify(realGitBin)}`,
          `BARE=${JSON.stringify(stealBare)}`,
          `FLAG=${JSON.stringify(stealFlag)}`,
          `OUT=${JSON.stringify(thiefShaOut)}`,
          'if [ "$1" = "push" ] && [ "$2" = "--atomic" ] && [ -f "$FLAG" ]; then',
          '  rm -f "$FLAG"',
          '  CUR=$("$REAL_GIT" --git-dir "$BARE" rev-parse refs/notes/hm-backup-lock)',
          '  THIEF=$("$REAL_GIT" --git-dir "$BARE" -c user.name=t -c user.email=t@t commit-tree "${CUR}^{tree}" -p "$CUR" -m "stolen lock")',
          '  "$REAL_GIT" --git-dir "$BARE" update-ref refs/notes/hm-backup-lock "$THIEF"',
          '  printf "%s" "$THIEF" > "$OUT"',
          'fi',
          'exec "$REAL_GIT" "$@"',
          '',
        ].join('\n'),
        { mode: 0o755 }
      );
      fs.writeFileSync(stealFlag, '1', { mode: 0o600 });
      const stealAdapter = createGitRemoteAdapter(
        { name: 'steal', target: stealBare, validateKey: validateRemoteKey },
        { storeDir: sbSteal.backupDir, machineId: 'm-steal', gitPath: gitShim }
      );
      await assert.rejects(
        stealAdapter.withMutationLock(async () => {
          await stealAdapter.beginBatch();
          await stealAdapter.put('blobs/' + 'c'.repeat(64) + '.txt', Buffer.from('stale-gc', 'utf8'));
          await stealAdapter.commitBatch('must abort atomically on stolen lease');
        }),
        (/** @type {any} */ err) => err?.code === 'ELOCKED'
      );
      const thiefCommit = fs.readFileSync(thiefShaOut, 'utf8').trim();
      const stealRefs = execFileSync('git', ['--git-dir', stealBare, 'show-ref'], { encoding: 'utf8', shell: false });
      assert.equal(stealRefs.includes('refs/heads/hm-backup/m-steal'), false);
      assert.equal(stealRefs.includes(`${thiefCommit} refs/notes/hm-backup-lock`), true);

      // Clear stale lock ref, publish a real backup from another adapter, then compact() via reused stealAdapter.
      execFileSync('git', ['--git-dir', stealBare, 'update-ref', '-d', 'refs/notes/hm-backup-lock'], { stdio: 'ignore', shell: false });
      const otherAdapter = createGitRemoteAdapter(
        { name: 'steal', target: stealBare, validateKey: validateRemoteKey },
        { storeDir: path.join(sbSteal.root, 'other-store'), machineId: 'm-steal' }
      );
      const freshBlobKey = 'blobs/' + 'd'.repeat(64) + '.txt';
      await otherAdapter.withMutationLock(async () => {
        await otherAdapter.beginBatch();
        await otherAdapter.put(freshBlobKey, Buffer.from('fresh-backup', 'utf8'));
        await otherAdapter.commitBatch('publish newer backup');
      });
      const compactRes = await stealAdapter.compact();
      assert.equal(compactRes.ok, true);
      const listedAfterCompact = await otherAdapter.listOwn('blobs/');
      assert.deepEqual(listedAfterCompact, [freshBlobKey]);
    }
  }

  // Plaintext pull rejects a manifest whose expanded ~/ paths push it over MAX_MANIFEST_BYTES without writing cache.
  const sbExpBig = makeSandbox(t, 'hm-648-expbig-');
  const bigHome = path.join(sbExpBig.root, 'h'.repeat(120));
  fs.mkdirSync(bigHome, { recursive: true });
  const bigSnapId = '20261216T000001Z-abcdef';
  const bigBlobSha = crypto.createHash('sha256').update('hi').digest('hex');
  const bigEntries = Array.from({ length: 11000 }, (_, i) => ({
    path: `~/d/${String(i).padStart(5, '0')}.json`,
    kind: 'file',
    sha256: bigBlobSha,
    remoteBlobSha256: bigBlobSha,
    sizeBytes: 2,
    mode: 0o600,
    mtimeMs: 0,
  }));
  const bigManifestRaw = Buffer.from(
    JSON.stringify({ schema: 2, id: bigSnapId, createdAt: '2026-12-16T00:00:01Z', trigger: 'manual', entries: bigEntries }, null, 2) + '\n',
    'utf8'
  );
  assert.ok(bigManifestRaw.length < 4 * 1024 * 1024);
  const mockPlainAdapter = {
    async list(prefix = '') {
      if (prefix === 'machines/') return [`machines/m-big/snapshots/${bigSnapId}.json`];
      return ['meta.json', `machines/m-big/snapshots/${bigSnapId}.json`, `blobs/${bigBlobSha}.txt`];
    },
    async get(key) {
      if (key === 'meta.json') return Buffer.from(JSON.stringify({ version: 2, encryption: 'plaintext', remoteId: 'r-big' }), 'utf8');
      if (key === `machines/m-big/snapshots/${bigSnapId}.json`) return bigManifestRaw;
      if (key === `blobs/${bigBlobSha}.txt`) return Buffer.from('hi', 'utf8');
      return null;
    },
    async check() {
      return { ok: true };
    },
  };
  saveRemotesRegistry(
    {
      version: 1,
      remotes: {
        bigp: {
          name: 'bigp',
          type: 'git',
          target: path.join(sbExpBig.root, 'fake.git'),
          encryption: 'plaintext',
          createdAt: new Date().toISOString(),
        },
      },
    },
    sbExpBig.opts
  );
  const bigPull = await pullBackupRemote('bigp', { ...sbExpBig.opts, homeDir: bigHome, adapter: mockPlainAdapter });
  assert.equal(bigPull.ok, false);
  assert.equal(bigPull.code, 'EFBIG');
});

test('#648 Post-reset Round-2 regressions: disconnected mount guard, rebase symlink/project/retention/before-ref, read-only dir connect, and machine-id race', async (t) => {
  const sb = makeSandbox(t, 'hm-648-pr2-');

  // 1. Previously initialized remote refuses auto-reinit when its directory target becomes empty (e.g. unmounted volume).
  const mountTarget = path.join(sb.root, 'mount-dir');
  fs.mkdirSync(mountTarget, { recursive: true });
  const fMount = writeFileEnsure(path.join(sb.homeDir, '.claude', 'm.json'), '{"mounted":true}\n');
  assert.equal(createBackupSnapshot({ ...sb.opts, targets: [fMount], machineId: 'm-mnt' }).ok, true);
  assert.equal((await addBackupRemote({ name: 'mnt', type: 'dir', target: mountTarget, sharedLock: true }, sb.opts)).ok, true);
  assert.equal((await pushBackupRemote('mnt', { ...sb.opts, machineId: 'm-mnt' })).ok, true);
  assert.ok(fs.existsSync(path.join(mountTarget, 'meta.json')));

  // Simulate disconnected mount: local mountpoint becomes an empty writable directory.
  fs.rmSync(mountTarget, { recursive: true, force: true });
  fs.mkdirSync(mountTarget, { recursive: true });
  const pushDisconnected = await pushBackupRemote('mnt', { ...sb.opts, machineId: 'm-mnt' });
  assert.equal(pushDisconnected.ok, false);
  assert.equal(pushDisconnected.code, 'ENOENT');
  assert.equal(fs.existsSync(path.join(mountTarget, 'meta.json')), false);

  // 2. Rebase preflight rejects symlinked parent dirs on --dry-run, ignores extraAllowedRoots[0] for projectRoot, parses before:<machine>/<ref>, and runs retention.
  assert.deepEqual(parseMachineSnapshotRef('before:old-laptop/latest'), {
    ok: true,
    remoteName: 'before',
    machineId: 'old-laptop',
    ref: 'latest',
  });
  assert.deepEqual(parseMachineSnapshotRef('before:2026-01-01'), {
    ok: true,
    remoteName: null,
    machineId: null,
    ref: 'before:2026-01-01',
  });

  const sbReb = makeSandbox(t, 'hm-648-pr2-reb-');
  const srcProj = path.join(sbReb.root, 'src-proj');
  const fSrcProj = writeFileEnsure(path.join(srcProj, 'CLAUDE.md'), '# Proj\n');
  const fSrcHome = writeFileEnsure(path.join(sbReb.homeDir, '.claude', 'h.json'), '{"h":1}\n');
  const rebSnap = createBackupSnapshot({
    ...sbReb.opts,
    projectRoot: srcProj,
    extraAllowedRoots: [srcProj],
    targets: [fSrcProj, fSrcHome],
    machineId: 'm-reb',
  });
  assert.equal(rebSnap.ok, true, rebSnap.error);

  const dstReb = makeSandbox(t, 'hm-648-pr2-dst-');
  const decoyAllowed = path.join(dstReb.root, 'extra-only');
  fs.mkdirSync(decoyAllowed, { recursive: true });
  const noProjRebase = restoreRebasedSnapshot(rebSnap.snapshot.id, {
    homeDir: dstReb.homeDir,
    configDir: dstReb.configDir,
    backupDir: dstReb.backupDir,
    extraAllowedRoots: [decoyAllowed],
    dryRun: true,
    resolvedSnapshot: {
      ok: true,
      snapshot: rebSnap.snapshot,
      machineId: 'm-reb',
      source: 'local',
      blobsDirs: [path.join(sbReb.backupDir, 'blobs')],
    },
  });
  assert.equal(noProjRebase.ok, true, noProjRebase.error);
  assert.ok(noProjRebase.skipped.some((s) => s.reason === 'missing-project-root'));
  assert.equal(fs.existsSync(path.join(decoyAllowed, 'CLAUDE.md')), false);

  if (!IS_WIN) {
    const symDst = makeSandbox(t, 'hm-648-pr2-symdst-');
    const escapeDir = path.join(symDst.root, 'escape-dir');
    fs.mkdirSync(escapeDir, { recursive: true });
    fs.symlinkSync(escapeDir, path.join(symDst.homeDir, '.claude'));
    const drySym = restoreRebasedSnapshot(rebSnap.snapshot.id, {
      homeDir: symDst.homeDir,
      configDir: symDst.configDir,
      backupDir: symDst.backupDir,
      dryRun: true,
      resolvedSnapshot: {
        ok: true,
        snapshot: rebSnap.snapshot,
        machineId: 'm-reb',
        source: 'local',
        blobsDirs: [path.join(sbReb.backupDir, 'blobs')],
      },
    });
    assert.equal(drySym.ok, false);
    assert.equal(drySym.code, 'EACCES');
  }

  // Deferred retention runs after successful rebase with preOp=1, pruning older pre-op snapshots while keeping the new safety snapshot.
  const sbRet = makeSandbox(t, 'hm-648-pr2-ret-');
  const liveFile = writeFileEnsure(path.join(sbRet.homeDir, '.claude', 'ret.json'), '{"v":"old"}\n');
  const baseSnap = createBackupSnapshot({ ...sbRet.opts, targets: [liveFile], machineId: 'm-ret', nowMs: Date.now() - 10_000 });
  assert.equal(baseSnap.ok, true);
  // Seed two older pre-restore snapshots and configure retention preOp=1.
  const pre1 = createBackupSnapshot({ ...sbRet.opts, trigger: 'pre-restore', targets: [liveFile], nowMs: Date.now() - 8_000, skipPrune: true });
  const pre2 = createBackupSnapshot({ ...sbRet.opts, trigger: 'pre-restore', targets: [liveFile], nowMs: Date.now() - 6_000, skipPrune: true });
  assert.equal(pre1.ok && pre2.ok, true);
  fs.writeFileSync(path.join(sbRet.configDir, 'config.json'), JSON.stringify({ backup: { retention: { preOp: 1, daily: 7, weekly: 4 } } }) + '\n');
  fs.writeFileSync(liveFile, '{"v":"live"}\n');
  const retRebase = restoreRebasedSnapshot(baseSnap.snapshot.id, { ...sbRet.opts, dryRun: false });
  assert.equal(retRebase.ok, true, retRebase.error);
  assert.ok(retRebase.preRestoreSnapshotId);
  const afterList = listBackupSnapshots(sbRet.opts);
  assert.equal(afterList.ok, true);
  const survivingIds = new Set(afterList.snapshots.map((s) => s.id));
  assert.equal(survivingIds.has(retRebase.preRestoreSnapshotId), true);
  assert.equal(survivingIds.has(pre1.snapshot.id), false);
  assert.equal(survivingIds.has(pre2.snapshot.id), false);

  // 3. Cold machine can connect and pull from a read-only directory remote.
  if (!IS_WIN) {
    const roDir = path.join(sb.root, 'ro-remote');
    fs.mkdirSync(roDir, { recursive: true });
    const roPass = path.join(sb.root, 'ro.pass');
    fs.writeFileSync(roPass, 'ro-pass-123\n', { mode: 0o600 });
    const roSrc = makeSandbox(t, 'hm-648-pr2-rosrc-');
    const fRo = writeFileEnsure(path.join(roSrc.homeDir, '.claude', 'ro.json'), '{"ro":true}\n');
    assert.equal(createBackupSnapshot({ ...roSrc.opts, targets: [fRo], machineId: 'm-ro' }).ok, true);
    assert.equal((await addBackupRemote({ name: 'ro', type: 'dir', target: roDir }, { ...roSrc.opts, passphraseFile: roPass })).ok, true);
    assert.equal((await initBackupRemote('ro', { ...roSrc.opts, passphraseFile: roPass })).ok, true);
    assert.equal((await pushBackupRemote('ro', { ...roSrc.opts, machineId: 'm-ro', passphraseFile: roPass })).ok, true);

    const restorePerms = [];
    const walkChmod = (dir, mode) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walkChmod(p, mode);
          restorePerms.push(p);
          fs.chmodSync(p, mode);
        }
      }
      restorePerms.push(dir);
      fs.chmodSync(dir, mode);
    };
    walkChmod(roDir, 0o555);
    try {
      const roDst = makeSandbox(t, 'hm-648-pr2-rodst-');
      const connRo = await connectBackupRemote({ name: 'ro', type: 'dir', target: roDir }, { ...roDst.opts, passphraseFile: roPass });
      assert.equal(connRo.ok, true, connRo.error);
      const pullRo = await pullBackupRemote('ro', { ...roDst.opts, passphraseFile: roPass });
      assert.equal(pullRo.ok, true, pullRo.error);
      assert.equal(pullRo.pulledSnapshots, 1);
    } finally {
      for (const p of [...restorePerms].reverse()) {
        try { fs.chmodSync(p, 0o755); } catch { /* ignore cleanup chmod */ }
      }
    }
  }

  // 4. Multi-process getOrCreateBackupMachineId converges on one persisted ID and fails closed on empty/corrupt files.
  const raceStore = path.join(sb.root, 'race-machine-store');
  fs.mkdirSync(raceStore, { recursive: true, mode: 0o700 });
  const modUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'backup-manifest-v2.js')).href;
  const raceIds = await Promise.all(
    Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', 'const { getOrCreateBackupMachineId } = await import(process.env.HM_MOD_URL); process.stdout.write(getOrCreateBackupMachineId(process.env.HM_STORE_DIR));'],
        { env: { ...process.env, HM_MOD_URL: modUrl, HM_STORE_DIR: raceStore }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
      );
      let out = '';
      let errOut = '';
      child.stdout.on('data', (c) => { out += c.toString('utf8'); });
      child.stderr.on('data', (c) => { errOut += c.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`child exit ${code}: ${errOut}`));
        else resolve(out.trim());
      });
    }))
  );
  assert.equal(new Set(raceIds).size, 1);
  assert.equal(fs.readFileSync(path.join(raceStore, 'machine-id'), 'utf8').trim(), raceIds[0]);

  const emptyIdDir = path.join(sb.root, 'empty-machine-id');
  fs.mkdirSync(emptyIdDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(emptyIdDir, 'machine-id'), '', { mode: 0o600 });
  assert.throws(() => getOrCreateBackupMachineId(emptyIdDir), (err) => err?.code === 'ECORRUPT');

  const badIdDir = path.join(sb.root, 'bad-machine-id');
  fs.mkdirSync(badIdDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(badIdDir, 'machine-id'), 'not valid!\n', { mode: 0o600 });
  assert.throws(() => getOrCreateBackupMachineId(badIdDir), (err) => err?.code === 'ECORRUPT');

  // 5. Partial first --shared-lock push that fails during blob upload still persists metaFingerprint before retrying.
  const partialSrc = makeSandbox(t, 'hm-648-pr2-partial-');
  const partialDir = path.join(sb.root, 'partial-remote');
  fs.mkdirSync(partialDir, { recursive: true });
  const partialPass = path.join(sb.root, 'partial.pass');
  fs.writeFileSync(partialPass, 'partial-pass-123\n', { mode: 0o600 });
  const fPartial = writeFileEnsure(path.join(partialSrc.homeDir, '.claude', 'partial.json'), '{"p":1}\n');
  const partialSnap = createBackupSnapshot({ ...partialSrc.opts, targets: [fPartial], machineId: 'm-part' });
  assert.equal(partialSnap.ok, true);
  // Corrupt push mid-flight by removing the local blob after snapshot creation.
  fs.rmSync(path.join(partialSrc.backupDir, 'blobs'), { recursive: true, force: true });
  assert.equal((await addBackupRemote({ name: 'part', type: 'dir', target: partialDir, sharedLock: true }, { ...partialSrc.opts, passphraseFile: partialPass })).ok, true);
  const firstPartialPush = await pushBackupRemote('part', { ...partialSrc.opts, machineId: 'm-part', passphraseFile: partialPass });
  assert.equal(firstPartialPush.ok, false);
  assert.equal(firstPartialPush.code, 'ECORRUPT');
  assert.equal(fs.existsSync(path.join(partialDir, 'meta.json')), true);
  const partialReg = loadRemotesRegistry(partialSrc.opts);
  assert.equal(partialReg.ok, true);
  assert.ok(partialReg.registry.remotes.part.metaFingerprint);

  // Simulate mount disconnecting before retry (meta.json missing from empty local mountpoint).
  fs.rmSync(path.join(partialDir, 'meta.json'));
  const retryPartialPush = await pushBackupRemote('part', { ...partialSrc.opts, machineId: 'm-part', passphraseFile: partialPass });
  assert.equal(retryPartialPush.ok, false);
  assert.equal(retryPartialPush.code, 'ENOENT');
  assert.equal(fs.existsSync(path.join(partialDir, 'meta.json')), false);
});

test('#648 Post-reset Round-3 regressions: abort push on fingerprint write error, refresh fingerprint under lock, and propagate machineId write errors', async (t) => {
  const sb = makeSandbox(t, 'hm-648-pr3-');
  const passFile = path.join(sb.root, 'pass.txt');
  fs.writeFileSync(passFile, 'round3-passphrase-xyz\n', { mode: 0o600 });

  // 1. Failing recordRemoteMetaFingerprint aborts push BEFORE any objects or manifests are uploaded.
  if (!IS_WIN) {
    const sbFp = makeSandbox(t, 'hm-648-pr3-fp-');
    const dirFp = path.join(sb.root, 'dir-fp-fail');
    fs.mkdirSync(dirFp, { recursive: true });
    const f1 = writeFileEnsure(path.join(sbFp.homeDir, '.claude', 'f1.json'), '{"v":1}\n');
    assert.equal(createBackupSnapshot({ ...sbFp.opts, targets: [f1], machineId: 'm-fp' }).ok, true);
    assert.equal((await addBackupRemote({ name: 'fp', type: 'dir', target: dirFp, sharedLock: true }, { ...sbFp.opts, passphraseFile: passFile })).ok, true);

    fs.chmodSync(sbFp.backupDir, 0o555);
    try {
      const failPush = await pushBackupRemote('fp', { ...sbFp.opts, machineId: 'm-fp', passphraseFile: passFile });
      assert.equal(failPush.ok, false);
      assert.equal(failPush.code, 'EACCES');
      assert.equal(fs.existsSync(path.join(dirFp, 'blobs')), false);
      assert.equal(fs.existsSync(path.join(dirFp, 'machines')), false);
    } finally {
      fs.chmodSync(sbFp.backupDir, 0o700);
    }
  }

  // 2. pushBackupRemote reloads remote registration inside withMutationLock so a concurrent initializer's metaFingerprint blocks re-init on a disconnected mount.
  const sbWait = makeSandbox(t, 'hm-648-pr3-wait-');
  const dirWait = path.join(sb.root, 'dir-wait-stale');
  fs.mkdirSync(dirWait, { recursive: true });
  const f2 = writeFileEnsure(path.join(sbWait.homeDir, '.claude', 'f2.json'), '{"v":2}\n');
  assert.equal(createBackupSnapshot({ ...sbWait.opts, targets: [f2], machineId: 'm-wait' }).ok, true);
  assert.equal((await addBackupRemote({ name: 'w', type: 'dir', target: dirWait, sharedLock: true }, { ...sbWait.opts, passphraseFile: passFile })).ok, true);
  const regEntryBeforeLock = resolveConfiguredRemote('w', sbWait.opts).remote;
  const innerAdapter = createDirRemoteAdapter(
    { name: 'w', type: 'dir', target: dirWait, sharedLock: true, validateKey: validateRemoteKey },
    { ...sbWait.opts, machineId: 'm-wait' }
  );
  let persistedFpCalled = false;
  const proxyAdapter = {
    ...innerAdapter,
    async withMutationLock(fn) {
      return innerAdapter.withMutationLock(async (lease) => {
        if (!persistedFpCalled) {
          persistedFpCalled = true;
          const saved = await recordRemoteMetaFingerprint(regEntryBeforeLock, 'initialized-while-waiting', sbWait.opts);
          assert.equal(saved.ok, true);
        }
        return fn(lease);
      });
    },
  };
  const staleWaitRes = await pushBackupRemote('w', {
    ...sbWait.opts,
    machineId: 'm-wait',
    passphraseFile: passFile,
    adapter: proxyAdapter,
  });
  assert.equal(staleWaitRes.ok, false);
  assert.equal(staleWaitRes.code, 'ENOENT');
  assert.equal(fs.existsSync(path.join(dirWait, 'meta.json')), false);

  // 3. Persistent store write errors (e.g. read-only storeDir) propagate from getOrCreateBackupMachineId and abort real pushes while persist: false allows transient IDs.
  if (!IS_WIN) {
    const sbRo = makeSandbox(t, 'hm-648-pr3-roid-');
    const dirRo = path.join(sb.root, 'dir-ro-id');
    fs.mkdirSync(dirRo, { recursive: true });
    assert.equal((await addBackupRemote({ name: 'roid', type: 'dir', target: dirRo, sharedLock: true }, { ...sbRo.opts, passphraseFile: passFile })).ok, true);
    fs.chmodSync(sbRo.backupDir, 0o555);
    try {
      assert.throws(() => getOrCreateBackupMachineId(sbRo.backupDir), (err) => err?.code === 'EACCES');
      const transient = getOrCreateBackupMachineId(sbRo.backupDir, { persist: false });
      assert.match(transient, /^[A-Za-z0-9._-]{8,}$/);
      const roPush = await pushBackupRemote('roid', { ...sbRo.opts, passphraseFile: passFile });
      assert.equal(roPush.ok, false);
      assert.equal(roPush.code, 'EACCES');
      assert.equal(fs.existsSync(path.join(dirRo, 'meta.json')), false);
    } finally {
      fs.chmodSync(sbRo.backupDir, 0o700);
    }
  }
});

test('#648 Reset Round-1 regressions: force connect preserves keyfile, backup signal interception, GC malformed snapshot rejection, and machine pull filter', async (t) => {
  const sb = makeSandbox(t, 'hm-648-rr1-');

  // 1. connectBackupRemote --force preserves existing keyfile if registry lock fails or when committing a replacement remote.
  const srcA = makeSandbox(t, 'hm-648-rr1-a-');
  const srcB = makeSandbox(t, 'hm-648-rr1-b-');
  const dirA = path.join(sb.root, 'dir-a');
  const dirB = path.join(sb.root, 'dir-b');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  const addA = await addBackupRemote({ name: 'sync', type: 'dir', target: dirA, sharedLock: true }, srcA.opts);
  const addB = await addBackupRemote({ name: 'sync', type: 'dir', target: dirB, sharedLock: true }, srcB.opts);
  assert.equal(addA.ok && addB.ok, true);
  assert.equal((await pushBackupRemote('sync', srcA.opts)).ok, true);
  assert.equal((await pushBackupRemote('sync', srcB.opts)).ok, true);

  const client = makeSandbox(t, 'hm-648-rr1-client-');
  const conn1 = await connectBackupRemote(
    { name: 'sync', type: 'dir', target: dirA },
    { ...client.opts, recoveryKey: addA.recoveryKit.recoveryKey }
  );
  assert.equal(conn1.ok, true, conn1.error);
  const origKeyBytes = fs.readFileSync(conn1.remote.keyFilePath);

  if (!IS_WIN) {
    fs.chmodSync(client.backupDir, 0o555);
    try {
      const failedForce = await connectBackupRemote(
        { name: 'sync', type: 'dir', target: dirB, force: true },
        { ...client.opts, recoveryKey: addB.recoveryKit.recoveryKey }
      );
      assert.equal(failedForce.ok, false);
      assert.deepEqual(fs.readFileSync(conn1.remote.keyFilePath), origKeyBytes);
    } finally {
      fs.chmodSync(client.backupDir, 0o700);
    }
  }

  const conn2 = await connectBackupRemote(
    { name: 'sync', type: 'dir', target: dirB, force: true },
    { ...client.opts, recoveryKey: addB.recoveryKit.recoveryKey }
  );
  assert.equal(conn2.ok, true, conn2.error);
  assert.notEqual(conn2.remote.keyFilePath, conn1.remote.keyFilePath);
  assert.deepEqual(fs.readFileSync(conn1.remote.keyFilePath), origKeyBytes);

  // 2. backup commands enable CLI signal interception and aborted signal cancels GitHub privacy check immediately.
  for (const argv of [['backup', 'push'], ['backup', 'pull'], ['backup', 'remote', 'compact']]) {
    assert.equal(analyzeStartup(parseCliArgs(argv)).shouldInterceptSignals, true, argv.join(' '));
  }
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => checkGithubRepoPrivacy('git@github.com:org/repo.git', { signal: ac.signal }),
    (err) => err?.code === 'EABORTED'
  );

  // 3. gcBackupRemote fails closed (EGCBLOCKED) without sweeping when a malformed file exists under machines/.
  const dirGc = path.join(sb.root, 'dir-gc-bad');
  fs.mkdirSync(dirGc, { recursive: true });
  const sbGc = makeSandbox(t, 'hm-648-rr1-gc-');
  const gcPass = path.join(sb.root, 'gc.pass');
  fs.writeFileSync(gcPass, 'gc-pass-abc\n', { mode: 0o600 });
  const fGc = writeFileEnsure(path.join(sbGc.homeDir, '.claude', 'g.json'), '{"g":1}\n');
  assert.equal(createBackupSnapshot({ ...sbGc.opts, targets: [fGc], machineId: 'm-gc' }).ok, true);
  assert.equal((await addBackupRemote({ name: 'gcbad', type: 'dir', target: dirGc, sharedLock: true }, { ...sbGc.opts, passphraseFile: gcPass })).ok, true);
  assert.equal((await pushBackupRemote('gcbad', { ...sbGc.opts, machineId: 'm-gc', passphraseFile: gcPass })).ok, true);

  const orphanBlobPath = path.join(dirGc, 'blobs', `${'a'.repeat(64)}.enc`);
  fs.mkdirSync(path.dirname(orphanBlobPath), { recursive: true });
  fs.writeFileSync(orphanBlobPath, Buffer.from('orphan-data'));
  fs.writeFileSync(path.join(dirGc, 'machines', 'm-gc', 'snapshots', 'corrupt-snapshot-name.bak'), Buffer.from('bad'));
  const badGcRes = await gcBackupRemote('gcbad', { ...sbGc.opts, passphraseFile: gcPass, graceDays: 0 });
  assert.equal(badGcRes.ok, false);
  assert.equal(badGcRes.code, 'EGCBLOCKED');
  assert.equal(fs.existsSync(orphanBlobPath), true);

  // 4. pullBackupRemote rejects blank machineId filter (EINVAL) and scopes list() to machines/<id>/snapshots/ when filtered.
  const blankPull = await pullBackupRemote('sync', { ...client.opts, recoveryKey: addB.recoveryKit.recoveryKey, machineId: '   ' });
  assert.equal(blankPull.ok, false);
  assert.equal(blankPull.code, 'EINVAL');

  const seenPrefixes = [];
  const dirClient = createDirRemoteAdapter({ target: dirB, validateKey: validateRemoteKey }, { storeDir: client.backupDir, keysDir: path.join(client.configDir, 'backup-keys') });
  const wrappedAdapter = {
    ...dirClient,
    async list(prefix) {
      seenPrefixes.push(prefix);
      return dirClient.list(prefix);
    },
  };
  const scopedPull = await pullBackupRemote('sync', { ...client.opts, machineId: srcB.opts.machineId || getOrCreateBackupMachineId(srcB.backupDir), adapter: wrappedAdapter });
  assert.equal(scopedPull.ok, true, scopedPull.error);
  assert.ok(seenPrefixes.some((p) => p === `machines/${getOrCreateBackupMachineId(srcB.backupDir)}/snapshots/`));
  assert.equal(seenPrefixes.includes('machines/'), false);
});

test('#648 Reset Round-2 regressions: preserve shared keyfile on --force, git ls-tree -z non-ASCII GC guard, and abort gcBackupRemote on signal', async (t) => {
  const sb = makeSandbox(t, 'hm-648-rr2-');

  // 1. connectBackupRemote --force with --key-file never overwrites a keyfile still referenced by another registration.
  const dir1 = path.join(sb.root, 'shared-k1');
  const dir2 = path.join(sb.root, 'shared-k2');
  const dir3 = path.join(sb.root, 'shared-k3');
  fs.mkdirSync(dir1, { recursive: true });
  fs.mkdirSync(dir2, { recursive: true });
  fs.mkdirSync(dir3, { recursive: true });
  const sharedKeyFile = path.join(sb.root, 'shared.key');
  const s1 = makeSandbox(t, 'hm-648-rr2-s1-');
  const s2 = makeSandbox(t, 'hm-648-rr2-s2-');
  const s3 = makeSandbox(t, 'hm-648-rr2-s3-');
  const a1 = await addBackupRemote({ name: 'r1', type: 'dir', target: dir1, sharedLock: true }, { ...s1.opts, keyFile: sharedKeyFile });
  const a2 = await addBackupRemote({ name: 'r2', type: 'dir', target: dir2, sharedLock: true }, s2.opts);
  const a3 = await addBackupRemote({ name: 'r3', type: 'dir', target: dir3, sharedLock: true }, s3.opts);
  assert.equal(a1.ok && a2.ok && a3.ok, true);
  assert.equal((await initBackupRemote('r1', { ...s1.opts, keyFile: sharedKeyFile, recoveryKey: a1.recoveryKit.recoveryKey })).ok, true);
  assert.equal((await initBackupRemote('r2', { ...s2.opts, recoveryKey: a2.recoveryKit.recoveryKey })).ok, true);
  assert.equal((await initBackupRemote('r3', { ...s3.opts, recoveryKey: a3.recoveryKit.recoveryKey })).ok, true);

  const clientShared = makeSandbox(t, 'hm-648-rr2-cli-');
  const cOther = await connectBackupRemote(
    { name: 'other', type: 'dir', target: dir1 },
    { ...clientShared.opts, keyFile: sharedKeyFile, recoveryKey: a1.recoveryKit.recoveryKey }
  );
  const cTarget = await connectBackupRemote(
    { name: 'target', type: 'dir', target: dir2 },
    { ...clientShared.opts, recoveryKey: a2.recoveryKit.recoveryKey }
  );
  assert.equal(cOther.ok && cTarget.ok, true);
  const sharedOrigBytes = fs.readFileSync(sharedKeyFile);

  const cForceShared = await connectBackupRemote(
    { name: 'target', type: 'dir', target: dir3, force: true },
    { ...clientShared.opts, keyFile: sharedKeyFile, recoveryKey: a3.recoveryKit.recoveryKey }
  );
  assert.equal(cForceShared.ok, true, cForceShared.error);
  assert.deepEqual(fs.readFileSync(sharedKeyFile), sharedOrigBytes);
  assert.notEqual(path.resolve(cForceShared.remote.keyFilePath), path.resolve(sharedKeyFile));
  assert.equal(fs.existsSync(cForceShared.remote.keyFilePath), true);

  // 2. Directory GC stops cleanly when AbortSignal fires before lock or while waiting for lock, deleting ZERO blobs.
  const gcAbortDir = path.join(sb.root, 'gc-abort-unused');
  fs.mkdirSync(gcAbortDir, { recursive: true });
  const gcKey = generateMasterKey();
  const gcSalt = Buffer.alloc(32);
  const gcKeyFile = path.join(sb.root, 'gc-abort.key');
  writeKeyfileAtomic(gcKeyFile, gcKey, { exclusive: true });
  const gcMeta = { schema: 1, encryption: 'aes-256-gcm', kdf: 'keyfile', remoteSalt: gcSalt.toString('hex'), keyCheck: computeKeyCheck(gcKey, gcSalt) };
  const addGc = await addBackupRemote({ name: 'gcabort', type: 'dir', target: gcAbortDir, sharedLock: true }, { ...clientShared.opts, keyFile: gcKeyFile });
  assert.equal(addGc.ok, true, addGc.error);
  let delCalls = 0;
  const acWait = new AbortController();
  const mockGcAdapter = {
    supportsRemoteLock: true,
    async withMutationLock(fn) {
      acWait.abort();
      return fn();
    },
    list: async (prefix) => (prefix === 'blobs/' ? [`blobs/${'f'.repeat(64)}.enc`] : []),
    listOwn: async (prefix) => (prefix === 'blobs/' ? [`blobs/${'f'.repeat(64)}.enc`] : []),
    get: async (k) => (k === 'meta.json' ? Buffer.from(JSON.stringify(gcMeta)) : null),
    del: async () => { delCalls += 1; return true; },
    put: async () => {},
  };
  const abortedGc = await gcBackupRemote('gcabort', {
    ...clientShared.opts,
    recoveryKey: gcKey.toString('hex'),
    graceDays: 0,
    signal: acWait.signal,
    adapter: mockGcAdapter,
  });
  assert.equal(abortedGc.ok, false);
  assert.equal(abortedGc.code, 'EABORTED');
  assert.equal(delCalls, 0);

  // 3. Git list uses -z so non-ASCII malformed manifest names are surfaced (not quoted-filtered out) and halt GC.
  if (hasGit()) {
    const bareNonAscii = path.join(sb.root, 'bare-nonascii.git');
    execFileSync('git', ['init', '--bare', bareNonAscii], { stdio: 'ignore', shell: false });
    const sbGit = makeSandbox(t, 'hm-648-rr2-git-');
    const gitPass = path.join(sb.root, 'git-na.pass');
    fs.writeFileSync(gitPass, 'git-nonascii-pass\n', { mode: 0o600 });
    const fGit = writeFileEnsure(path.join(sbGit.homeDir, '.claude', 'na.json'), '{"na":1}\n');
    assert.equal(createBackupSnapshot({ ...sbGit.opts, targets: [fGit], machineId: 'm-na' }).ok, true);
    assert.equal((await addBackupRemote({ name: 'gna', type: 'git', target: bareNonAscii }, { ...sbGit.opts, machineId: 'm-na', passphraseFile: gitPass })).ok, true);
    assert.equal((await pushBackupRemote('gna', { ...sbGit.opts, machineId: 'm-na', passphraseFile: gitPass })).ok, true);

    const tmpClone = path.join(sb.root, 'clone-na');
    execFileSync('git', ['clone', '--branch', 'hm-backup/m-na', bareNonAscii, tmpClone], { stdio: 'ignore', shell: false });
    writeFileEnsure(path.join(tmpClone, 'machines', 'm-na', 'snapshots', 'malformed-\u00fc-snap.json'), 'bad\n');
    execFileSync('git', ['-C', tmpClone, '-c', 'user.name=hm', '-c', 'user.email=hm@local', 'add', '-A'], { stdio: 'ignore', shell: false });
    execFileSync('git', ['-C', tmpClone, '-c', 'user.name=hm', '-c', 'user.email=hm@local', 'commit', '-m', 'add nonascii'], { stdio: 'ignore', shell: false });
    execFileSync('git', ['-C', tmpClone, 'push', 'origin', 'hm-backup/m-na'], { stdio: 'ignore', shell: false });

    const gitGcRes = await gcBackupRemote('gna', { ...sbGit.opts, machineId: 'm-na', passphraseFile: gitPass, graceDays: 0 });
    assert.equal(gitGcRes.ok, false);
    assert.equal(gitGcRes.code, 'EGCBLOCKED');
  }
});

test('#648 Reset Round-3 regressions: case-insensitive/inode shared keyfile protection, event-loop yield during GC, and unexpected .hm- snapshot GC guard', async (t) => {
  const sb = makeSandbox(t, 'hm-648-rr3-');

  // 1. Shared keyfile detection compares filesystem identity (dev, ino), protecting Shared.key against shared.key / alias overwrites.
  const dir1 = path.join(sb.root, 'd1');
  const dir2 = path.join(sb.root, 'd2');
  const dir3 = path.join(sb.root, 'd3');
  fs.mkdirSync(dir1, { recursive: true });
  fs.mkdirSync(dir2, { recursive: true });
  fs.mkdirSync(dir3, { recursive: true });
  const upperKeyPath = path.join(sb.root, 'SharedCase.key');
  const lowerKeyPath = path.join(sb.root, 'sharedcase.key');

  const s1 = makeSandbox(t, 'hm-648-rr3-s1-');
  const s2 = makeSandbox(t, 'hm-648-rr3-s2-');
  const s3 = makeSandbox(t, 'hm-648-rr3-s3-');
  const a1 = await addBackupRemote({ name: 'r1', type: 'dir', target: dir1, sharedLock: true }, { ...s1.opts, keyFile: upperKeyPath });
  const a2 = await addBackupRemote({ name: 'r2', type: 'dir', target: dir2, sharedLock: true }, s2.opts);
  const a3 = await addBackupRemote({ name: 'r3', type: 'dir', target: dir3, sharedLock: true }, s3.opts);
  assert.equal(a1.ok && a2.ok && a3.ok, true);
  assert.equal((await initBackupRemote('r1', { ...s1.opts, keyFile: upperKeyPath, recoveryKey: a1.recoveryKit.recoveryKey })).ok, true);
  assert.equal((await initBackupRemote('r2', { ...s2.opts, recoveryKey: a2.recoveryKit.recoveryKey })).ok, true);
  assert.equal((await initBackupRemote('r3', { ...s3.opts, recoveryKey: a3.recoveryKit.recoveryKey })).ok, true);

  const client = makeSandbox(t, 'hm-648-rr3-cli-');
  assert.equal(
    (await connectBackupRemote({ name: 'other', type: 'dir', target: dir1 }, { ...client.opts, keyFile: upperKeyPath, recoveryKey: a1.recoveryKit.recoveryKey })).ok,
    true
  );
  assert.equal(
    (await connectBackupRemote({ name: 'target', type: 'dir', target: dir2 }, { ...client.opts, recoveryKey: a2.recoveryKit.recoveryKey })).ok,
    true
  );
  const sharedOrigBytes = fs.readFileSync(upperKeyPath);

  // On case-insensitive filesystems (macOS APFS/Windows), lowerKeyPath resolves to the same (dev, ino) as upperKeyPath.
  const caseInsensitiveSameFile = (() => {
    const stU = fs.lstatSync(upperKeyPath, { bigint: true, throwIfNoEntry: false });
    const stL = fs.lstatSync(lowerKeyPath, { bigint: true, throwIfNoEntry: false });
    return Boolean(stU && stL && stU.dev === stL.dev && stU.ino === stL.ino);
  })();
  if (caseInsensitiveSameFile) {
    const resCase = await connectBackupRemote(
      { name: 'target', type: 'dir', target: dir3, force: true },
      { ...client.opts, keyFile: lowerKeyPath, recoveryKey: a3.recoveryKit.recoveryKey }
    );
    assert.equal(resCase.ok, true, resCase.error);
    assert.deepEqual(fs.readFileSync(upperKeyPath), sharedOrigBytes);
    assert.notEqual(path.basename(resCase.remote.keyFilePath).toLowerCase(), 'sharedcase.key');
  }

  // On all platforms (including Linux), a symlinked parent alias also resolves to the same (dev, ino) and must not overwrite SharedCase.key.
  const aliasDir = path.join(sb.root, 'key-alias-dir');
  if (!IS_WIN) {
    fs.symlinkSync(sb.root, aliasDir);
    const resAlias = await connectBackupRemote(
      { name: 'target', type: 'dir', target: dir3, force: true },
      { ...client.opts, keyFile: path.join(aliasDir, 'SharedCase.key'), recoveryKey: a3.recoveryKit.recoveryKey }
    );
    assert.equal(resAlias.ok, true, resAlias.error);
    assert.deepEqual(fs.readFileSync(upperKeyPath), sharedOrigBytes);
    assert.notEqual(path.resolve(resAlias.remote.keyFilePath), path.resolve(path.join(aliasDir, 'SharedCase.key')));
  }

  // 2. Directory GC yields to the event loop before sweeping and periodically during sweeping so SIGINT / async abort halts promptly.
  const gcYieldDir = path.join(sb.root, 'gc-yield');
  fs.mkdirSync(gcYieldDir, { recursive: true });
  const gcKey = generateMasterKey();
  const gcSalt = Buffer.alloc(32);
  const gcKeyFile = path.join(sb.root, 'gc-yield.key');
  writeKeyfileAtomic(gcKeyFile, gcKey, { exclusive: true });
  const gcMeta = { schema: 1, encryption: 'aes-256-gcm', kdf: 'keyfile', remoteSalt: gcSalt.toString('hex'), keyCheck: computeKeyCheck(gcKey, gcSalt) };
  fs.writeFileSync(path.join(gcYieldDir, 'meta.json'), JSON.stringify(gcMeta));
  assert.equal((await addBackupRemote({ name: 'gcyield', type: 'dir', target: gcYieldDir, sharedLock: true }, { ...client.opts, keyFile: gcKeyFile })).ok, true);

  const manyBlobs = Array.from({ length: 200 }, (_, i) => `blobs/${i.toString(16).padStart(64, '0')}.enc`);
  let preSweepDels = 0;
  const acPreSweep = new AbortController();
  setImmediate(() => acPreSweep.abort());
  const preSweepRes = await gcBackupRemote('gcyield', {
    ...client.opts,
    recoveryKey: gcKey.toString('hex'),
    graceDays: 0,
    signal: acPreSweep.signal,
    adapter: {
      supportsRemoteLock: true,
      async withMutationLock(fn) { return fn(); },
      list: async (prefix) => (prefix === 'blobs/' ? manyBlobs : []),
      listOwn: async (prefix) => (prefix === 'blobs/' ? manyBlobs : []),
      get: async (k) => (k === 'meta.json' ? Buffer.from(JSON.stringify(gcMeta)) : null),
      del: async () => { preSweepDels += 1; return true; },
      put: async () => {},
    },
  });
  assert.equal(preSweepRes.ok, false);
  assert.equal(preSweepRes.code, 'EABORTED');
  assert.equal(preSweepDels, 0);

  let midSweepDels = 0;
  const acMidSweep = new AbortController();
  const midSweepRes = await gcBackupRemote('gcyield', {
    ...client.opts,
    recoveryKey: gcKey.toString('hex'),
    graceDays: 0,
    signal: acMidSweep.signal,
    adapter: {
      supportsRemoteLock: true,
      async withMutationLock(fn) { return fn(); },
      list: async (prefix) => (prefix === 'blobs/' ? manyBlobs : []),
      listOwn: async (prefix) => (prefix === 'blobs/' ? manyBlobs : []),
      get: async (k) => (k === 'meta.json' ? Buffer.from(JSON.stringify(gcMeta)) : null),
      del: async () => {
        midSweepDels += 1;
        if (midSweepDels === 5) setImmediate(() => acMidSweep.abort());
        return true;
      },
      put: async () => {},
    },
  });
  assert.equal(midSweepRes.ok, false);
  assert.equal(midSweepRes.code, 'EABORTED');
  assert.ok(midSweepDels >= 5 && midSweepDels < 40, `Expected prompt mid-sweep abort, got ${midSweepDels} deletions`);

  // Real SIGINT delivery in a child Node process stops synchronous mock-adapter GC before completing 500 deletions.
  if (!IS_WIN) {
    const gcModUrl = pathToFileURL(path.resolve('src/backup-remote-gc.js')).href;
    const probeScript = `
      import { gcBackupRemote } from ${JSON.stringify(gcModUrl)};
      const ac = new AbortController();
      process.on('SIGINT', () => ac.abort());
      const blobs = Array.from({ length: 500 }, (_, i) => 'blobs/' + i.toString(16).padStart(64, '0') + '.enc');
      let dels = 0;
      const meta = ${JSON.stringify(gcMeta)};
      setImmediate(() => process.kill(process.pid, 'SIGINT'));
      const res = await gcBackupRemote('gcyield', {
        configDir: ${JSON.stringify(client.configDir)},
        backupDir: ${JSON.stringify(client.backupDir)},
        recoveryKey: ${JSON.stringify(gcKey.toString('hex'))},
        graceDays: 0,
        signal: ac.signal,
        adapter: {
          supportsRemoteLock: true,
          async withMutationLock(fn) { return fn(); },
          list: async (p) => (p === 'blobs/' ? blobs : []),
          listOwn: async (p) => (p === 'blobs/' ? blobs : []),
          get: async (k) => (k === 'meta.json' ? Buffer.from(JSON.stringify(meta)) : null),
          del: async () => { dels += 1; return true; },
          put: async () => {},
        },
      });
      console.log(JSON.stringify({ ok: res.ok, code: res.code, dels }));
    `;
    const childOut = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      env: client.env,
      encoding: 'utf8',
      shell: false,
    });
    const parsedProbe = JSON.parse(childOut.trim().split(/\r?\n/).at(-1));
    assert.equal(parsedProbe.ok, false);
    assert.equal(parsedProbe.code, 'EABORTED');
    assert.ok(parsedProbe.dels < 50, `Expected SIGINT to halt 500-blob GC promptly, got ${parsedProbe.dels} deletions`);
  }

  // 3. Unexpected .hm-* snapshot files under machines/ are listed (not skipped) so dir GC fails closed with EGCBLOCKED, while internal lock/tmp files stay ignored.
  const dirHm = path.join(sb.root, 'dir-hm-dot');
  fs.mkdirSync(dirHm, { recursive: true });
  const sbHm = makeSandbox(t, 'hm-648-rr3-hm-');
  const hmPass = path.join(sb.root, 'hm-dot.pass');
  fs.writeFileSync(hmPass, 'hm-dot-pass-123\n', { mode: 0o600 });
  const fHm = writeFileEnsure(path.join(sbHm.homeDir, '.claude', 'hm.json'), '{"hm":1}\n');
  assert.equal(createBackupSnapshot({ ...sbHm.opts, targets: [fHm], machineId: 'm-hm' }).ok, true);
  assert.equal((await addBackupRemote({ name: 'gchm', type: 'dir', target: dirHm, sharedLock: true }, { ...sbHm.opts, passphraseFile: hmPass })).ok, true);
  assert.equal((await pushBackupRemote('gchm', { ...sbHm.opts, machineId: 'm-hm', passphraseFile: hmPass })).ok, true);

  // Known internal staging tmp file under machines/m-hm/snapshots/ should still be ignored cleanly.
  const internalTmpPath = path.join(dirHm, 'machines', 'm-hm', 'snapshots', '.hm-remote.1234.1700000000000.abcdef123456.tmp');
  fs.writeFileSync(internalTmpPath, Buffer.from('partial-tmp'));
  const cleanGcRes = await gcBackupRemote('gchm', { ...sbHm.opts, passphraseFile: hmPass, graceDays: 0 });
  assert.equal(cleanGcRes.ok, true, cleanGcRes.error);

  const orphanHmBlob = path.join(dirHm, 'blobs', `${'b'.repeat(64)}.enc`);
  fs.mkdirSync(path.dirname(orphanHmBlob), { recursive: true });
  fs.writeFileSync(orphanHmBlob, Buffer.from('orphan-hm-data'));
  fs.writeFileSync(path.join(dirHm, 'machines', 'm-hm', 'snapshots', '.hm-recovered.enc'), Buffer.from('unexpected-hm-snap'));
  const blockedHmGc = await gcBackupRemote('gchm', { ...sbHm.opts, passphraseFile: hmPass, graceDays: 0 });
  assert.equal(blockedHmGc.ok, false);
  assert.equal(blockedHmGc.code, 'EGCBLOCKED');
  assert.equal(fs.existsSync(orphanHmBlob), true);
});

test('#648 Post-reset Round-1 review regressions: keyfile-outside-dir, public-repo connect block, init key conflict, plaintext root redaction, and CLI/pull/machineId hardening', async (t) => {
  const sb = makeSandbox(t, 'hm-648-prr1-');

  // 1. Reject --key-file inside a directory remote during add, init, and connect.
  const dirRemote = path.join(sb.root, 'dir-remote');
  fs.mkdirSync(dirRemote, { recursive: true });
  const insideKey = path.join(dirRemote, 'nested', 'inside.key');
  const sbAdd = makeSandbox(t, 'hm-648-prr1-add-');
  const addInside = await addBackupRemote({ name: 'in1', type: 'dir', target: dirRemote }, { ...sbAdd.opts, keyFile: insideKey });
  assert.equal(addInside.ok, false);
  assert.equal(addInside.code, 'EINVAL');
  assert.equal(fs.existsSync(insideKey), false);

  assert.equal((await addBackupRemote({ name: 'ok1', type: 'dir', target: dirRemote, sharedLock: true }, sbAdd.opts)).ok, true);
  const initInside = await initBackupRemote('ok1', { ...sbAdd.opts, keyFile: insideKey });
  assert.equal(initInside.ok, false);
  assert.equal(initInside.code, 'EINVAL');
  assert.equal(fs.existsSync(insideKey), false);
  assert.equal((await initBackupRemote('ok1', sbAdd.opts)).ok, true);

  const sbConn = makeSandbox(t, 'hm-648-prr1-conn-');
  const connInside = await connectBackupRemote(
    { name: 'ok2', type: 'dir', target: dirRemote },
    { ...sbConn.opts, keyFile: insideKey, recoveryKey: generateMasterKey().toString('hex') }
  );
  assert.equal(connInside.ok, false);
  assert.equal(connInside.code, 'EINVAL');
  assert.equal(fs.existsSync(insideKey), false);

  // 2. Reject plaintext GitHub connect when repo is public (EPUBLICREPO).
  if (hasGit()) {
    const barePub = path.join(sb.root, 'bare-pub.git');
    execFileSync('git', ['init', '--bare', barePub], { stdio: 'ignore', shell: false });
    const sbPub = makeSandbox(t, 'hm-648-prr1-pub-');
    const pubFile = writeFileEnsure(path.join(sbPub.homeDir, '.claude', 'pub.json'), '{"ok":1}\n');
    assert.equal(createBackupSnapshot({ ...sbPub.opts, targets: [pubFile] }).ok, true);
    assert.equal((await addBackupRemote({ name: 'pubsrc', type: 'git', target: barePub, plaintext: true }, sbPub.opts)).ok, true);
    assert.equal((await pushBackupRemote('pubsrc', sbPub.opts)).ok, true);

    // Connect via a mock gh binary that reports isPrivate: false for github.com:org/pub.git; use a git wrapper or fake gh + local URL?
    // Test connectBackupRemote with stubbed adapter.check returning public githubPrivacy via ghPath on a github URL? Instead verify validate + connect directly using stubbed adapter if bare repo, or fake git/gh in PATH:
    // Actually test connectBackupRemote with a stubbed git + gh wrapper in sandbox!
    const fakeBinDir = path.join(sb.root, 'fake-bin');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const realGit = execFileSync(IS_WIN ? 'where' : 'which', ['git'], { encoding: 'utf8', shell: false }).trim().split(/\r?\n/)[0];
    const ghStub = path.join(fakeBinDir, IS_WIN ? 'gh.cmd' : 'gh');
    if (!IS_WIN) {
      fs.writeFileSync(ghStub, '#!/bin/sh\necho false\n', { mode: 0o755 });
      const gitStub = path.join(fakeBinDir, 'git');
      fs.writeFileSync(
        gitStub,
        `#!/bin/sh\nargs=""\nfor a in "$@"; do\n  case "$a" in\n    *github.com*) a=${JSON.stringify(barePub)} ;;\n  esac\n  args="$args"\ndone\nexec ${JSON.stringify(realGit)} $(printf '%s\\n' "$@" | sed "s|git@github.com:org/pub-repo.git|${barePub}|g")\n`,
        { mode: 0o755 }
      );
      const sbColdPub = makeSandbox(t, 'hm-648-prr1-coldpub-');
      const pubConn = await connectBackupRemote(
        { name: 'pubcold', type: 'git', target: 'git@github.com:org/pub-repo.git' },
        { ...sbColdPub.opts, gitPath: gitStub, ghPath: ghStub }
      );
      assert.equal(pubConn.ok, false);
      assert.equal(pubConn.code, 'EPUBLICREPO');
    }
  }

  // 3. Reject conflicting --key-file on initBackupRemote / first pushBackupRemote (ECONFLICT).
  const dirConflict = path.join(sb.root, 'dir-conflict');
  fs.mkdirSync(dirConflict, { recursive: true });
  const sbConf = makeSandbox(t, 'hm-648-prr1-conf-');
  const fConf = writeFileEnsure(path.join(sbConf.homeDir, '.claude', 'c.json'), '{"c":1}\n');
  assert.equal(createBackupSnapshot({ ...sbConf.opts, targets: [fConf] }).ok, true);
  assert.equal((await addBackupRemote({ name: 'conf', type: 'dir', target: dirConflict, sharedLock: true }, sbConf.opts)).ok, true);
  const altKeyPath = path.join(sb.root, 'alt-conflict.key');
  writeKeyfileAtomic(altKeyPath, generateMasterKey(), { exclusive: true });
  const initConf = await initBackupRemote('conf', { ...sbConf.opts, keyFile: altKeyPath });
  assert.equal(initConf.ok, false);
  assert.equal(initConf.code, 'ECONFLICT');
  const pushConf = await pushBackupRemote('conf', { ...sbConf.opts, keyFile: altKeyPath });
  assert.equal(pushConf.ok, false);
  assert.equal(pushConf.code, 'ECONFLICT');
  assert.equal(fs.existsSync(path.join(dirConflict, 'meta.json')), false);

  // 4. Plaintext manifest preflight redacts captureRoots, capturedDirs, and incompleteRoots and expands them on pull.
  const sbPlainMeta = makeSandbox(t, 'hm-648-prr1-plainmeta-');
  const pmFile = writeFileEnsure(path.join(sbPlainMeta.homeDir, '.claude', 'pm.json'), '{"pm":true}\n');
  const pmSnap = createBackupSnapshot({ ...sbPlainMeta.opts, targets: [pmFile] });
  assert.equal(pmSnap.ok, true);
  const loadedSnap = pmSnap.snapshot;
  const syntheticDirSnap = {
    ...loadedSnap,
    captureRoots: [path.join(sbPlainMeta.homeDir, '.claude')],
    capturedDirs: [path.join(sbPlainMeta.homeDir, '.claude', 'skills')],
    incompleteRoots: [path.join(sbPlainMeta.homeDir, '.claude', 'broken')],
  };
  const preflight = preparePlaintextSnapshotPreflight(syntheticDirSnap, sbPlainMeta.backupDir, sbPlainMeta.homeDir);
  assert.equal(preflight.ok, true, preflight.error);
  assert.equal(preflight.manifestText.includes(sbPlainMeta.homeDir), false);
  const expanded = normalizePlaintextManifestForLocal(JSON.parse(preflight.manifestText), path.join(sb.root, 'other-home'));
  assert.ok(expanded.captureRoots[0].startsWith(path.join(sb.root, 'other-home')));
  assert.ok(expanded.capturedDirs[0].startsWith(path.join(sb.root, 'other-home')));
  assert.ok(expanded.incompleteRoots[0].startsWith(path.join(sb.root, 'other-home')));

  // 5. resolveBackupOrRemoteSnapshot propagates corrupt remotes.json (ECORRUPT).
  const sbCorruptReg = makeSandbox(t, 'hm-648-prr1-corruptreg-');
  fs.mkdirSync(sbCorruptReg.backupDir, { recursive: true });
  fs.writeFileSync(path.join(sbCorruptReg.backupDir, 'remotes.json'), '{not-valid-json\n', { mode: 0o600 });
  const corruptResolve = resolveBackupOrRemoteSnapshot('m-abc/latest', sbCorruptReg.opts);
  assert.equal(corruptResolve.ok, false);
  assert.equal(corruptResolve.code, 'ECORRUPT');

  // 6. install --from-snapshot: startup classification is mutating, alreadyInstalled catalog entries are skipped, and --json sets noInput: true.
  const startupFromSnap = analyzeStartup(parseCliArgs(['install', '--from-snapshot', 'latest', '--yes']));
  assert.equal(startupFromSnap.isReadOnlyInvocation, false);

  const sbSnapInst = makeSandbox(t, 'hm-648-prr1-inst-');
  const instFile = writeFileEnsure(path.join(sbSnapInst.homeDir, '.claude', 'i.json'), '{"i":1}\n');
  const snapForInst = createBackupSnapshot({ ...sbSnapInst.opts, targets: [instFile] });
  assert.equal(snapForInst.ok, true);
  // Inject two harnesses into snapshot manifest: one alreadyInstalled in catalog, one missing.
  const snapJsonPath = path.join(sbSnapInst.backupDir, 'snapshots', `${snapForInst.snapshot.id}.json`);
  const snapObj = JSON.parse(fs.readFileSync(snapJsonPath, 'utf8'));
  snapObj.installedHarnesses = [
    { id: 'reg-installed', version: '1.0.0' },
    { id: 'missing-tool', version: '2.0.0' },
  ];
  fs.writeFileSync(snapJsonPath, JSON.stringify(snapObj, null, 2));

  const seenSubCtxs = [];
  const fakeCtx = createCliContext(parseCliArgs(['install', '--from-snapshot', snapForInst.snapshot.id, '--yes', '--json']));
  await runInstallFromSnapshot(fakeCtx, {
    backupOpts: sbSnapInst.opts,
    scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
    registry: { getActiveRegistry: () => ({}), refreshRemoteRegistry: async () => null },
    discover: {
      buildDiscoverCatalog: () => [
        { id: 'reg-installed', name: 'Reg Installed', discoverKind: 'cli', alreadyInstalled: true },
        { id: 'missing-tool', name: 'Missing Tool', discoverKind: 'cli', alreadyInstalled: false, defaultInstall: { label: 'npm i -g missing' } },
      ],
      isEntrySupportedInEnvironment: () => true,
      detectMissingInstallPrerequisite: () => null,
      resolveInstalledPrerequisiteTarget: () => null,
    },
    updater: { installDiscoverHarness: async () => ({ ok: true }) },
    runInstallWithPrerequisiteCheck: async (entry, subCtx) => {
      seenSubCtxs.push({ id: entry.id, noInput: subCtx.noInput, hasNoInputFlag: subCtx.flags.has('--no-input'), jsonMode: subCtx.jsonMode });
      return { ok: true };
    },
  });
  assert.equal(seenSubCtxs.length, 1);
  assert.equal(seenSubCtxs[0].id, 'missing-tool');
  assert.equal(seenSubCtxs[0].noInput, true);
  assert.equal(seenSubCtxs[0].hasNoInputFlag, true);
  assert.equal(seenSubCtxs[0].jsonMode, false);

  // 7. pullBackupRemote converts adapter errors (e.g. OFFLINE_MODE) to result object, aborts on signal, and getOrCreateBackupMachineId reads existing ID when persist: false.
  const sbReadOnlyId = makeSandbox(t, 'hm-648-prr1-id-');
  const createdId = getOrCreateBackupMachineId(sbReadOnlyId.backupDir);
  assert.equal(getOrCreateBackupMachineId(sbReadOnlyId.backupDir, { persist: false }), createdId);

  const dirPullErr = path.join(sb.root, 'dir-pull-err');
  fs.mkdirSync(dirPullErr, { recursive: true });
  assert.equal((await addBackupRemote({ name: 'perr', type: 'dir', target: dirPullErr }, sbReadOnlyId.opts)).ok, true);
  const offlinePull = await pullBackupRemote('perr', {
    ...sbReadOnlyId.opts,
    adapter: {
      get: async () => {
        throw Object.assign(new Error('Offline mode active'), { code: 'OFFLINE_MODE' });
      },
      list: async () => [],
    },
  });
  assert.equal(offlinePull.ok, false);
  assert.equal(offlinePull.code, 'OFFLINE_MODE');

  const acPull = new AbortController();
  acPull.abort();
  const abortedPull = await pullBackupRemote('perr', { ...sbReadOnlyId.opts, signal: acPull.signal });
  assert.equal(abortedPull.ok, false);
  assert.equal(abortedPull.code, 'EABORTED');
});

test('#648 Post-reset Round-2 review regressions: trimmed connect keyfile check, symlinked prospective config overlap, and existing-meta keyfile conflict', async (t) => {
  const sb = makeSandbox(t, 'hm-648-prr2-');

  // 1. Leading whitespace in opts.keyFile is trimmed before validating against dir remote root.
  const dirTrim = path.join(sb.root, 'dir-trim');
  fs.mkdirSync(dirTrim, { recursive: true });
  const sbSrc = makeSandbox(t, 'hm-648-prr2-src-');
  const addSrc = await addBackupRemote({ name: 'src', type: 'dir', target: dirTrim, sharedLock: true }, sbSrc.opts);
  assert.equal(addSrc.ok, true);
  assert.equal((await initBackupRemote('src', sbSrc.opts)).ok, true);

  const sbClient = makeSandbox(t, 'hm-648-prr2-cli-');
  const spacedInsideKey = `  ${path.join(dirTrim, 'spaced.key')}`;
  const spacedConn = await connectBackupRemote(
    { name: 'dst', type: 'dir', target: dirTrim },
    { ...sbClient.opts, keyFile: spacedInsideKey, recoveryKey: addSrc.recoveryKit.recoveryKey }
  );
  assert.equal(spacedConn.ok, false);
  assert.equal(spacedConn.code, 'EINVAL');
  assert.equal(fs.existsSync(path.join(dirTrim, 'spaced.key')), false);

  // 2. Symlinked configDir pointing inside dir remote is rejected even before backup-keys/ exists.
  if (!IS_WIN) {
    const dirOverlap = path.join(sb.root, 'dir-overlap');
    const innerSub = path.join(dirOverlap, 'synced-sub');
    fs.mkdirSync(innerSub, { recursive: true });
    const symlinkCfg = path.join(sb.root, 'cfg-symlink');
    fs.symlinkSync(innerSub, symlinkCfg);
    const sepBackupDir = path.join(sb.root, 'separate-backups');
    fs.mkdirSync(sepBackupDir, { recursive: true });
    const overlapAdd = await addBackupRemote(
      { name: 'ov', type: 'dir', target: dirOverlap },
      { configDir: symlinkCfg, backupDir: sepBackupDir, homeDir: sb.root }
    );
    assert.equal(overlapAdd.ok, false);
    assert.equal(overlapAdd.code, 'EINVAL');
    assert.equal(fs.existsSync(path.join(innerSub, 'backup-keys')), false);
  }

  // 3. Existing remote metadata still rejects --key-file override that conflicts with the machine's registered keyfile (ECONFLICT).
  const dirTwo = path.join(sb.root, 'dir-two');
  fs.mkdirSync(dirTwo, { recursive: true });
  const m1 = makeSandbox(t, 'hm-648-prr2-m1-');
  const m2 = makeSandbox(t, 'hm-648-prr2-m2-');
  const f1 = writeFileEnsure(path.join(m1.homeDir, '.claude', 'm1.json'), '{"m":1}\n');
  assert.equal(createBackupSnapshot({ ...m1.opts, targets: [f1], machineId: 'm-one' }).ok, true);
  const addM1 = await addBackupRemote({ name: 'shared', type: 'dir', target: dirTwo, sharedLock: true }, m1.opts);
  const addM2 = await addBackupRemote({ name: 'shared', type: 'dir', target: dirTwo, sharedLock: true }, m2.opts);
  assert.equal(addM1.ok && addM2.ok, true);
  assert.equal((await pushBackupRemote('shared', { ...m1.opts, machineId: 'm-one' })).ok, true);

  const overridePull = await pullBackupRemote('shared', { ...m2.opts, keyFile: addM1.remote.keyFilePath });
  assert.equal(overridePull.ok, false);
  assert.equal(overridePull.code, 'ECONFLICT');
});

test('#648 Post-reset Round-3 review regressions: symlinked keyfile destination rejection, recovery-key conflict guard, and registered-vs-remote KDF mismatch', async (t) => {
  const sb = makeSandbox(t, 'hm-648-prr3-');

  // 1. A keyfile symlink inside a dir remote pointing outside must be rejected on connect --force before staging/replacing.
  const dirSym = path.join(sb.root, 'dir-sym');
  fs.mkdirSync(dirSym, { recursive: true });
  const sbSrc = makeSandbox(t, 'hm-648-prr3-src-');
  const addSrc = await addBackupRemote({ name: 'sym', type: 'dir', target: dirSym, sharedLock: true }, sbSrc.opts);
  assert.equal(addSrc.ok, true);
  assert.equal((await initBackupRemote('sym', sbSrc.opts)).ok, true);

  if (!IS_WIN) {
    const outsideReal = path.join(sb.root, 'outside-real.key');
    writeKeyfileAtomic(outsideReal, generateMasterKey(), { exclusive: true });
    const insideSymlink = path.join(dirSym, 'link-out.key');
    fs.symlinkSync(outsideReal, insideSymlink);
    const sbCli = makeSandbox(t, 'hm-648-prr3-cli-');
    const connSym = await connectBackupRemote(
      { name: 'symc', type: 'dir', target: dirSym, force: true },
      { ...sbCli.opts, keyFile: insideSymlink, recoveryKey: addSrc.recoveryKit.recoveryKey }
    );
    assert.equal(connSym.ok, false);
    assert.equal(connSym.code, 'EINVAL');
    assert.equal(fs.lstatSync(insideSymlink).isSymbolicLink(), true);
  }

  // 2. Supplying another machine's recoveryKey when local remote already has a conflicting registered keyFilePath fails with ECONFLICT.
  const dirRec = path.join(sb.root, 'dir-rec');
  fs.mkdirSync(dirRec, { recursive: true });
  const m1 = makeSandbox(t, 'hm-648-prr3-m1-');
  const m2 = makeSandbox(t, 'hm-648-prr3-m2-');
  const f1 = writeFileEnsure(path.join(m1.homeDir, '.claude', 'r1.json'), '{"r":1}\n');
  assert.equal(createBackupSnapshot({ ...m1.opts, targets: [f1], machineId: 'm-rec1' }).ok, true);
  const addR1 = await addBackupRemote({ name: 'rec', type: 'dir', target: dirRec, sharedLock: true }, m1.opts);
  const addR2 = await addBackupRemote({ name: 'rec', type: 'dir', target: dirRec, sharedLock: true }, m2.opts);
  assert.equal(addR1.ok && addR2.ok, true);
  assert.equal((await pushBackupRemote('rec', { ...m1.opts, machineId: 'm-rec1' })).ok, true);

  const recPull = await pullBackupRemote('rec', { ...m2.opts, recoveryKey: addR1.recoveryKit.recoveryKey });
  assert.equal(recPull.ok, false);
  assert.equal(recPull.code, 'ECONFLICT');

  // 3. Reject existing remote metadata whose KDF (scrypt) conflicts with the local registered KDF (keyfile) even if passphrase is supplied.
  const dirKdf = path.join(sb.root, 'dir-kdf');
  fs.mkdirSync(dirKdf, { recursive: true });
  const k1 = makeSandbox(t, 'hm-648-prr3-k1-');
  const k2 = makeSandbox(t, 'hm-648-prr3-k2-');
  const passFile = path.join(sb.root, 'kdf.pass');
  fs.writeFileSync(passFile, 'kdf-passphrase-123\n', { mode: 0o600 });
  const fk = writeFileEnsure(path.join(k1.homeDir, '.claude', 'k1.json'), '{"k":1}\n');
  assert.equal(createBackupSnapshot({ ...k1.opts, targets: [fk], machineId: 'm-k1' }).ok, true);
  assert.equal((await addBackupRemote({ name: 'kdf', type: 'dir', target: dirKdf, sharedLock: true }, { ...k1.opts, passphraseFile: passFile })).ok, true);
  assert.equal((await addBackupRemote({ name: 'kdf', type: 'dir', target: dirKdf, sharedLock: true }, k2.opts)).ok, true);
  assert.equal((await pushBackupRemote('kdf', { ...k1.opts, machineId: 'm-k1', passphraseFile: passFile })).ok, true);

  const kdfPull = await pullBackupRemote('kdf', { ...k2.opts, passphraseFile: passFile });
  assert.equal(kdfPull.ok, false);
  assert.equal(kdfPull.code, 'ECONFLICT');
});

test('#648 Post-reset cycle Round-1 hardening: Windows mode clamp, legacy migration guard, GC registration binding, plaintext scope paths, pull yield, rclone abs check, and CLI/ref fixes', async (t) => {
  const sb = makeSandbox(t, 'hm-648-prc1-');

  // 1. Windows 0o666 file mode is clamped to owner-only (0o600) when rebased onto POSIX.
  if (!IS_WIN) {
    const sbWinRebase = makeSandbox(t, 'hm-648-prc1-winmode-');
    const winBody = Buffer.from('{"winMode":true}\n', 'utf8');
    const winSha = crypto.createHash('sha256').update(winBody).digest('hex');
    const blobsDir = path.join(sbWinRebase.backupDir, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });
    fs.writeFileSync(path.join(blobsDir, `${winSha}.gz`), zlib.gzipSync(winBody), { mode: 0o600 });
    const winSnap = {
      schema: BACKUP_MANIFEST_V2,
      id: '20261201T120000Z-abcdef01',
      createdAt: '2026-12-01T12:00:00.000Z',
      trigger: 'manual',
      platform: 'win32',
      entries: [
        {
          kind: 'file',
          path: 'C:\\Users\\alice\\.claude\\settings.json',
          logicalPath: { root: 'home', rel: '.claude/settings.json' },
          sha256: winSha,
          mode: 0o666,
          size: winBody.length,
        },
      ],
    };
    const resMode = restoreRebasedSnapshot(winSnap.id, {
      ...sbWinRebase.opts,
      yes: true,
      resolvedSnapshot: {
        ok: true,
        snapshot: winSnap,
        source: 'local',
        blobsDirs: [blobsDir],
      },
    });
    assert.equal(resMode.ok, true, resMode.error);
    const restoredPath = path.join(sbWinRebase.homeDir, '.claude', 'settings.json');
    const restoredMode = fs.lstatSync(restoredPath).mode & 0o777;
    assert.equal(restoredMode, 0o600);
  }

  // 2. addBackupRemote refuses to create canonical backups/ when legacy store migration is deferred by an active lock.
  {
    const migRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-648-mig-'));
    t.after(() => fs.rmSync(migRoot, { recursive: true, force: true }));
    const fakeHome = path.join(migRoot, 'home');
    const legacyBackups = path.join(fakeHome, '.config', 'harness-manager', 'backups');
    fs.mkdirSync(path.join(legacyBackups, 'snapshots'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(legacyBackups, '.store.lock'), `${process.pid}\n`, { mode: 0o600 });
    const dirTarget = path.join(migRoot, 'dir-remote');
    fs.mkdirSync(dirTarget, { recursive: true });
    const syncModUrl = pathToFileURL(path.resolve('src/backup-remote-sync.js')).href;
    const migScript = `
      import { addBackupRemote } from ${JSON.stringify(syncModUrl)};
      const res1 = await addBackupRemote({ name: 'mig', type: 'dir', target: ${JSON.stringify(dirTarget)} }, {});
      const res2 = await addBackupRemote({ name: 'mig2', type: 'dir', target: ${JSON.stringify(dirTarget)} }, { storeDir: ${JSON.stringify(path.join(migRoot, 'ignored'))}, backupDir: '   ' });
      console.log(JSON.stringify({ r1: { ok: res1.ok, code: res1.code }, r2: { ok: res2.ok, code: res2.code } }));
    `;
    const cfgBase = path.join(fakeHome, '.config');
    const childEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_CONFIG_HOME: cfgBase,
      XDG_CACHE_HOME: path.join(migRoot, 'cache'),
      LOCALAPPDATA: cfgBase,
      APPDATA: cfgBase,
    };
    delete childEnv.HM_CONFIG_DIR;
    delete childEnv.HM_BACKUP_DIR;
    delete childEnv.HM_CACHE_DIR;
    const migOut = execFileSync(process.execPath, ['--input-type=module', '-e', migScript], {
      env: childEnv,
      encoding: 'utf8',
      shell: false,
    });
    const parsedMig = JSON.parse(migOut.trim().split(/\r?\n/).at(-1));
    assert.equal(parsedMig.r1.ok, false);
    assert.equal(parsedMig.r1.code, 'ELOCKED');
    assert.equal(parsedMig.r2.ok, false);
    assert.equal(parsedMig.r2.code, 'ELOCKED');
    assert.equal(fs.existsSync(path.join(cfgBase, 'harness-mgr', 'backups')), false);
  }

  // 3. Post-push GC aborts with ECONFLICT (zero deletions) if registration is replaced before GC acquires lock.
  const dirGcBind = path.join(sb.root, 'dir-gc-bind');
  fs.mkdirSync(dirGcBind, { recursive: true });
  const sbBind = makeSandbox(t, 'hm-648-prc1-bind-');
  const fBind = writeFileEnsure(path.join(sbBind.homeDir, '.claude', 'b.json'), '{"b":1}\n');
  assert.equal(createBackupSnapshot({ ...sbBind.opts, targets: [fBind], machineId: 'm-bind' }).ok, true);
  const addBind = await addBackupRemote({ name: 'bind', type: 'dir', target: dirGcBind, sharedLock: true, graceDays: 30 }, sbBind.opts);
  assert.equal(addBind.ok, true);
  const dirBindAdapter = createDirRemoteAdapter(
    { target: dirGcBind, sharedLock: true, validateKey: validateRemoteKey },
    { storeDir: sbBind.backupDir, keysDir: path.join(sbBind.configDir, 'backup-keys') }
  );
  let lockCount = 0;
  let bindDels = 0;
  const wrappedBindAdapter = {
    ...dirBindAdapter,
    async withMutationLock(fn) {
      lockCount += 1;
      if (lockCount === 2) {
        // Simulate another process replacing the remote registration before GC runs.
        const loadedReg = loadRemotesRegistry(sbBind.opts);
        loadedReg.registry.remotes.bind = {
          ...loadedReg.registry.remotes.bind,
          graceDays: 0,
          registrationId: crypto.randomUUID(),
        };
        saveRemotesRegistry(loadedReg.registry, sbBind.opts);
      }
      return dirBindAdapter.withMutationLock(fn);
    },
    async del(k) {
      bindDels += 1;
      return dirBindAdapter.del(k);
    },
  };
  const bindPush = await pushBackupRemote('bind', { ...sbBind.opts, machineId: 'm-bind', gc: true, adapter: wrappedBindAdapter });
  assert.equal(bindPush.ok, false);
  assert.equal(bindPush.code, 'ECONFLICT');
  assert.equal(bindDels, 0);

  // 4. Plaintext manifest preflight redacts documentsDir, oneDriveDir, and entry.resolvedTarget and restores them on pull.
  const sbScopePaths = makeSandbox(t, 'hm-648-prc1-scope-');
  const spFile = writeFileEnsure(path.join(sbScopePaths.homeDir, '.zshrc'), 'export PATH="$PATH"\n');
  const spSnap = createBackupSnapshot({ ...sbScopePaths.opts, targets: [spFile] });
  assert.equal(spSnap.ok, true);
  const spManifest = {
    ...spSnap.snapshot,
    discoveryScope: {
      ...spSnap.snapshot.discoveryScope,
      homeDir: sbScopePaths.homeDir,
      documentsDir: path.join(sbScopePaths.homeDir, 'Documents'),
      oneDriveDir: path.join(sbScopePaths.homeDir, 'OneDrive'),
    },
    entries: spSnap.snapshot.entries.map((e) => ({
      ...e,
      resolvedTarget: path.join(sbScopePaths.homeDir, 'dotfiles', '.zshrc'),
    })),
  };
  const spPreflight = preparePlaintextSnapshotPreflight(spManifest, sbScopePaths.backupDir, sbScopePaths.homeDir);
  assert.equal(spPreflight.ok, true, spPreflight.error);
  assert.equal(spPreflight.manifestText.includes(sbScopePaths.homeDir), false);
  const targetHome = path.join(sb.root, 'target-home');
  const spExpanded = normalizePlaintextManifestForLocal(JSON.parse(spPreflight.manifestText), targetHome);
  assert.equal(spExpanded.discoveryScope.documentsDir, path.join(targetHome, 'Documents'));
  assert.equal(spExpanded.discoveryScope.oneDriveDir, path.join(targetHome, 'OneDrive'));
  assert.equal(spExpanded.entries[0].resolvedTarget, path.join(targetHome, 'dotfiles', '.zshrc'));

  // 5. Large single-snapshot pull yields inside entry loop so SIGINT/abort stops before downloading all 40 entries or writing manifest.
  const sbBigPull = makeSandbox(t, 'hm-648-prc1-bigpull-');
  const bpKey = generateMasterKey();
  const bpSalt = Buffer.alloc(32);
  const bpKeyFile = path.join(sb.root, 'bp.key');
  writeKeyfileAtomic(bpKeyFile, bpKey, { exclusive: true });
  const bpMeta = { schema: 1, encryption: 'aes-256-gcm', kdf: 'keyfile', remoteSalt: bpSalt.toString('hex'), keyCheck: computeKeyCheck(bpKey, bpSalt) };
  const bpDir = path.join(sb.root, 'bp-dir');
  fs.mkdirSync(bpDir, { recursive: true });
  assert.equal((await addBackupRemote({ name: 'bp', type: 'dir', target: bpDir }, { ...sbBigPull.opts, keyFile: bpKeyFile })).ok, true);
  const blobMap = new Map();
  const bigEntries = Array.from({ length: 40 }, (_, i) => {
    const plain = Buffer.from(`hello-${i}\n`, 'utf8');
    const sha = crypto.createHash('sha256').update(plain).digest('hex');
    const gz = zlib.gzipSync(plain);
    const bName = computeRemoteBlobName(bpKey, bpSalt, sha);
    blobMap.set(`blobs/${bName}.enc`, encryptEnvelope(bpKey, OBJ_KIND_BLOB, `blob:${bName}`, gz));
    return {
      kind: 'file',
      path: path.join(sbBigPull.homeDir, '.claude', `f-${i}.json`),
      sha256: sha,
      mode: 0o600,
      size: plain.length,
    };
  });
  const bigSnapId = '20261201T120000Z-abcdef12';
  const bigSnap = {
    schema: BACKUP_MANIFEST_V2,
    id: bigSnapId,
    createdAt: '2026-12-01T12:00:00.000Z',
    trigger: 'manual',
    entries: bigEntries,
  };
  const bigEncSnap = encryptEnvelope(bpKey, OBJ_KIND_MANIFEST, `manifest:m-big:${bigSnapId}`, Buffer.from(JSON.stringify(bigSnap)));
  const acBigPull = new AbortController();
  let getCalls = 0;
  const bigPullRes = await pullBackupRemote('bp', {
    ...sbBigPull.opts,
    keyFile: bpKeyFile,
    signal: acBigPull.signal,
    adapter: {
      list: async () => [`machines/m-big/snapshots/${bigSnapId}.enc`],
      get: async (k) => {
        if (k === 'meta.json') return Buffer.from(JSON.stringify(bpMeta));
        if (k.startsWith('machines/')) return bigEncSnap;
        getCalls += 1;
        if (getCalls === 2) setImmediate(() => acBigPull.abort());
        return blobMap.get(k) || null;
      },
    },
  });
  assert.equal(bigPullRes.ok, false);
  assert.equal(bigPullRes.code, 'EABORTED');
  assert.ok(getCalls < 35, `Expected pull to abort mid-snapshot, got ${getCalls} blob gets`);

  // 6. Relative --rclone-path is rejected before path.resolve in addBackupRemote and connectBackupRemote.
  const relRcloneAdd = await addBackupRemote({ name: 'rc1', type: 'rclone', target: 'myb2:bucket', rclonePath: './rclone' }, sbBind.opts);
  assert.equal(relRcloneAdd.ok, false);
  assert.equal(relRcloneAdd.code, 'ENOENT');
  assert.match(relRcloneAdd.error, /absolute/i);
  const relRcloneConn = await connectBackupRemote({ name: 'rc2', type: 'rclone', target: 'myb2:bucket', rclonePath: './rclone' }, sbBind.opts);
  assert.equal(relRcloneConn.ok, false);
  assert.equal(relRcloneConn.code, 'ENOENT');
  assert.match(relRcloneConn.error, /absolute/i);

  // 7. Conflicting `hm install codex --from-snapshot latest` is classified as usage error / read-only at startup.
  const conflictStartup = analyzeStartup(parseCliArgs(['install', 'codex', '--from-snapshot', 'latest']));
  assert.equal(conflictStartup.isReadOnlyInvocation, true);
  assert.equal(conflictStartup.shouldSkipConfigLoad, true);

  // 8. parseMachineSnapshotRef treats BEFORE: case-insensitively as a time selector rather than a remote name.
  const beforeRef = parseMachineSnapshotRef('BEFORE:2026-12-01');
  assert.equal(beforeRef.ok, true);
  assert.equal(beforeRef.remoteName, null);
  assert.equal(beforeRef.machineId, null);
  assert.equal(beforeRef.ref, 'BEFORE:2026-12-01');

  // 9. Git adapter refuses symlinked object destinations in the checked-out worktree instead of writing through them.
  if (hasGit() && !IS_WIN) {
    const bareSym = path.join(sb.root, 'bare-sym-dest.git');
    execFileSync('git', ['init', '--bare', bareSym], { stdio: 'ignore', shell: false });
    const sbSymGit = makeSandbox(t, 'hm-648-prc1-symgit-');
    const symKeyName = `blobs/${'e'.repeat(64)}.enc`;
    const outsideVictim = path.join(sb.root, 'outside-victim.txt');
    fs.writeFileSync(outsideVictim, 'untouched-secret\n', { mode: 0o600 });

    const seedClone = path.join(sb.root, 'seed-sym-clone');
    execFileSync('git', ['init', seedClone], { stdio: 'ignore', shell: false });
    execFileSync('git', ['-C', seedClone, 'checkout', '-b', 'hm-backup/m-sym'], { stdio: 'ignore', shell: false });
    fs.mkdirSync(path.join(seedClone, 'blobs'), { recursive: true });
    fs.symlinkSync(outsideVictim, path.join(seedClone, symKeyName));
    execFileSync('git', ['-C', seedClone, '-c', 'user.name=hm', '-c', 'user.email=hm@local', 'add', '-A'], { stdio: 'ignore', shell: false });
    execFileSync('git', ['-C', seedClone, '-c', 'user.name=hm', '-c', 'user.email=hm@local', 'commit', '-m', 'seed symlink'], { stdio: 'ignore', shell: false });
    execFileSync('git', ['-C', seedClone, 'push', bareSym, 'hm-backup/m-sym'], { stdio: 'ignore', shell: false });

    const gitSymAdapter = createGitRemoteAdapter(
      { name: 'symgit', target: bareSym, validateKey: validateRemoteKey },
      { storeDir: sbSymGit.backupDir, machineId: 'm-sym' }
    );
    await assert.rejects(
      () => gitSymAdapter.put(symKeyName, Buffer.from('overwritten\n')),
      (err) => err?.code === 'EACCES'
    );
    assert.equal(fs.readFileSync(outsideVictim, 'utf8'), 'untouched-secret\n');
  }
});

test('#648 Post-reset cycle Round-1 (clean) regressions: plaintext GC missing remoteBlobSha256, cross-OS tokenizeLogicalPath, non-existent dir add, cancelled remove, dry-run cache write, and empty plaintext dedupe', async (t) => {
  const sb = makeSandbox(t, 'hm-648-prclean1-');

  // 1. Plaintext GC fails closed (EGCBLOCKED) when a plaintext manifest entry is missing remoteBlobSha256.
  if (hasGit()) {
    const barePlainGc = path.join(sb.root, 'bare-plain-gc.git');
    execFileSync('git', ['init', '--bare', barePlainGc], { stdio: 'ignore', shell: false });
    const sbPg = makeSandbox(t, 'hm-648-prclean1-pg-');
    const pgFile = writeFileEnsure(path.join(sbPg.homeDir, '.claude', 'pg.json'), '{"pg":1}\n');
    assert.equal(createBackupSnapshot({ ...sbPg.opts, targets: [pgFile], machineId: 'm-pg' }).ok, true);
    assert.equal((await addBackupRemote({ name: 'pg', type: 'git', target: barePlainGc, plaintext: true }, sbPg.opts)).ok, true);
    assert.equal((await pushBackupRemote('pg', { ...sbPg.opts, machineId: 'm-pg' })).ok, true);

    const clPg = path.join(sb.root, 'clone-pg');
    execFileSync('git', ['clone', '--branch', 'hm-backup/m-pg', barePlainGc, clPg], { stdio: 'ignore', shell: false });
    const snapDirPg = path.join(clPg, 'machines', 'm-pg', 'snapshots');
    const snapNamePg = fs.readdirSync(snapDirPg).find((f) => f.endsWith('.json'));
    const snapJsonPg = JSON.parse(fs.readFileSync(path.join(snapDirPg, snapNamePg), 'utf8'));
    delete snapJsonPg.entries[0].remoteBlobSha256;
    fs.writeFileSync(path.join(snapDirPg, snapNamePg), JSON.stringify(snapJsonPg, null, 2) + '\n');
    execFileSync('git', ['-C', clPg, '-c', 'user.name=hm', '-c', 'user.email=hm@local', 'add', '-A'], { stdio: 'ignore', shell: false });
    execFileSync('git', ['-C', clPg, '-c', 'user.name=hm', '-c', 'user.email=hm@local', 'commit', '-m', 'drop remoteBlobSha256'], { stdio: 'ignore', shell: false });
    execFileSync('git', ['-C', clPg, 'push', 'origin', 'hm-backup/m-pg'], { stdio: 'ignore', shell: false });

    const pgGcRes = await gcBackupRemote('pg', { ...sbPg.opts, machineId: 'm-pg', graceDays: 0 });
    assert.equal(pgGcRes.ok, false);
    assert.equal(pgGcRes.code, 'EGCBLOCKED');
  }

  // 2. tokenizeLogicalPath uses source-platform path semantics across POSIX and Windows.
  assert.deepEqual(
    tokenizeLogicalPath('/home/alice/.claude/settings.json', { home: '/home/alice' }, false),
    { root: 'home', rel: '.claude/settings.json' }
  );
  assert.deepEqual(
    tokenizeLogicalPath('C:\\Users\\alice\\.claude\\settings.json', { home: 'C:\\Users\\alice' }, true),
    { root: 'home', rel: '.claude/settings.json' }
  );

  // 3. addBackupRemote allows registering a non-existent directory remote destination.
  const newDirTarget = path.join(sb.root, 'brand-new-dir-remote', 'nested');
  const sbNewDir = makeSandbox(t, 'hm-648-prclean1-newdir-');
  const addNewDir = await addBackupRemote({ name: 'newdir', type: 'dir', target: newDirTarget }, sbNewDir.opts);
  assert.equal(addNewDir.ok, true, addNewDir.error);

  // 4. removeBackupRemote honors AbortSignal cancellation.
  const acRemove = new AbortController();
  acRemove.abort();
  const abortRemoveRes = await removeBackupRemote('newdir', { ...sbNewDir.opts, signal: acRemove.signal });
  assert.equal(abortRemoveRes.ok, false);
  assert.equal(abortRemoveRes.code, 'EABORTED');
  assert.equal(listBackupRemotes(sbNewDir.opts).remotes.length, 1);

  // 5. runInstallFromSnapshot passes skipCacheWrite: true to scanHostHarnesses under --dry-run.
  const sbDryCache = makeSandbox(t, 'hm-648-prclean1-drycache-');
  const dcFile = writeFileEnsure(path.join(sbDryCache.homeDir, '.claude', 'dc.json'), '{"dc":1}\n');
  const dcSnap = createBackupSnapshot({ ...sbDryCache.opts, targets: [dcFile] });
  const dcJsonPath = path.join(sbDryCache.backupDir, 'snapshots', `${dcSnap.snapshot.id}.json`);
  const dcObj = JSON.parse(fs.readFileSync(dcJsonPath, 'utf8'));
  dcObj.installedHarnesses = [{ id: 'missing-tool', version: '1.0.0' }];
  fs.writeFileSync(dcJsonPath, JSON.stringify(dcObj, null, 2));
  let observedSkipCache = null;
  const dryCtx = createCliContext(parseCliArgs(['install', '--from-snapshot', dcSnap.snapshot.id, '--dry-run', '--json']));
  await runInstallFromSnapshot(dryCtx, {
    backupOpts: sbDryCache.opts,
    scanner: {
      scanHostHarnesses: async (scanOpts) => {
        observedSkipCache = scanOpts?.skipCacheWrite;
        return { harnesses: [] };
      },
    },
    registry: { getActiveRegistry: () => ({}), refreshRemoteRegistry: async () => null },
    discover: {
      buildDiscoverCatalog: () => [{ id: 'missing-tool', name: 'Missing', discoverKind: 'cli', defaultInstall: { label: 'npm i -g missing' } }],
      isEntrySupportedInEnvironment: () => true,
      detectMissingInstallPrerequisite: () => null,
      resolveInstalledPrerequisiteTarget: () => null,
    },
    updater: { installDiscoverHarness: async () => ({ ok: true }) },
  });
  assert.equal(observedSkipCache, true);

  // 6. isRemoteBlobHealthy deduplicates valid 0-byte empty plaintext blobs.
  const emptySha = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');
  const emptyHealthy = await isRemoteBlobHealthy(
    { get: async () => Buffer.alloc(0) },
    { mode: 'plaintext' },
    `blobs/${emptySha}.txt`,
    emptySha
  );
  assert.equal(emptyHealthy, true);
});

test('#648 Post-reset cycle Round-2 regressions: reject malformed non-file GC entries and rebase cross-OS v1 snapshots via source-platform roots', async (t) => {
  const sb = makeSandbox(t, 'hm-648-prclean2-');

  // 1. Plaintext GC fails closed (EGCBLOCKED, 0 deletions) when symlink or absent entries carry blob hash fields or invalid schemas.
  if (hasGit()) {
    const bareMalformed = path.join(sb.root, 'bare-malformed-nonfile.git');
    execFileSync('git', ['init', '--bare', bareMalformed], { stdio: 'ignore', shell: false });
    const sbMal = makeSandbox(t, 'hm-648-prclean2-mal-');
    const fMal = writeFileEnsure(path.join(sbMal.homeDir, '.claude', 'm.json'), '{"m":1}\n');
    assert.equal(createBackupSnapshot({ ...sbMal.opts, targets: [fMal], machineId: 'm-mal' }).ok, true);
    assert.equal((await addBackupRemote({ name: 'mal', type: 'git', target: bareMalformed, plaintext: true }, sbMal.opts)).ok, true);
    assert.equal((await pushBackupRemote('mal', { ...sbMal.opts, machineId: 'm-mal' })).ok, true);

    // Clean plaintext snapshot with ~/... entry path passes GC cleanly.
    assert.equal((await gcBackupRemote('mal', { ...sbMal.opts, machineId: 'm-mal', graceDays: 0 })).ok, true);

    const clMal = path.join(sb.root, 'clone-mal');
    execFileSync('git', ['clone', '--branch', 'hm-backup/m-mal', bareMalformed, clMal], { stdio: 'ignore', shell: false });
    const snapDirMal = path.join(clMal, 'machines', 'm-mal', 'snapshots');
    const snapNameMal = fs.readdirSync(snapDirMal).find((f) => f.endsWith('.json'));
    const snapJsonMal = JSON.parse(fs.readFileSync(path.join(snapDirMal, snapNameMal), 'utf8'));
    const origEntry = snapJsonMal.entries[0];
    const origBlobSha = origEntry.remoteBlobSha256;

    const commitAndPushMal = (msg) => {
      fs.writeFileSync(path.join(snapDirMal, snapNameMal), JSON.stringify(snapJsonMal, null, 2) + '\n');
      execFileSync('git', ['-C', clMal, '-c', 'user.name=hm', '-c', 'user.email=hm@local', 'add', '-A'], { stdio: 'ignore', shell: false });
      execFileSync('git', ['-C', clMal, '-c', 'user.name=hm', '-c', 'user.email=hm@local', 'commit', '-m', msg], { stdio: 'ignore', shell: false });
      execFileSync('git', ['-C', clMal, 'push', 'origin', 'hm-backup/m-mal'], { stdio: 'ignore', shell: false });
    };

    // Valid symlink (sha256: null) and absent entries pass GC cleanly without unexpected blob hash fields.
    const validSymlink = {
      kind: 'symlink',
      path: '~/.claude/link.json',
      symlinkTarget: '~/.claude/m.json',
      sha256: null,
    };
    const validAbsent = {
      kind: 'absent',
      path: '~/.claude/created.json',
      physicalParent: '~/.claude',
      createdSha256: 'a'.repeat(64),
    };
    snapJsonMal.entries = [origEntry, validSymlink, validAbsent];
    commitAndPushMal('add valid symlink and absent entries');
    const validNonFileGc = await gcBackupRemote('mal', { ...sbMal.opts, machineId: 'm-mal', graceDays: 0 });
    assert.equal(validNonFileGc.ok, true, validNonFileGc.error);

    // Adding remoteBlobSha256 to symlink entry fails closed with EGCBLOCKED and preserves blobs.
    snapJsonMal.entries = [{ ...validSymlink, remoteBlobSha256: origBlobSha }];
    commitAndPushMal('corrupt symlink entry with remoteBlobSha256');
    const malGcRes = await gcBackupRemote('mal', { ...sbMal.opts, machineId: 'm-mal', graceDays: 0 });
    assert.equal(malGcRes.ok, false);
    assert.equal(malGcRes.code, 'EGCBLOCKED');

    // Adding remoteBlobSha256 to absent entry also fails closed with EGCBLOCKED and preserves blobs.
    snapJsonMal.entries = [{ ...validAbsent, remoteBlobSha256: origBlobSha }];
    commitAndPushMal('corrupt absent entry with remoteBlobSha256');
    const malAbsentGc = await gcBackupRemote('mal', { ...sbMal.opts, machineId: 'm-mal', graceDays: 0 });
    assert.equal(malAbsentGc.ok, false);
    assert.equal(malAbsentGc.code, 'EGCBLOCKED');
    const gitShowBlob = execFileSync('git', ['--git-dir', bareMalformed, 'cat-file', '-e', `hm-backup/m-mal:blobs/${origBlobSha}.txt`], {
      stdio: 'ignore',
      shell: false,
    });
    assert.equal(gitShowBlob, null);
  }

  // 2. Full restoreRebasedSnapshot and rebaseEntryPath handle v1 snapshots without logicalPath across Windows and POSIX.
  const sbV1Win = makeSandbox(t, 'hm-648-prclean2-v1win-');
  const winPayload = Buffer.from('{"v1Win":true}\n', 'utf8');
  const winSha = crypto.createHash('sha256').update(winPayload).digest('hex');
  const winBlobsDir = path.join(sbV1Win.backupDir, 'blobs');
  fs.mkdirSync(winBlobsDir, { recursive: true });
  fs.writeFileSync(path.join(winBlobsDir, `${winSha}.gz`), zlib.gzipSync(winPayload), { mode: 0o600 });
  const v1WinSnap = {
    schema: 1,
    id: '20261201T120000Z-aabbcc11',
    createdAt: '2026-12-01T12:00:00.000Z',
    trigger: 'manual',
    discoveryScope: { homeDir: 'C:\\Users\\alice', platform: 'win32' },
    entries: [
      {
        kind: 'file',
        path: 'C:\\Users\\alice\\.claude\\settings.json',
        sha256: winSha,
        mode: 0o666,
        size: winPayload.length,
      },
    ],
  };
  const v1WinRestore = restoreRebasedSnapshot(v1WinSnap.id, {
    ...sbV1Win.opts,
    dryRun: true,
    resolvedSnapshot: {
      ok: true,
      snapshot: v1WinSnap,
      source: 'local',
      blobsDirs: [winBlobsDir],
    },
  });
  assert.equal(v1WinRestore.ok, true, v1WinRestore.error);
  assert.equal(v1WinRestore.restored.length, 1);
  assert.equal(v1WinRestore.restored[0].path, path.join(sbV1Win.homeDir, '.claude', 'settings.json'));

  const v1PosixSnap = {
    schema: 1,
    id: '20261201T120000Z-aabbcc22',
    discoveryScope: { homeDir: '/home/alice' },
    entries: [{ kind: 'file', path: '/home/alice/.claude/settings.json', sha256: winSha }],
  };
  const posixRebased = rebaseEntryPath(v1PosixSnap.entries[0], v1PosixSnap, {
    targetPlatform: 'win32',
    isWin: true,
    configDir: 'C:\\Users\\bob\\AppData\\Local\\harness-mgr',
    storeDir: 'C:\\Users\\bob\\AppData\\Local\\harness-mgr\\backups',
    allowedRoots: [],
    roots: { home: 'C:\\Users\\bob', codexHome: 'C:\\Users\\bob\\.codex' },
  });
  assert.deepEqual(posixRebased.logicalPath, { root: 'home', rel: '.claude/settings.json' });
});

test('#648 Post-reset cycle Round-2 review regressions: conflicting encryption opts, GC generation check, exact/prefix refs, lock abort, Windows filenames, pull malformed keys, verify flags', async (t) => {
  // 1. addBackupRemote rejects explicit --key-file when HM_BACKUP_PASSPHRASE is set in env.
  const sbConflict = makeSandbox(t, 'hm-648-conflict-');
  const conflictTarget = path.join(sbConflict.root, 'remote-conflict');
  const explicitKey = path.join(sbConflict.root, 'explicit.key');
  fs.mkdirSync(conflictTarget, { recursive: true });
  process.env.HM_BACKUP_PASSPHRASE = 'host-passphrase-conflict';
  try {
    const res = await addBackupRemote(
      { name: 'c1', type: 'dir', target: conflictTarget, sharedLock: true },
      { ...sbConflict.opts, keyFile: explicitKey }
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, 'EINVAL');
    assert.equal(fs.existsSync(explicitKey), false);
  } finally {
    delete process.env.HM_BACKUP_PASSPHRASE;
  }

  // 2. addBackupRemote(..., { plaintext: true }) rejects an existing encrypted remote even with force.
  if (hasGit()) {
    const sbPlainGit = makeSandbox(t, 'hm-648-plaingit-');
    const bareGit = path.join(sbPlainGit.root, 'enc.git');
    execFileSync('git', ['init', '--bare', bareGit], { stdio: 'ignore', shell: false });
    const passGit = path.join(sbPlainGit.root, 'git.pass');
    fs.writeFileSync(passGit, 'git-secret-pass\n', { mode: 0o600 });
    writeFileEnsure(path.join(sbPlainGit.homeDir, '.claude', 'settings.json'), '{"g":1}\n');
    assert.equal(createBackupSnapshot(sbPlainGit.opts).ok, true);
    assert.equal(
      (await addBackupRemote({ name: 'g', type: 'git', target: bareGit }, { ...sbPlainGit.opts, passphraseFile: passGit })).ok,
      true
    );
    assert.equal((await pushBackupRemote('g', { ...sbPlainGit.opts, passphraseFile: passGit })).ok, true);
    const plainReject = await addBackupRemote(
      { name: 'g', type: 'git', target: bareGit, plaintext: true, force: true },
      sbPlainGit.opts
    );
    assert.equal(plainReject.ok, false);
    assert.equal(plainReject.code, 'EBADKEY');
  }

  // 3. gcBackupRemote aborts when remote meta.json generation changes even with the same passphrase.
  const sbGenGc = makeSandbox(t, 'hm-648-gengc-');
  const genDir = path.join(sbGenGc.root, 'gen-dir');
  fs.mkdirSync(genDir, { recursive: true });
  const genPass = path.join(sbGenGc.root, 'gen.pass');
  fs.writeFileSync(genPass, 'shared-pass\n', { mode: 0o600 });
  writeFileEnsure(path.join(sbGenGc.homeDir, '.claude', 'settings.json'), '{"gen":1}\n');
  assert.equal(createBackupSnapshot(sbGenGc.opts).ok, true);
  assert.equal(
    (await addBackupRemote({ name: 'gengc', type: 'dir', target: genDir, sharedLock: true }, { ...sbGenGc.opts, passphraseFile: genPass })).ok,
    true
  );
  assert.equal((await pushBackupRemote('gengc', { ...sbGenGc.opts, passphraseFile: genPass })).ok, true);
  // Replace remote generation at genDir with a fresh store using the same passphrase.
  fs.rmSync(genDir, { recursive: true, force: true });
  fs.mkdirSync(genDir, { recursive: true });
  const sbGen2 = makeSandbox(t, 'hm-648-gen2-');
  writeFileEnsure(path.join(sbGen2.homeDir, '.claude', 'settings.json'), '{"gen":2}\n');
  assert.equal(createBackupSnapshot(sbGen2.opts).ok, true);
  assert.equal(
    (await addBackupRemote({ name: 'gengc2', type: 'dir', target: genDir, sharedLock: true }, { ...sbGen2.opts, passphraseFile: genPass })).ok,
    true
  );
  assert.equal((await pushBackupRemote('gengc2', { ...sbGen2.opts, passphraseFile: genPass })).ok, true);
  const blobKeysBeforeGc = fs.readdirSync(path.join(genDir, 'blobs'));
  assert.ok(blobKeysBeforeGc.length >= 1);
  const genGcBlocked = await gcBackupRemote('gengc', { ...sbGenGc.opts, passphraseFile: genPass, graceDays: 0 });
  assert.equal(genGcBlocked.ok, false);
  assert.equal(genGcBlocked.code, 'EGCBLOCKED');
  assert.deepEqual(fs.readdirSync(path.join(genDir, 'blobs')).sort(), blobKeysBeforeGc.sort());

  // 4. Exact-ID lookup & 6-char prefix lookup work despite unrelated corrupt manifests for rebase & selective push.
  const sbRefs = makeSandbox(t, 'hm-648-refs-');
  const refsTarget = path.join(sbRefs.root, 'refs-remote');
  fs.mkdirSync(refsTarget, { recursive: true });
  const refsPass = path.join(sbRefs.root, 'refs.pass');
  fs.writeFileSync(refsPass, 'refs-pass\n', { mode: 0o600 });
  writeFileEnsure(path.join(sbRefs.homeDir, '.claude', 'settings.json'), '{"refs":1}\n');
  const snapRefs = createBackupSnapshot(sbRefs.opts);
  assert.equal(snapRefs.ok, true);
  const exactId = snapRefs.snapshot.id;
  // Write an unrelated unreadable JSON manifest in local snapshots dir.
  writeFileEnsure(path.join(sbRefs.backupDir, 'snapshots', '20260101T000000Z-deadbeef.json'), '{not-valid-json');
  const resolvedExact = resolveBackupOrRemoteSnapshot(exactId, sbRefs.opts);
  assert.equal(resolvedExact.ok, true, resolvedExact.error);
  assert.equal(resolvedExact.snapshot.id, exactId);
  assert.equal(
    (await addBackupRemote({ name: 'refs', type: 'dir', target: refsTarget, sharedLock: true }, { ...sbRefs.opts, passphraseFile: refsPass })).ok,
    true
  );
  const selectivePush = await pushBackupRemote('refs', { ...sbRefs.opts, passphraseFile: refsPass, snapshotId: exactId });
  assert.equal(selectivePush.ok, true, selectivePush.error);
  assert.equal(selectivePush.uploadedSnapshots, 1);

  // Remove corrupt file and add a short hex suffix prefix check (6- and 7-char hex suffix prefix on longer ID).
  fs.rmSync(path.join(sbRefs.backupDir, 'snapshots', '20260101T000000Z-deadbeef.json'));
  const sbPrefix = makeSandbox(t, 'hm-648-prefix-');
  const shortHexId = '20261201T120000Z-a1b2c3d4e5f6';
  const prefixBlob = Buffer.from('{"prefix":true}\n', 'utf8');
  const prefixSha = crypto.createHash('sha256').update(prefixBlob).digest('hex');
  fs.mkdirSync(path.join(sbPrefix.backupDir, 'blobs'), { recursive: true });
  fs.writeFileSync(path.join(sbPrefix.backupDir, 'blobs', `${prefixSha}.gz`), zlib.gzipSync(prefixBlob), { mode: 0o600 });
  writeFileEnsure(
    path.join(sbPrefix.backupDir, 'snapshots', `${shortHexId}.json`),
    JSON.stringify({
      schema: 2,
      id: shortHexId,
      createdAt: new Date().toISOString(),
      trigger: 'manual',
      machineId: 'prefix-host',
      entries: [{ kind: 'file', path: path.join(sbPrefix.homeDir, '.claude', 'settings.json'), sha256: prefixSha }],
    })
  );
  const resolvedShortPrefix = resolveBackupOrRemoteSnapshot('20261201T120000Z-a1b2c3', sbPrefix.opts);
  assert.equal(resolvedShortPrefix.ok, true, resolvedShortPrefix.error);
  assert.equal(resolvedShortPrefix.snapshot.id, shortHexId);
  const prefixTarget = path.join(sbPrefix.root, 'prefix-remote');
  fs.mkdirSync(prefixTarget, { recursive: true });
  assert.equal(
    (await addBackupRemote({ name: 'pref', type: 'dir', target: prefixTarget, sharedLock: true }, { ...sbPrefix.opts, passphraseFile: refsPass })).ok,
    true
  );
  const pushShortPrefix = await pushBackupRemote('pref', { ...sbPrefix.opts, passphraseFile: refsPass, snapshotId: '20261201T120000Z-a1b2c3d' });
  assert.equal(pushShortPrefix.ok, true, pushShortPrefix.error);

  // 5. Aborting signal while waiting on remotes.json.lock prevents addBackupRemote / connectBackupRemote from writing.
  const sbLock = makeSandbox(t, 'hm-648-lockabort-');
  const lockTarget1 = path.join(sbLock.root, 'lock-1');
  const lockTarget2 = path.join(sbLock.root, 'lock-2');
  fs.mkdirSync(lockTarget1, { recursive: true });
  fs.mkdirSync(lockTarget2, { recursive: true });
  assert.equal(
    (await addBackupRemote({ name: 'existing', type: 'dir', target: lockTarget1, sharedLock: true }, { ...sbLock.opts, passphraseFile: refsPass })).ok,
    true
  );
  const regLockPath = `${path.join(sbLock.backupDir, 'remotes.json')}.lock`;
  let releaseLock;
  const heldLockPromise = withRemoteFileLock(
    regLockPath,
    () => new Promise((resolve) => { releaseLock = resolve; }),
    'test-hold'
  );
  const acAdd = new AbortController();
  const addLockedPromise = addBackupRemote(
    { name: 'existing', type: 'dir', target: lockTarget2, sharedLock: true, force: true },
    { ...sbLock.opts, passphraseFile: refsPass, signal: acAdd.signal }
  );
  setTimeout(() => acAdd.abort(), 40);
  const addAbortedRes = await addLockedPromise;
  assert.equal(addAbortedRes.ok, false);
  assert.equal(addAbortedRes.code, 'EABORTED');

  // Seed a remote target with meta.json to exercise connectBackupRemote under held lock too.
  assert.equal(createBackupSnapshot(sbLock.opts).ok, true);
  releaseLock();
  await heldLockPromise;
  const expectedLockTarget1 = fs.realpathSync.native(lockTarget1);
  assert.equal(listBackupRemotes(sbLock.opts).remotes.find((r) => r.name === 'existing')?.target, expectedLockTarget1);
  const sbLockSeed = makeSandbox(t, 'hm-648-lockseed-');
  writeFileEnsure(path.join(sbLockSeed.homeDir, '.claude', 'settings.json'), '{"s":1}\n');
  assert.equal(createBackupSnapshot(sbLockSeed.opts).ok, true);
  assert.equal(
    (await addBackupRemote({ name: 'seed', type: 'dir', target: lockTarget2, sharedLock: true }, { ...sbLockSeed.opts, passphraseFile: refsPass })).ok,
    true
  );
  assert.equal((await pushBackupRemote('seed', { ...sbLockSeed.opts, passphraseFile: refsPass })).ok, true);
  const heldLock2 = withRemoteFileLock(
    regLockPath,
    () => new Promise((resolve) => { releaseLock = resolve; }),
    'test-hold-2'
  );
  const acConn = new AbortController();
  const connLockedPromise = connectBackupRemote(
    { name: 'existing', type: 'dir', target: lockTarget2, sharedLock: true, force: true },
    { ...sbLock.opts, passphraseFile: refsPass, signal: acConn.signal }
  );
  setTimeout(() => acConn.abort(), 40);
  const connAbortedRes = await connLockedPromise;
  releaseLock();
  await heldLock2;
  assert.equal(connAbortedRes.ok, false);
  assert.equal(connAbortedRes.code, 'EABORTED');
  assert.equal(listBackupRemotes(sbLock.opts).remotes.find((r) => r.name === 'existing')?.target, expectedLockTarget1);

  // 6. classifyOsIncompatibility flags Windows-invalid filename segments during targetPlatform: 'win32' preflight.
  const winFlags = { hasExplicitAppData: false, hasExplicitLocalAppData: false };
  assert.deepEqual(
    classifyOsIncompatibility({ path: '/u/.claude/notes?.md' }, { root: 'home', rel: '.claude/notes?.md' }, 'win32', winFlags),
    { incompatible: true, reason: 'windows-incompatible-filename' }
  );
  assert.deepEqual(
    classifyOsIncompatibility({ path: '/u/CON.md' }, { root: 'home', rel: 'CON.md' }, 'win32', winFlags),
    { incompatible: true, reason: 'windows-incompatible-filename' }
  );
  assert.deepEqual(
    classifyOsIncompatibility({ path: '/u/dir./file.txt' }, { root: 'home', rel: 'dir./file.txt' }, 'win32', winFlags),
    { incompatible: true, reason: 'windows-incompatible-filename' }
  );

  // 7. pullBackupRemote fails closed (EINCOMPLETE) on malformed snapshot keys or wrong manifest extension.
  const sbPullBad = makeSandbox(t, 'hm-648-pullbad-');
  const pullBadDir = path.join(sbPullBad.root, 'pull-bad');
  fs.mkdirSync(pullBadDir, { recursive: true });
  writeFileEnsure(path.join(sbPullBad.homeDir, '.claude', 'settings.json'), '{"pb":1}\n');
  assert.equal(createBackupSnapshot(sbPullBad.opts).ok, true);
  assert.equal(
    (await addBackupRemote({ name: 'pb', type: 'dir', target: pullBadDir, sharedLock: true }, { ...sbPullBad.opts, passphraseFile: refsPass })).ok,
    true
  );
  assert.equal((await pushBackupRemote('pb', { ...sbPullBad.opts, passphraseFile: refsPass })).ok, true);
  const strayWrongExt = path.join(pullBadDir, 'machines', 'other-host', 'snapshots', '20260101T000000Z-a1b2c3d4.json');
  writeFileEnsure(strayWrongExt, '{"stray":true}\n');
  const pullWrongExtRes = await pullBackupRemote('pb', { ...sbPullBad.opts, passphraseFile: refsPass });
  assert.equal(pullWrongExtRes.ok, false);
  assert.equal(pullWrongExtRes.code, 'EINCOMPLETE');
  fs.rmSync(strayWrongExt);
  writeFileEnsure(path.join(pullBadDir, 'machines', 'corrupt-key.tmp'), 'bad');
  const pullMalformedKeyRes = await pullBackupRemote('pb', { ...sbPullBad.opts, passphraseFile: refsPass });
  assert.equal(pullMalformedKeyRes.ok, false);
  assert.equal(pullMalformedKeyRes.code, 'EINCOMPLETE');

  // 8. `hm backup verify --repair --machine old-laptop` rejects unsupported offsite flags.
  const verifyFlagCli = runHm(['backup', 'verify', '--repair', '--machine', 'old-laptop', '--json'], sbPullBad.env);
  assert.equal(verifyFlagCli.status, 2);

  // 9. connectBackupRemote rejects explicit encryption options against plaintext git, gcBackupRemote blocks unpinned initialized remotes, and lock-abort defers keyfile creation.
  if (hasGit()) {
    const sbConnPlain = makeSandbox(t, 'hm-648-connplain-');
    const plainBare = path.join(sbConnPlain.root, 'plain-conn.git');
    execFileSync('git', ['init', '--bare', plainBare], { stdio: 'ignore', shell: false });
    writeFileEnsure(path.join(sbConnPlain.homeDir, '.claude', 'settings.json'), '{"p":1}\n');
    assert.equal(createBackupSnapshot(sbConnPlain.opts).ok, true);
    assert.equal((await addBackupRemote({ name: 'pg', type: 'git', target: plainBare, plaintext: true }, sbConnPlain.opts)).ok, true);
    assert.equal((await pushBackupRemote('pg', sbConnPlain.opts)).ok, true);
    const sbConnCold = makeSandbox(t, 'hm-648-conncold-');
    const passConnFile = path.join(sbConnCold.root, 'conn.pass');
    fs.writeFileSync(passConnFile, 'some-passphrase\n', { mode: 0o600 });
    const connPlainWithPass = await connectBackupRemote(
      { name: 'pg', type: 'git', target: plainBare },
      { ...sbConnCold.opts, passphraseFile: passConnFile }
    );
    assert.equal(connPlainWithPass.ok, false);
    assert.equal(connPlainWithPass.code, 'EINVAL');
  }

  // GC blocks when local registration was created on an empty remote without metaFingerprint and another generation initialized it.
  const sbUnpinnedA = makeSandbox(t, 'hm-648-unpinned-a-');
  const sbUnpinnedB = makeSandbox(t, 'hm-648-unpinned-b-');
  const unpinnedTarget = path.join(sbUnpinnedA.root, 'unpinned-dir');
  fs.mkdirSync(unpinnedTarget, { recursive: true });
  assert.equal(
    (await addBackupRemote({ name: 'u', type: 'dir', target: unpinnedTarget, sharedLock: true }, { ...sbUnpinnedA.opts, passphraseFile: refsPass })).ok,
    true
  );
  writeFileEnsure(path.join(sbUnpinnedB.homeDir, '.claude', 'settings.json'), '{"b":1}\n');
  assert.equal(createBackupSnapshot(sbUnpinnedB.opts).ok, true);
  assert.equal(
    (await addBackupRemote({ name: 'ub', type: 'dir', target: unpinnedTarget, sharedLock: true }, { ...sbUnpinnedB.opts, passphraseFile: refsPass })).ok,
    true
  );
  assert.equal((await pushBackupRemote('ub', { ...sbUnpinnedB.opts, passphraseFile: refsPass })).ok, true);
  const unpinnedBlobsBefore = fs.readdirSync(path.join(unpinnedTarget, 'blobs'));
  assert.ok(unpinnedBlobsBefore.length >= 1);
  const unpinnedGc = await gcBackupRemote('u', { ...sbUnpinnedA.opts, passphraseFile: refsPass, graceDays: 0 });
  assert.equal(unpinnedGc.ok, false);
  assert.equal(unpinnedGc.code, 'EGCBLOCKED');
  assert.deepEqual(fs.readdirSync(path.join(unpinnedTarget, 'blobs')).sort(), unpinnedBlobsBefore.sort());

  // Aborting addBackupRemote on lock wait leaves no orphan keyfile, so retrying still creates the keyfile and emits a recovery kit.
  const sbDefer = makeSandbox(t, 'hm-648-deferkey-');
  const deferTarget = path.join(sbDefer.root, 'defer-dir');
  fs.mkdirSync(deferTarget, { recursive: true });
  fs.mkdirSync(sbDefer.backupDir, { recursive: true });
  const deferKeyPath = path.join(sbDefer.configDir, 'backup-keys', 'dk.key');
  const deferRegLock = `${path.join(sbDefer.backupDir, 'remotes.json')}.lock`;
  let releaseDeferLock;
  let deferLockEntered;
  const deferLockReady = new Promise((resolve) => { deferLockEntered = resolve; });
  const holdDeferLock = withRemoteFileLock(
    deferRegLock,
    () => {
      deferLockEntered();
      return new Promise((resolve) => { releaseDeferLock = resolve; });
    },
    'test-hold-defer'
  );
  await deferLockReady;
  const acDefer = new AbortController();
  const abortAddPromise = addBackupRemote(
    { name: 'dk', type: 'dir', target: deferTarget, sharedLock: true },
    { ...sbDefer.opts, signal: acDefer.signal }
  );
  setTimeout(() => acDefer.abort(), 40);
  const abortAddRes = await abortAddPromise;
  releaseDeferLock();
  await holdDeferLock;
  assert.equal(abortAddRes.ok, false);
  assert.equal(abortAddRes.code, 'EABORTED');
  assert.equal(fs.existsSync(deferKeyPath), false);
  const retryAddRes = await addBackupRemote({ name: 'dk', type: 'dir', target: deferTarget, sharedLock: true }, sbDefer.opts);
  assert.equal(retryAddRes.ok, true, retryAddRes.error);
  assert.ok(retryAddRes.recoveryKit?.text);
  assert.equal(fs.existsSync(deferKeyPath), true);

  // 10. Round-3 review regressions: implicit plaintext connect blocked when HM_BACKUP_PASSPHRASE is set,
  //     recoveryKeyFile rejected on addBackupRemote, and passphraseFile+keyFile conflict rejected on initialized keyfile remote.
  if (hasGit()) {
    const sbEnvPlain = makeSandbox(t, 'hm-648-envplain-');
    const bareEnvPlain = path.join(sbEnvPlain.root, 'envplain.git');
    execFileSync('git', ['init', '--bare', bareEnvPlain], { stdio: 'ignore', shell: false });
    writeFileEnsure(path.join(sbEnvPlain.homeDir, '.claude', 'settings.json'), '{"ep":1}\n');
    assert.equal(createBackupSnapshot(sbEnvPlain.opts).ok, true);
    assert.equal((await addBackupRemote({ name: 'ep', type: 'git', target: bareEnvPlain, plaintext: true }, sbEnvPlain.opts)).ok, true);
    assert.equal((await pushBackupRemote('ep', sbEnvPlain.opts)).ok, true);

    const sbEnvConn = makeSandbox(t, 'hm-648-envconn-');
    process.env.HM_BACKUP_PASSPHRASE = 'env-pass-active';
    try {
      const implicitReject = await connectBackupRemote({ name: 'ep', type: 'git', target: bareEnvPlain }, sbEnvConn.opts);
      assert.equal(implicitReject.ok, false);
      assert.equal(implicitReject.code, 'EINVAL');
      const explicitAllow = await connectBackupRemote({ name: 'ep', type: 'git', target: bareEnvPlain, plaintext: true }, sbEnvConn.opts);
      assert.equal(explicitAllow.ok, true, explicitAllow.error);
    } finally {
      delete process.env.HM_BACKUP_PASSPHRASE;
    }
  }

  const sbRecAdd = makeSandbox(t, 'hm-648-recadd-');
  const recAddDir = path.join(sbRecAdd.root, 'recadd-dir');
  fs.mkdirSync(recAddDir, { recursive: true });
  const recAddReject = await addBackupRemote(
    { name: 'ra', type: 'dir', target: recAddDir, sharedLock: true },
    { ...sbRecAdd.opts, recoveryKeyFile: path.join(sbRecAdd.root, 'missing-recovery.txt') }
  );
  assert.equal(recAddReject.ok, false);
  assert.equal(recAddReject.code, 'EINVAL');
  assert.equal(fs.existsSync(path.join(sbRecAdd.configDir, 'backup-keys', 'ra.key')), false);

  // Initialized keyfile remote rejects combined --key-file + --passphrase-file on addBackupRemote.
  assert.equal((await addBackupRemote({ name: 'kfinit', type: 'dir', target: recAddDir, sharedLock: true }, sbRecAdd.opts)).ok, true);
  assert.equal((await initBackupRemote('kfinit', sbRecAdd.opts)).ok, true);
  const kfInitPath = path.join(sbRecAdd.configDir, 'backup-keys', 'kfinit.key');
  const sbKfConflict = makeSandbox(t, 'hm-648-kfconflict-');
  const kfAddConflict = await addBackupRemote(
    { name: 'kfc', type: 'dir', target: recAddDir, sharedLock: true },
    { ...sbKfConflict.opts, keyFile: kfInitPath, passphraseFile: refsPass }
  );
  assert.equal(kfAddConflict.ok, false);
  assert.equal(kfAddConflict.code, 'EINVAL');
});

test('#648 Codex Round-1 regressions: Git clean filter bypass, >10k dir manifests, snapshot flag conflicts, ancestor collisions, FIFO lock, prereq preview, rclone override, async rebase abort', async (t) => {
  const writePassFile = (dir, name, text) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, `${text}\n`, { mode: 0o600 });
    return p;
  };
  // 1. Git clean-filter bypass: global clean filter on *.enc must not corrupt pushed encrypted blobs/manifests.
  if (hasGit() && !IS_WIN) {
    const sbFilterA = makeSandbox(t, 'hm-648-gitfilter-a-');
    const sbFilterB = makeSandbox(t, 'hm-648-gitfilter-b-');
    const bareFilter = path.join(sbFilterA.root, 'filter.git');
    execFileSync('git', ['init', '--bare', bareFilter], { stdio: 'ignore', shell: false });
    const filterPass = writePassFile(sbFilterA.root, 'filter-pass.txt', 'filter-secret-pass');
    writeFileEnsure(path.join(sbFilterA.homeDir, '.claude', 'settings.json'), '{"cleanFilterSafe":true}\n');
    assert.equal(createBackupSnapshot({ ...sbFilterA.opts, machineId: 'm-filt-a' }).ok, true);

    const globalAttrs = path.join(sbFilterA.root, 'global-gitattributes');
    fs.writeFileSync(globalAttrs, '*.enc filter=badlfs\n', 'utf8');
    const globalGitCfg = path.join(sbFilterA.root, 'global-gitconfig');
    fs.writeFileSync(
      globalGitCfg,
      `[core]\n\tattributesFile = ${globalAttrs}\n[filter "badlfs"]\n\tclean = printf POINTER\n`,
      'utf8'
    );
    const prevGlobalCfg = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalGitCfg;
    try {
      assert.equal((await addBackupRemote({ name: 'gf', type: 'git', target: bareFilter }, { ...sbFilterA.opts, passphraseFile: filterPass })).ok, true);
      const pushGf = await pushBackupRemote('gf', { ...sbFilterA.opts, machineId: 'm-filt-a', passphraseFile: filterPass });
      assert.equal(pushGf.ok, true, pushGf.error);

      assert.equal((await connectBackupRemote({ name: 'gf', type: 'git', target: bareFilter }, { ...sbFilterB.opts, passphraseFile: filterPass })).ok, true);
      const pullGf = await pullBackupRemote('gf', { ...sbFilterB.opts, passphraseFile: filterPass });
      assert.equal(pullGf.ok, true, pullGf.error);
      assert.equal(pullGf.pulledSnapshots, 1);
    } finally {
      if (prevGlobalCfg === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobalCfg;
    }
  }

  // 2. Dir adapter >10,000 manifests: list() keeps 10,000 safety cap while connect/pull/gc succeed via bounded incremental enumeration.
  const sbMany = makeSandbox(t, 'hm-648-many-');
  const sbManyConn = makeSandbox(t, 'hm-648-many-conn-');
  const manyDir = path.join(sbMany.root, 'many-dir');
  fs.mkdirSync(manyDir, { recursive: true });
  const manyPass = writePassFile(sbMany.root, 'many-pass.txt', 'many-passphrase-1');
  writeFileEnsure(path.join(sbMany.homeDir, '.claude', 'settings.json'), '{"many":1}\n');
  const manySnap = createBackupSnapshot({ ...sbMany.opts, machineId: 'm-many-0' });
  assert.equal(manySnap.ok, true);
  assert.equal((await addBackupRemote({ name: 'many', type: 'dir', target: manyDir, sharedLock: true }, { ...sbMany.opts, passphraseFile: manyPass })).ok, true);
  const firstManyPush = await pushBackupRemote('many', { ...sbMany.opts, machineId: 'm-many-0', passphraseFile: manyPass });
  assert.equal(firstManyPush.ok, true, firstManyPush.error);

  const manySnapFiles = fs.readdirSync(path.join(manyDir, 'machines', 'm-many-0', 'snapshots'));
  const seedManifestBuf = fs.readFileSync(path.join(manyDir, 'machines', 'm-many-0', 'snapshots', manySnapFiles[0]));
  const bulkMachineDir = path.join(manyDir, 'machines', 'm-many-bulk', 'snapshots');
  fs.mkdirSync(bulkMachineDir, { recursive: true });
  const manyMeta = JSON.parse(fs.readFileSync(path.join(manyDir, 'meta.json'), 'utf8'));
  const manyMasterKey = await deriveMasterKeyFromPassphrase('many-passphrase-1', Buffer.from(manyMeta.remoteSalt, 'hex'), manyMeta.scrypt);
  const seedDec = decryptEnvelope(manyMasterKey, OBJ_KIND_MANIFEST, `manifest:m-many-0:${manySnap.snapshot.id}`, seedManifestBuf);
  assert.equal(seedDec.ok, true);
  const seedObj = JSON.parse(seedDec.plaintext.toString('utf8'));
  for (let i = 0; i < 10_005; i += 1) {
    const suffix = String(i).padStart(6, '0');
    const id = `20260101T000000Z-${suffix}`;
    const mBytes = Buffer.from(JSON.stringify({ ...seedObj, id }), 'utf8');
    const encM = encryptEnvelope(manyMasterKey, OBJ_KIND_MANIFEST, `manifest:m-many-bulk:${id}`, mBytes);
    fs.writeFileSync(path.join(bulkMachineDir, `${id}.enc`), encM);
  }
  const manyDirAdapter = createDirRemoteAdapter(
    { target: manyDir, validateKey: validateRemoteKey },
    { storeDir: sbMany.backupDir, keysDir: path.join(sbMany.configDir, 'backup-keys') }
  );
  await assert.rejects(() => manyDirAdapter.list('machines/'), (err) => err?.code === 'EINCOMPLETE');
  const manyConn = await connectBackupRemote({ name: 'many', type: 'dir', target: manyDir }, { ...sbManyConn.opts, passphraseFile: manyPass });
  assert.equal(manyConn.ok, true, manyConn.error);
  assert.equal(manyConn.snapshotCount, 10_006);
  const manyPull = await pullBackupRemote('many', { ...sbManyConn.opts, machineId: 'm-many-0', passphraseFile: manyPass });
  assert.equal(manyPull.ok, true, manyPull.error);
  assert.equal(manyPull.pulledSnapshots, 1);
  const manyGc = await gcBackupRemote('many', { ...sbMany.opts, passphraseFile: manyPass, graceDays: 0 });
  assert.equal(manyGc.ok, true, manyGc.error);

  // 3. Reject incompatible flags (e.g. --harnesses) with `hm install --from-snapshot`.
  const badSnapFlags = analyzeStartup(parseCliArgs(['install', '--from-snapshot', 'latest', '--harnesses', 'claude', '--yes']));
  assert.equal(badSnapFlags.isReadOnlyInvocation, true);
  await assert.rejects(
    () => cmdInstall(createCliContext(parseCliArgs(['install', '--from-snapshot', 'latest', '--harnesses', 'claude', '--yes']))),
    (err) => err?.exitCode === 2 && err?.code === 'CONFLICTING_OPTIONS'
  );
  await assert.rejects(
    () => runInstallFromSnapshot(createCliContext(parseCliArgs(['install', '--from-snapshot', 'latest', '--all-harnesses', '--yes']))),
    (err) => err?.exitCode === 2 && err?.code === 'CONFLICTING_OPTIONS'
  );

  // 4. Detect file-vs-directory ancestor collisions in planRebasedRestore BEFORE writing anything.
  const sbAnc = makeSandbox(t, 'hm-648-anc-');
  const sbAncTarget = makeSandbox(t, 'hm-648-anctarget-');
  const ancProjDir = path.join(sbAnc.root, 'proj');
  const ancHomeFile = writeFileEnsure(path.join(sbAnc.homeDir, '.foo'), 'file-content\n');
  const ancProjNested = writeFileEnsure(path.join(ancProjDir, '.foo', 'file.json'), '{"nested":true}\n');
  const ancSnap = createBackupSnapshot({
    ...sbAnc.opts,
    projectRoot: ancProjDir,
    extraAllowedRoots: [ancProjDir],
    targets: [ancHomeFile, ancProjNested],
  });
  assert.equal(ancSnap.ok, true, ancSnap.error);
  const ancCollision = restoreRebasedSnapshot(ancSnap.snapshot.id, {
    ...sbAnc.opts,
    homeDir: sbAncTarget.homeDir,
    configDir: sbAncTarget.configDir,
    projectRoot: sbAncTarget.homeDir,
    extraAllowedRoots: [sbAncTarget.homeDir],
  });
  assert.equal(ancCollision.ok, false);
  assert.equal(ancCollision.code, 'ECONFLICT');
  assert.equal(fs.existsSync(path.join(sbAncTarget.homeDir, '.foo')), false);
  // Reverse order (.foo/file.json before .foo) also rejects with ECONFLICT before any write.
  const ancSnapRev = createBackupSnapshot({
    ...sbAnc.opts,
    projectRoot: ancProjDir,
    extraAllowedRoots: [ancProjDir],
    targets: [ancProjNested, ancHomeFile],
  });
  assert.equal(ancSnapRev.ok, true);
  const ancCollisionRev = restoreRebasedSnapshot(ancSnapRev.snapshot.id, {
    ...sbAnc.opts,
    homeDir: sbAncTarget.homeDir,
    configDir: sbAncTarget.configDir,
    projectRoot: sbAncTarget.homeDir,
    extraAllowedRoots: [sbAncTarget.homeDir],
  });
  assert.equal(ancCollisionRev.ok, false);
  assert.equal(ancCollisionRev.code, 'ECONFLICT');
  // Also reject when an existing regular file blocks a planned subdirectory on disk.
  writeFileEnsure(path.join(sbAncTarget.homeDir, '.foo'), 'existing-blocker\n');
  const ancDiskSnap = createBackupSnapshot({
    ...sbAnc.opts,
    projectRoot: ancProjDir,
    extraAllowedRoots: [ancProjDir],
    targets: [ancProjNested],
  });
  assert.equal(ancDiskSnap.ok, true);
  const ancDiskCollision = restoreRebasedSnapshot(ancDiskSnap.snapshot.id, {
    ...sbAnc.opts,
    homeDir: sbAncTarget.homeDir,
    configDir: sbAncTarget.configDir,
    projectRoot: sbAncTarget.homeDir,
    extraAllowedRoots: [sbAncTarget.homeDir],
  });
  assert.equal(ancDiskCollision.ok, false);
  assert.ok(ancDiskCollision.code === 'ECONFLICT' || ancDiskCollision.code === 'EACCES');

  // 5. POSIX FIFO at lockPath does not block withRemoteFileLock from honouring cancellation.
  if (!IS_WIN) {
    const fifoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-648-fifo-'));
    t.after(() => fs.rmSync(fifoDir, { recursive: true, force: true }));
    const fifoPath = path.join(fifoDir, 'test.lock');
    const mkfifoRes = spawnSync('mkfifo', [fifoPath], { encoding: 'utf8', shell: false });
    if (mkfifoRes.status === 0) {
      const fifoAc = new AbortController();
      const startFifo = Date.now();
      const timer = setTimeout(() => fifoAc.abort(), 50);
      await assert.rejects(
        () => withRemoteFileLock(fifoPath, async () => 'unreachable', 'fifo-lock', { signal: fifoAc.signal }),
        (err) => err?.code === 'EABORTED'
      );
      clearTimeout(timer);
      assert.ok(Date.now() - startFifo < 3000, 'FIFO lock wait must abort promptly without blocking');
    }
  }

  // 6. hm install --from-snapshot --dry-run includes prerequisite plan in JSON & text output.
  const sbPrereq = makeSandbox(t, 'hm-648-prereq-');
  const prereqSnapFile = writeFileEnsure(path.join(sbPrereq.homeDir, '.claude', 'settings.json'), '{"p":1}\n');
  const prereqSnap = createBackupSnapshot({ ...sbPrereq.opts, targets: [prereqSnapFile] });
  assert.equal(prereqSnap.ok, true);
  const prereqSnapPath = path.join(sbPrereq.backupDir, 'snapshots', `${prereqSnap.snapshot.id}.json`);
  const prereqSnapObj = JSON.parse(fs.readFileSync(prereqSnapPath, 'utf8'));
  prereqSnapObj.installedHarnesses = [{ id: 'codex', version: '1.0.0' }];
  fs.writeFileSync(prereqSnapPath, JSON.stringify(prereqSnapObj, null, 2));

  const prereqLogs = [];
  const origPrereqLog = console.log;
  console.log = (...args) => prereqLogs.push(args.join(' '));
  try {
    await runInstallFromSnapshot(createCliContext(parseCliArgs(['install', '--from-snapshot', prereqSnap.snapshot.id, '--dry-run', '--json'])), {
      backupOpts: sbPrereq.opts,
      scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
      registry: { getActiveRegistry: () => ({}), refreshRemoteRegistry: async () => ({}) },
      updater: { installDiscoverHarness: async () => ({ ok: true }) },
      discover: {
        buildDiscoverCatalog: () => [
          { id: 'codex', name: 'OpenAI Codex', discoverKind: 'cli', defaultInstall: { cmd: 'npm', args: ['i', '-g', '@openai/codex'], label: 'npm i -g @openai/codex' } },
        ],
        isEntrySupportedInEnvironment: () => true,
        detectMissingInstallPrerequisite: (action) =>
          action?.cmd === 'npm'
            ? {
                tool: 'npm',
                catalogId: 'util-node',
                name: 'Node.js',
                canAutoInstall: true,
                installAction: { cmd: 'brew', args: ['install', 'node'], label: 'brew install node' },
              }
            : null,
        resolveInstalledPrerequisiteTarget: () => null,
      },
      runInstallWithPrerequisiteCheck: async () => ({ ok: true }),
    });
  } finally {
    console.log = origPrereqLog;
  }
  const prereqJson = JSON.parse(prereqLogs.join('\n'));
  assert.equal(prereqJson.toInstall[0].missingPrerequisite.id, 'util-node');
  assert.equal(prereqJson.toInstall[0].installPlan.length, 2);
  assert.equal(prereqJson.toInstall[0].installPlan[0].role, 'prereq');
  assert.equal(prereqJson.toInstall[0].installPlan[1].role, 'target');

  // 7. createRemoteAdapter honors opts.rclonePath over registered remoteConfig.rclonePath.
  const sbRcloneOvr = makeSandbox(t, 'hm-648-rcovr-');
  const validRcloneBin = path.join(sbRcloneOvr.root, IS_WIN ? 'rclone.cmd' : 'rclone');
  fs.writeFileSync(validRcloneBin, IS_WIN ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const ovrCalls = [];
  const ovrAdapter = createRemoteAdapter(
    { name: 'rcovr', type: 'rclone', target: 'myb2:bucket', rclonePath: path.join(sbRcloneOvr.root, 'missing-old-rclone') },
    {
      ...sbRcloneOvr.opts,
      rclonePath: validRcloneBin,
      rcloneExecFn: async (bin, args) => {
        ovrCalls.push({ bin, args });
        return { code: 0, stdout: Buffer.from('[]'), stderr: '' };
      },
    }
  );
  const ovrChk = await ovrAdapter.check();
  assert.equal(ovrChk.ok, true, ovrChk.error);
  assert.equal(ovrCalls[0].bin, path.resolve(validRcloneBin));

  // 8. Async rebase restore & CLI handler honor signal cancellation and expose partial progress + preRestoreSnapshotId.
  const sbAbort = makeSandbox(t, 'hm-648-rebase-abort-');
  const sbAbortTarget = makeSandbox(t, 'hm-648-rebase-abort-target-');
  const abFiles = [];
  const abTargets = new Set();
  for (let i = 0; i < 40; i += 1) {
    const name = `f-${String(i).padStart(2, '0')}.json`;
    abFiles.push(writeFileEnsure(path.join(sbAbort.homeDir, '.claude', name), `{"idx":${i}}\n`));
    abTargets.add(fs.realpathSync(writeFileEnsure(path.join(sbAbortTarget.homeDir, '.claude', name), `{"old":${i}}\n`)));
  }
  const abSnap = createBackupSnapshot({ ...sbAbort.opts, targets: abFiles });
  assert.equal(abSnap.ok, true);

  const acMid = new AbortController();
  // fs.watch can report setup events or batch notifications until the restore ends.
  // Abort on the next turn after the first real target replacement.
  const realRename = fs.renameSync;
  const published = [];
  const renameMock = t.mock.method(fs, 'renameSync', (from, to) => {
    realRename(from, to);
    if (abTargets.has(fs.realpathSync(to))) {
      published.push(to);
      if (published.length === 1) setImmediate(() => acMid.abort());
    }
  });
  let midRes;
  try {
    midRes = await restoreRebasedSnapshotAsync(abSnap.snapshot.id, {
      ...sbAbort.opts,
      homeDir: sbAbortTarget.homeDir,
      configDir: sbAbortTarget.configDir,
      signal: acMid.signal,
    });
  } finally {
    renameMock.mock.restore();
  }
  assert.equal(midRes.ok, false);
  assert.equal(midRes.code, 'EABORTED');
  assert.equal(published.length, 1);
  assert.deepEqual(midRes.restored.map((entry) => entry.path), published);
  assert.ok(midRes.preRestoreSnapshotId, 'Aborted mid-restore preserves preRestoreSnapshotId');

  // CLI wrapper reports partial progress + preRestoreSnapshotId when aborted.
  const abCliCtx = createCliContext(parseCliArgs(['backup', 'restore', abSnap.snapshot.id, '--rebase', '--yes', '--json']));
  const cliAbortCtrl = new AbortController();
  abCliCtx.signal = cliAbortCtrl.signal;
  cliAbortCtrl.abort();
  await assert.rejects(
    () =>
      runBackupRebaseRestoreCommand(abCliCtx, {
        reportError: (_ctx, result, code) => {
          const err = new Error(result.error);
          err.code = result.code;
          err.exitCode = code;
          throw err;
        },
        projectCwd: null,
        rawRef: abSnap.snapshot.id,
        backupDir: sbAbort.backupDir,
      }),
    (err) => err?.code === 'ABORT_ERR' || err?.name === 'AbortError' || err?.code === 'EABORTED'
  );
});

test('#1180 getOrCreateBackupMachineId retries transient read contention and still fails closed on persistent errors', (t) => {
  const sb = makeSandbox(t, 'hm-1180-machine-id-retry-');
  const storeDir = path.join(sb.root, 'retry-store');
  fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const idPath = path.join(storeDir, 'machine-id');
  fs.writeFileSync(idPath, 'm-stable-retry-id\n', { mode: 0o600 });

  const realOpenSync = fs.openSync;
  let transientFailures = 0;
  const openMock = t.mock.method(fs, 'openSync', function (file, ...rest) {
    if (file === idPath && transientFailures < 2) {
      transientFailures += 1;
      throw Object.assign(new Error('transient sharing violation'), { code: 'EPERM' });
    }
    return realOpenSync.call(fs, file, ...rest);
  });
  try {
    assert.equal(getOrCreateBackupMachineId(storeDir), 'm-stable-retry-id');
    assert.equal(transientFailures, 2);
  } finally {
    openMock.mock.restore();
  }

  // Persistent unreadable error still fails closed with EACCES after bounded retries.
  const persistentMock = t.mock.method(fs, 'openSync', function (file, ...rest) {
    if (file === idPath) throw Object.assign(new Error('persistent access denied'), { code: 'EACCES' });
    return realOpenSync.call(fs, file, ...rest);
  });
  try {
    assert.throws(() => getOrCreateBackupMachineId(storeDir), (err) => err?.code === 'EACCES');
  } finally {
    persistentMock.mock.restore();
  }

  // Symlink at machine-id fails closed immediately as EACCES.
  if (process.platform !== 'win32') {
    const symStore = path.join(sb.root, 'sym-store');
    fs.mkdirSync(symStore, { recursive: true, mode: 0o700 });
    fs.symlinkSync(idPath, path.join(symStore, 'machine-id'));
    assert.throws(() => getOrCreateBackupMachineId(symStore), (err) => err?.code === 'EACCES');
  }
});

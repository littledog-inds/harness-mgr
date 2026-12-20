import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib, { gzipSync } from 'node:zlib';
import crypto, { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import childProcess, { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSandbox as createSharedSandbox, writeFileEnsure as writeSharedFileEnsure } from '../helpers/sandbox.js';
import { runHm as runSharedHm } from '../helpers/run-hm.js';
import * as backupMod from '../../src/backup.js';
import {
  BACKUP_SCHEMA_VERSION,
  MAX_FILE_BYTES,
  MAX_SKILL_DIR_BYTES,
  MAX_STORE_BYTES,
  MAX_SNAPSHOTS,
  isValidSnapshotId,
  getBackupStoreDir,
  discoverBackupTargets,
  discoverBackupTargetsDetailed,
  createBackupSnapshot,
  createBackupSnapshotAsync,
  createPreMutationBackup,
  listBackupSnapshots,
  listBackupSnapshotsAsync,
  getBackupSnapshot,
  diffBackupSnapshot,
  restoreBackupSnapshot,
  restoreBackupSnapshotAsync,
  deleteBackupSnapshot,
  pruneBackupStore,
  exportBackupSnapshot,
  MAX_MANIFEST_BYTES,
  diffBackupSnapshotAsync,
  getBackupSnapshotAsync,
  setBackupSnapshotPinned,
  deleteBackupSnapshotAsync,
  exportBackupSnapshotAsync,
  findUndoBackupSnapshot,
  pruneBackupStoreAsync,
  resolveBackupSnapshotRef,
  setBackupSnapshotPinnedAsync,
  tryWithBackupStoreLock,
} from '../../src/backup.js';
import {
  setColorEnabled,
  isColorEnabled,
  setIconMode,
  getIconMode,
  visibleLength,
  stripAnsi,
  setTheme,
} from '../../src/ansi.js';
import { createBackupModalState, renderBackupModal, scrollBackupModal } from '../../src/tui/backup.js';
import { buildCommandPaletteItems, filterPaletteItems } from '../../src/tui/palette.js';
import { createInitialTuiState, dismissActiveModal, renderFrame, runTui } from '../../src/tui.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { runCliInProcess, withNoAutoBackup } from '../helpers/in-process-cli.js';
import { waitForCondition } from '../helpers/wait-for.js';
import { saveConfig } from '../../src/api.js';
import { backupConfigBeforeSave } from '../../src/config-backup.js';
import { replaceConfigSafe, saveConfigSafe } from '../../src/config.js';
import { applyDoctorFix } from '../../src/doctor-fixers.js';
import { matchesPinnedAncestor, realpathPhysical, stageInPhysicalDir, verifyStagedFile } from '../../src/physical-dir.js';
import { inspectRestorePath } from '../../src/backup-restore-path.js';
import { applyRestore } from '../../src/backup-restore-io.js';
import { runRestoreWorker } from '../../src/backup-restore-worker.js';
import {
  buildBackupLog,
  buildBackupLogAsync,
  classifyBackupEntryCategory,
  computeEntryLiveDrift,
  diffSnapshotManifests,
  diffSnapshots,
  diffSnapshotsAsync,
  inferEntryHarness,
  isShellProfilePath,
  pathHistory,
  pathHistoryAsync,
  readSnapshotFile,
  readSnapshotFileAsync,
  redactBackupDiffText,
  resolvePathSelector,
  resolveSnapshotRef,
} from '../../src/backup-catalog.js';
import { commitExactRestoreRemovals, computeCompleteCapturedDirs, planExactRestoreRemovals } from '../../src/backup-exact-restore.js';
import { createDefaultToolHandlers, createMcpServer } from '../../src/mcp-server.js';
import { createBackupActions } from '../../src/tui/actions/backup.js';
import { createTuiActions } from '../../src/tui/actions.js';
import { ActionBindings } from '../../src/tui/action-bindings.js';
import { handleBackupModalKeypress, handleBackupModalPaste } from '../../src/tui/keypress/backup-modal.js';
import { verifyBackupStore } from '../../src/backup-verify.js';
import { deleteSnapshotUnlockedAsync, verifyPreRestoreAgainstPreview } from '../../src/backup-ops.js';
import {
  buildAddedDiffEntriesFromTargets,
  buildAddedDiffEntriesFromTargetsAsync,
  buildDiffDiscoveryOpts,
  buildLiveDiscoveryErrorEntries,
} from '../../src/backup-diff-added.js';
import { validCreationPath } from '../../src/backup-created-file.js';
import { ensureCleanExportDestinationAsync } from '../../src/backup-export-helpers.js';
import { scanSkillSyncManifestSizes, scanSkillSyncManifestSizesAsync } from '../../src/backup-sidecars.js';
import { runBackupRollback } from '../../src/cli/backup-undo.js';
import {
  findPendingDotfilesOwnershipSync,
  syncDotfilesStateAfterUndo,
  verifyPendingOwnershipUnderLock,
} from '../../src/backup-undo-dotfiles.js';
import { formatLocalBackupTime, formatLocalTimezoneLabel, parseBeforeLocalTime } from '../../src/backup-time.js';
import {
  filterUndoEntriesDetailed,
  isPreOpTrigger,
  matchesHarnessEntryPath,
  matchesUndoPathFilter,
  normalizeUndoHarnessId,
  parseSnapshotRef,
  resolveSnapshotRefFromList,
} from '../../src/backup-refs.js';
import { linkDotfiles, loadDotfilesState } from '../../src/dotfiles.js';
import { createMouseHandler } from '../../src/tui/mouse.js';
import { ConfigController } from '../../src/tui/config-controller.js';
import { RunModalController } from '../../src/tui/run-modal-controller.js';
import { JSON_SCHEMA_VERSION, validateCliJsonPayload } from '../../src/json-contracts.js';
import { parseCliArgs } from '../../src/cli/shared.js';
import { readActivityLog, sanitizeActivityEntry } from '../../src/activity-log.js';
import { ERROR_JOURNAL_FILENAME } from '../../src/error-journal.js';
import { createMutationGate, guardMutationServices, runWithInputSource } from '../../src/remote/capability.js';
import { isWriteLockPath, writeTargetLockPath } from '../../src/atomic-stage.js';
import { acquireWriterLock, OWNER_SCOPE, tryStrictWriterLockAsync } from '../../src/file-lock.js';
import { publishNoReplace } from '../../src/publish-no-replace.js';
import { resolveAuthoritativeWindowsSystemRoot } from '../../src/win-system-root.js';

describe('backup-199', () => {
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const IS_WIN = process.platform === 'win32';

function createSandbox(prefix = 'hm-backup-199-') {
  const sb = createSharedSandbox({
    prefix,
    extraEnv: { TERM: 'xterm-256color', CI: '1' },
    deleteEnv: ['HM_BACKUP_DIR'],
  });
  const configDir = IS_WIN ? path.join(sb.localAppData, 'harness-mgr') : sb.configDir;
  const backupDir = path.join(configDir, 'backups');
  fs.mkdirSync(configDir, { recursive: true });
  // Preserve lazy 0o700 creation by backup.js and exact XDG / Windows canonical paths (#199).
  fs.rmSync(sb.backupDir, { recursive: true, force: true });
  fs.rmSync(backupDir, { recursive: true, force: true });
  sb.env.XDG_CONFIG_HOME = path.join(sb.root, 'config');
  sb.env.HM_CONFIG_DIR = configDir;
  return {
    ...sb,
    configDir,
    backupDir,
    appDataDir: sb.appData,
    localAppDataDir: sb.localAppData,
    exportDir: path.join(sb.root, 'export-out'),
    opts: {
      homeDir: sb.homeDir,
      configDir,
      appData: sb.appData,
      localAppData: sb.localAppData,
    },
  };
}

function runHmSubprocess(args, sb, extraEnv = {}) {
  // Match the Windows CLI matrix budget for slow disk operations on loaded runners.
  const result = runSharedHm(args, sb, extraEnv, { timeout: IS_WIN ? 45_000 : 20_000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null, `hm ${args[0]} ${args[1] ?? ''} stopped by ${result.signal}`);
  return result;
}

async function runHmCli(args, sb, extraEnv = {}) {
  return runCliInProcess(args, {
    cwd: sb.root,
    env: withNoAutoBackup({ ...sb.env, ...extraEnv }),
  });
}

function writeFileEnsure(filePath, content, opts = undefined) {
  if (opts !== undefined) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, opts);
    return filePath;
  }
  return writeSharedFileEnsure(filePath, content);
}

function createStubTuiServices(sb, extra = {}) {
  return {
    configFileExists: () => false,
    loadConfig: () => ({}),
    saveConfig: () => ({ ok: true, config: {} }),
    saveConfigSafe: () => ({ ok: true, config: {} }),
    replaceConfigSafe: () => ({ ok: true, config: {} }),
    loadWslCache: () => ({}),
    attachDiskFootprints: () => {},
    scanHostHarnessesFast: () => ({ harnesses: [], artifacts: [] }),
    scanHostHarnesses: () => ({ harnesses: [], artifacts: [] }),
    listWslDistros: async () => ({ available: false, distros: [] }),
    scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
    scanRunningProcesses: async () => ({ activeProcesses: [], totalAiRamBytes: 0, wslVm: { running: false } }),
    scanInstalledUtilitiesAsync: async () => [],
    scanEcosystem: async () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] }),
    checkLatestVersions: async () => {},
    checkUtilityLatestVersions: async () => {},
    checkSelfUpdate: async () => null,
    listBackupSnapshots: () => listBackupSnapshots(sb.opts),
    getBackupSnapshot: (id) => getBackupSnapshot(id, sb.opts),
    createBackupSnapshot: (o) => createBackupSnapshot({ ...sb.opts, ...o }),
    createPreMutationBackup: (act, targets, o) => createPreMutationBackup(act, targets, { ...sb.opts, ...o }),
    diffBackupSnapshot: (id, targetPath) => diffBackupSnapshot(id, targetPath, sb.opts),
    restoreBackupSnapshot: (id, o) => restoreBackupSnapshot(id, { ...sb.opts, ...o }),
    ...extra,
  };
}
function createFakeTtyStreams(cols = 110, rows = 30) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  let output = '';
  stdout.on('data', (chunk) => {
    output += chunk.toString('utf8');
  });
  return {
    stdin,
    stdout,
    getOutput: () => output,
  };
}

test('#199 core: CAS snapshot creation, schema v1, deduplication, and POSIX permissions', () => {
  const sb = createSandbox();
  try {
    assert.equal(BACKUP_SCHEMA_VERSION, 2);
    assert.equal(MAX_FILE_BYTES, 2 * 1024 * 1024);
    assert.equal(MAX_SKILL_DIR_BYTES, 25 * 1024 * 1024);
    assert.equal(MAX_STORE_BYTES, 50 * 1024 * 1024);
    assert.equal(MAX_SNAPSHOTS, 30);

    const cfgFile = writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"theme":"nord"}\n', 'utf8');
    const claudeCfg = writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{"model":"sonnet"}\n', 'utf8');

    const res1 = createBackupSnapshot({
      ...sb.opts,
      trigger: 'manual',
      note: 'first checkpoint',
      targets: [cfgFile, claudeCfg],
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.snapshot.schema, 2);
    assert.ok(isValidSnapshotId(res1.snapshot.id), `Invalid snapshot id: ${res1.snapshot.id}`);
    assert.equal(res1.snapshot.trigger, 'manual');
    assert.equal(res1.snapshot.note, 'first checkpoint');
    assert.equal(res1.snapshot.entries.length, 2);

    const storeDir = getBackupStoreDir(sb.opts);
    const blobsDir = path.join(storeDir, 'blobs');
    const blobs1 = fs.readdirSync(blobsDir).filter((f) => f.endsWith('.gz'));
    assert.equal(blobs1.length, 2);

    if (!IS_WIN) {
      assert.equal(fs.statSync(storeDir).mode & 0o777, 0o700);
      const snapPath = path.join(storeDir, 'snapshots', `${res1.snapshot.id}.json`);
      assert.equal(fs.statSync(snapPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(blobsDir, blobs1[0])).mode & 0o777, 0o600);
    }

    // Second snapshot with identical content deduplicates blobs
    const res2 = createBackupSnapshot({
      ...sb.opts,
      trigger: 'manual',
      note: 'second checkpoint',
      targets: [cfgFile, claudeCfg],
    });
    assert.equal(res2.ok, true);
    assert.notEqual(res2.snapshot.id, res1.snapshot.id);
    assert.equal(res2.deduplicatedCount, 2);
    assert.equal(res2.newBlobCount, 0);
    const blobs2 = fs.readdirSync(blobsDir).filter((f) => f.endsWith('.gz'));
    assert.equal(blobs2.length, 2, 'Identical blobs must be deduplicated across snapshots');
  } finally {
    sb.cleanup();
  }
});

test('#199 core: strictly excludes protected auth files, binaries, .git, node_modules, caches, and outside-root paths', () => {
  const sb = createSandbox();
  try {
    const okConfig = writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{"ok":true}\n', 'utf8');
    const authCreds = writeFileEnsure(path.join(sb.homeDir, '.claude', '.credentials.json'), '{"token":"secret"}\n', 'utf8');
    const authJson = writeFileEnsure(path.join(sb.homeDir, '.codex', 'auth.json'), '{"api_key":"secret"}\n', 'utf8');
    const envFile = writeFileEnsure(path.join(sb.homeDir, '.hermes', '.env'), 'OPENAI_API_KEY=sk-123\n', 'utf8');
    const netrc = writeFileEnsure(path.join(sb.homeDir, '.netrc'), 'machine example.com password secret\n', 'utf8');
    const ghHosts = writeFileEnsure(path.join(sb.homeDir, '.config', 'gh', 'hosts.yml'), 'github.com:\n  oauth_token: gho_abc\n', 'utf8');
    const sshKey = writeFileEnsure(path.join(sb.homeDir, '.ssh', 'id_ed25519'), 'PRIVATE KEY\n', 'utf8');
    const gpgKey = writeFileEnsure(path.join(sb.homeDir, '.gnupg', 'secring.gpg'), 'GPG KEY\n', 'utf8');

    const nulBin = writeFileEnsure(path.join(sb.homeDir, '.claude', 'blob.dat'), Buffer.from([0x61, 0x62, 0x00, 0x63]));
    const elfBin = writeFileEnsure(path.join(sb.homeDir, '.claude', 'tool'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]));
    const machoBin = writeFileEnsure(path.join(sb.homeDir, '.claude', 'macho'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00]));
    const exeBin = writeFileEnsure(path.join(sb.homeDir, '.claude', 'helper.exe'), Buffer.from('MZfakepe'));

    const gitFile = writeFileEnsure(path.join(sb.homeDir, '.agents', 'skills', 'demo', '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    const nmFile = writeFileEnsure(path.join(sb.homeDir, '.agents', 'skills', 'demo', 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');
    const cacheFile = writeFileEnsure(path.join(sb.configDir, 'version-cache.json'), '{"v":1}\n', 'utf8');
    const wslCache = writeFileEnsure(path.join(sb.configDir, 'wsl-cache.json'), '{"v":1}\n', 'utf8');
    const outsideFile = writeFileEnsure(path.join(sb.outsideDir, 'secret.txt'), 'outside home\n', 'utf8');

    const res = createBackupSnapshot({
      ...sb.opts,
      trigger: 'manual',
      targets: [
        okConfig,
        authCreds,
        authJson,
        envFile,
        netrc,
        ghHosts,
        sshKey,
        gpgKey,
        nulBin,
        elfBin,
        machoBin,
        exeBin,
        gitFile,
        nmFile,
        cacheFile,
        wslCache,
        outsideFile,
      ],
    });

    assert.equal(res.ok, true);
    assert.deepEqual(
      res.snapshot.entries.map((e) => e.path),
      [okConfig]
    );

    const skippedByPath = new Map(res.snapshot.skipped.map((s) => [s.path, s.reason]));
    for (const p of [authCreds, authJson, envFile, netrc, ghHosts, sshKey, gpgKey]) {
      assert.equal(skippedByPath.get(p), 'protected-auth', `Expected protected-auth skip for ${p}`);
    }
    for (const p of [nulBin, elfBin, machoBin, exeBin]) {
      assert.equal(skippedByPath.get(p), 'binary', `Expected binary skip for ${p}`);
    }
    assert.equal(skippedByPath.get(outsideFile), 'outside-root');
    assert.ok(skippedByPath.get(cacheFile), 'Expected version-cache.json to be skipped');
    assert.ok(skippedByPath.get(wslCache), 'Expected wsl-cache.json to be skipped');
    assert.ok(skippedByPath.get(gitFile), 'Expected .git file to be skipped');
    assert.ok(skippedByPath.get(nmFile), 'Expected node_modules file to be skipped');
  } finally {
    sb.cleanup();
  }
});

test('#199 core: enforces 2 MiB per-file cap and per-skill-dir cap', () => {
  const sb = createSandbox();
  try {
    const smallFile = writeFileEnsure(path.join(sb.homeDir, '.agents', 'skills', 'big-skill', 'SKILL.md'), '# Big skill\n', 'utf8');
    const oversizedFile = writeFileEnsure(
      path.join(sb.homeDir, '.agents', 'skills', 'big-skill', 'huge.txt'),
      Buffer.alloc(MAX_FILE_BYTES + 1024, 0x41)
    );

    const res = createBackupSnapshot({
      ...sb.opts,
      trigger: 'manual',
      targets: [path.join(sb.homeDir, '.agents', 'skills', 'big-skill')],
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.snapshot.entries.map((e) => e.path), [smallFile]);
    const skip = res.snapshot.skipped.find((s) => s.path === oversizedFile);
    assert.equal(skip?.reason, 'exceeds-size-cap');

    // Skill directory cap (using low custom cap option to keep test fast)
    const dirB = path.join(sb.homeDir, '.agents', 'skills', 'capped-skill');
    writeFileEnsure(path.join(dirB, 'a.txt'), 'a'.repeat(600), 'utf8');
    writeFileEnsure(path.join(dirB, 'b.txt'), 'b'.repeat(600), 'utf8');
    const resDirCap = createBackupSnapshot({
      ...sb.opts,
      trigger: 'manual',
      maxSkillDirBytes: 1000,
      targets: [dirB],
    });
    assert.equal(resDirCap.ok, true);
    assert.equal(resDirCap.snapshot.entries.length, 1);
    assert.ok(resDirCap.snapshot.skipped.some((s) => s.reason === 'exceeds-dir-cap'));
  } finally {
    sb.cleanup();
  }
});

test('#199 core: retention prunes oldest auto/pre-restore before manual and GCs unreferenced blobs', () => {
  const sb = createSandbox();
  try {
    const target = path.join(sb.configDir, 'config.json');
    const manualIds = [];
    const autoIds = [];

    // Create 2 manual snapshots first (older)
    for (let i = 0; i < 2; i++) {
      writeFileEnsure(target, JSON.stringify({ kind: 'manual', idx: i }), 'utf8');
      const r = createBackupSnapshot({
        ...sb.opts,
        trigger: 'manual',
        note: `manual-${i}`,
        targets: [target],
        skipPrune: true,
        nowMs: 1_700_000_000_000 + i * 1000,
      });
      manualIds.push(r.snapshot.id);
    }

    // Create 3 auto/pre-restore snapshots (newer timestamps, but lower retention priority)
    for (let i = 0; i < 3; i++) {
      writeFileEnsure(target, JSON.stringify({ kind: 'auto', idx: i }), 'utf8');
      const r = createBackupSnapshot({
        ...sb.opts,
        trigger: i === 2 ? 'pre-restore' : 'auto:config-reset',
        note: `auto-${i}`,
        targets: [target],
        skipPrune: true,
        nowMs: 1_700_000_010_000 + i * 1000,
      });
      autoIds.push(r.snapshot.id);
    }

    const blobsDir = path.join(getBackupStoreDir(sb.opts), 'blobs');
    assert.equal(fs.readdirSync(blobsDir).filter((f) => f.endsWith('.gz')).length, 5);

    const pruneRes = pruneBackupStore({ ...sb.opts, maxSnapshots: 3 });
    assert.equal(pruneRes.ok, true);
    assert.equal(pruneRes.prunedSnapshots.length, 2);
    // Oldest auto snapshots must be pruned before older manual checkpoints
    assert.deepEqual(pruneRes.prunedSnapshots, [autoIds[0], autoIds[1]]);
    assert.equal(pruneRes.removedBlobs, 2);

    const remaining = listBackupSnapshots(sb.opts).snapshots.map((s) => s.id);
    assert.ok(remaining.includes(manualIds[0]), 'Manual snapshot 0 must be preserved');
    assert.ok(remaining.includes(manualIds[1]), 'Manual snapshot 1 must be preserved');
    assert.ok(remaining.includes(autoIds[2]), 'Newest pre-restore snapshot must survive within cap');
    assert.equal(fs.readdirSync(blobsDir).filter((f) => f.endsWith('.gz')).length, 3);
  } finally {
    sb.cleanup();
  }
});

test('#199 core: restore verifies SHA-256 fail-closed, creates pre-restore snapshot, and blocks path traversal/symlinks', () => {
  const sb = createSandbox();
  try {
    const cfgPath = writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"theme":"dracula"}\n', 'utf8');
    const hookScript = writeFileEnsure(path.join(sb.homeDir, '.claude', 'hooks', 'pre.sh'), '#!/bin/sh\necho ok\n', 'utf8');
    if (!IS_WIN) fs.chmodSync(hookScript, 0o755);

    const snap = createBackupSnapshot({
      ...sb.opts,
      trigger: 'manual',
      note: 'before edit',
      targets: [cfgPath, hookScript],
    });
    assert.equal(snap.ok, true);
    const snapId = snap.snapshot.id;

    // Path traversal ID rejection
    assert.equal(isValidSnapshotId('../escape'), false);
    assert.equal(getBackupSnapshot('../escape', sb.opts).ok, false);
    assert.equal(restoreBackupSnapshot('../escape', sb.opts).ok, false);

    // Modify live file
    fs.writeFileSync(cfgPath, '{"theme":"nord"}\n', 'utf8');

    // Dry-run does NOT overwrite live disk or create pre-restore snapshot
    const dryRes = restoreBackupSnapshot(snapId, { ...sb.opts, dryRun: true });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.preRestoreSnapshotId, null);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), '{"theme":"nord"}\n');

    // Real restore overwrites live disk AND takes a pre-restore snapshot first
    const restoreRes = restoreBackupSnapshot(snapId, { ...sb.opts });
    assert.equal(restoreRes.ok, true);
    assert.ok(isValidSnapshotId(restoreRes.preRestoreSnapshotId), 'Expected automatic pre-restore snapshot ID');
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), '{"theme":"dracula"}\n');
    if (!IS_WIN) {
      assert.equal(fs.statSync(hookScript).mode & 0o777, 0o755, 'POSIX executable bits must be preserved');
    }

    // Reversibility: restoring the pre-restore snapshot brings back {"theme":"nord"}
    const undoRes = restoreBackupSnapshot(restoreRes.preRestoreSnapshotId, { ...sb.opts });
    assert.equal(undoRes.ok, true);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), '{"theme":"nord"}\n');

    // SHA-256 tamper detection: corrupt blob on disk -> restore MUST fail closed and leave live disk untouched
    const entry = snap.snapshot.entries.find((e) => e.path === cfgPath);
    const blobPath = path.join(getBackupStoreDir(sb.opts), 'blobs', `${entry.sha256}.gz`);
    fs.writeFileSync(blobPath, zlib.gzipSync(Buffer.from('{"theme":"TAMPERED"}\n')));

    const corruptRes = restoreBackupSnapshot(snapId, { ...sb.opts });
    assert.equal(corruptRes.ok, false);
    assert.equal(corruptRes.code, 'ECORRUPT');
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), '{"theme":"nord"}\n', 'Tampered restore must not overwrite live file');
  } finally {
    sb.cleanup();
  }
});

test('#199 core: diffBackupSnapshot strictly redacts inline secrets and tokens', () => {
  const sb = createSandbox();
  try {
    const secretA = ['sk', 'proj', 'AAAABBBBCCCCDDDDEEEEFFFF1111222233334444'].join('-');
    const secretB = ['ghp', '1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ'].join('_');
    const mcpCfg = writeFileEnsure(
      path.join(sb.homeDir, '.claude.json'),
      JSON.stringify({ mcpServers: { demo: { env: { API_KEY: secretA } } }, note: 'old' }, null, 2) + '\n',
      'utf8'
    );

    const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [mcpCfg] });
    assert.equal(snap.ok, true);

    fs.writeFileSync(
      mcpCfg,
      JSON.stringify({ mcpServers: { demo: { env: { API_KEY: secretB } } }, note: 'new' }, null, 2) + '\n',
      'utf8'
    );

    const diffRes = diffBackupSnapshot(snap.snapshot.id, null, sb.opts);
    assert.equal(diffRes.ok, true);
    assert.equal(diffRes.files.length, 1);
    const rendered = diffRes.files[0].unifiedLines.map((l) => stripAnsi(l)).join('\n');
    assert.equal(rendered.includes(secretA), false, 'Backup secret must be redacted in diff');
    assert.equal(rendered.includes(secretB), false, 'Live secret must be redacted in diff');
    assert.match(rendered, /old/);
    assert.match(rendered, /new/);
  } finally {
    sb.cleanup();
  }
});

test('#199 core: exportBackupSnapshot writes plain files safely and blocks traversal', () => {
  const sb = createSandbox();
  try {
    const cfg = writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"theme":"tokyo-night"}\n', 'utf8');
    const rule = writeFileEnsure(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Global rules\n', 'utf8');
    const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [cfg, rule] });
    assert.equal(snap.ok, true);

    const expRes = exportBackupSnapshot(snap.snapshot.id, sb.exportDir, sb.opts);
    assert.equal(expRes.ok, true);
    assert.equal(expRes.exported.length, 2);
    assert.equal(fs.existsSync(path.join(sb.exportDir, 'manifest.json')), true);
    for (const item of expRes.exported) {
      assert.equal(fs.existsSync(item.exportedPath), true);
      const rel = path.relative(sb.exportDir, item.exportedPath);
      assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel), 'Exported file must stay inside destDir');
    }

    // Refuse exporting into invalid snapshot ID
    const badId = exportBackupSnapshot('../bad', sb.exportDir, sb.opts);
    assert.equal(badId.ok, false);
  } finally {
    sb.cleanup();
  }
});

test('#199 core: discoverBackupTargets finds hm config, themes, harness configs, rules, hooks, and skills in sandbox only', () => {
  const sb = createSandbox();
  try {
    const hmCfg = writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"theme":"nord"}\n', 'utf8');
    const customTheme = writeFileEnsure(path.join(sb.configDir, 'themes', 'sunset.json'), '{"id":"sunset"}\n', 'utf8');
    const claudeSettings = writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{}\n', 'utf8');
    const codexToml = writeFileEnsure(path.join(sb.homeDir, '.codex', 'config.toml'), 'model = "o3"\n', 'utf8');
    const globalRule = writeFileEnsure(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Rules\n', 'utf8');
    const skillMd = writeFileEnsure(path.join(sb.homeDir, '.agents', 'skills', 'demo-skill', 'SKILL.md'), '---\nname: demo\n---\n', 'utf8');
    const hookFile = writeFileEnsure(path.join(sb.homeDir, '.claude', 'hooks', 'lint.sh'), '#!/bin/sh\n', 'utf8');
    const authFile = writeFileEnsure(path.join(sb.homeDir, '.claude', '.credentials.json'), '{"secret":1}\n', 'utf8');

    const targets = discoverBackupTargets(sb.opts);
    const paths = new Set(targets.map((t) => path.resolve(t.path)));
    for (const expected of [hmCfg, customTheme, claudeSettings, codexToml, globalRule, skillMd, hookFile]) {
      assert.ok(paths.has(path.resolve(expected)), `Expected discovered target: ${expected}`);
    }
    assert.equal(paths.has(path.resolve(authFile)), false, 'Protected auth files must not be discovered as backup targets');
  } finally {
    sb.cleanup();
  }
});

test('#199 cli subprocess E2E smoke: create, list, show, and missing-id exit code across real process boundary', () => {
  const sb = createSandbox('hm-backup-199-e2e-');
  try {
    writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"theme":"nord"}\n', 'utf8');
    const created = runHmSubprocess(['backup', 'create', '--note', 'e2e-smoke', '--json'], sb);
    assert.equal(created.status, 0, created.stderr);
    const snapId = JSON.parse(created.stdout).snapshot.id;
    const listed = runHmSubprocess(['backup', 'list', '--json'], sb);
    assert.equal(listed.status, 0, listed.stderr);
    assert.ok(JSON.parse(listed.stdout).snapshots.some((s) => s.id === snapId));
    const missing = runHmSubprocess(['backup', 'show', '20260101T000000Z-deadbeef'], sb);
    assert.equal(missing.status, 1);
  } finally {
    sb.cleanup();
  }
});

test('#199 cli: hm backup subcommands, --json, --dry-run, --yes, exit code 2 guards, and config pre-mutation hooks', async () => {
  const sb = createSandbox();
  try {
    const hmCfg = writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"theme":"nord"}\n', 'utf8');
    writeFileEnsure(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Initial rules\n', 'utf8');

    // Missing / unknown subaction exits 2
    const noSub = await runHmCli(['backup'], sb);
    assert.equal(noSub.status, 2);
    assert.match(noSub.stderr, /Usage:/i);

    const badSub = await runHmCli(['backup', 'nonexistent'], sb);
    assert.equal(badSub.status, 2);

    const missingId = await runHmCli(['backup', 'show'], sb);
    assert.equal(missingId.status, 2);

    // Create manual checkpoint
    const createRes = await runHmCli(['backup', 'create', '--note', 'cli test checkpoint', '--json'], sb);
    assert.equal(createRes.status, 0, createRes.stderr);
    const created = JSON.parse(createRes.stdout);
    assert.equal(created.ok, true);
    assert.equal(created.snapshot.note, 'cli test checkpoint');
    const snapId = created.snapshot.id;

    // List snapshots
    const listRes = await runHmCli(['backup', 'list', '--json'], sb);
    assert.equal(listRes.status, 0, listRes.stderr);
    const listed = JSON.parse(listRes.stdout);
    assert.equal(listed.ok, true);
    assert.ok(listed.snapshots.some((s) => s.id === snapId));

    // Show snapshot
    const showRes = await runHmCli(['backup', 'show', snapId, '--json'], sb);
    assert.equal(showRes.status, 0, showRes.stderr);
    const shown = JSON.parse(showRes.stdout);
    assert.equal(shown.ok, true);
    assert.equal(shown.snapshot.id, snapId);

    // Edit file & diff (#645: diff exits 1 when differences exist)
    fs.writeFileSync(hmCfg, '{"theme":"dracula"}\n', 'utf8');
    const diffRes = await runHmCli(['backup', 'diff', snapId], sb);
    assert.equal(diffRes.status, 1, diffRes.stderr);
    assert.match(diffRes.stdout, /nord/);
    assert.match(diffRes.stdout, /dracula/);

    // Restore without --yes or --dry-run in non-TTY exits 2
    const restoreRefused = await runHmCli(['backup', 'restore', snapId], sb);
    assert.equal(restoreRefused.status, 2);
    assert.match(restoreRefused.stderr, /--yes/);

    // Restore --dry-run succeeds without overwriting
    const dryRes = await runHmCli(['backup', 'restore', snapId, '--dry-run', '--json'], sb);
    assert.equal(dryRes.status, 0, dryRes.stderr);
    assert.equal(JSON.parse(dryRes.stdout).dryRun, true);
    assert.equal(fs.readFileSync(hmCfg, 'utf8'), '{"theme":"dracula"}\n');

    // Restore --yes restores file and records pre-restore snapshot
    const restoreYes = await runHmCli(['backup', 'restore', snapId, '--yes', '--json'], sb);
    assert.equal(restoreYes.status, 0, restoreYes.stderr);
    const restoredJson = JSON.parse(restoreYes.stdout);
    assert.equal(restoredJson.ok, true);
    assert.ok(restoredJson.preRestoreSnapshotId);
    assert.equal(fs.readFileSync(hmCfg, 'utf8'), '{"theme":"nord"}\n');

    // Export
    const expRes = await runHmCli(['backup', 'export', snapId, sb.exportDir, '--json'], sb);
    assert.equal(expRes.status, 0, expRes.stderr);
    assert.equal(JSON.parse(expRes.stdout).ok, true);
    assert.equal(fs.existsSync(path.join(sb.exportDir, 'manifest.json')), true);

    // Prune
    const pruneRes = await runHmCli(['backup', 'prune', '--json'], sb);
    assert.equal(pruneRes.status, 0, pruneRes.stderr);
    assert.equal(JSON.parse(pruneRes.stdout).ok, true);

    // Delete without --yes in non-TTY exits 2; with --yes succeeds
    const delRefused = await runHmCli(['backup', 'delete', snapId], sb);
    assert.equal(delRefused.status, 2);
    const delYes = await runHmCli(['backup', 'delete', snapId, '--yes', '--json'], sb);
    assert.equal(delYes.status, 0, delYes.stderr);
    assert.equal(JSON.parse(delYes.stdout).ok, true);

    // Pre-mutation hooks on `hm config reset --yes` and `hm config purge --yes`
    const cfgReset = await runHmCli(['config', 'reset', '--yes', '--json'], sb);
    assert.equal(cfgReset.status, 0, cfgReset.stderr);
    const afterResetSnaps = listBackupSnapshots(sb.opts).snapshots;
    assert.ok(
      afterResetSnaps.some((s) => s.trigger === 'auto:config-reset'),
      'hm config reset must create auto:config-reset snapshot'
    );

    const cfgPurge = await runHmCli(['config', 'purge', '--yes', '--json'], sb);
    assert.equal(cfgPurge.status, 0, cfgPurge.stderr);
    const afterPurgeSnaps = listBackupSnapshots(sb.opts).snapshots;
    assert.ok(
      afterPurgeSnaps.some((s) => s.trigger === 'auto:config-purge'),
      'hm config purge must create auto:config-purge snapshot and preserve backups/'
    );
  } finally {
    sb.cleanup();
  }
});

test('#199 tui: pure renderBackupModal respects NO_COLOR, --ascii, narrow/wide widths, and Command Palette entries', () => {
  const prevColor = isColorEnabled();
  const prevIcon = getIconMode();
  try {
    // Palette includes Backups & Restore + Create Backup Checkpoint
    const paletteItems = buildCommandPaletteItems(createInitialTuiState(), {});
    assert.ok(filterPaletteItems(paletteItems, 'backup').some((i) => i.id === 'view:backups'));
    assert.ok(filterPaletteItems(paletteItems, 'checkpoint').some((i) => i.id === 'action:create-backup'));

    const sampleSnap = {
      id: '20261208T070000Z-a1b2c3d4',
      createdAt: '2026-12-08T07:00:00.000Z',
      trigger: 'manual',
      note: 'pre-upgrade',
      entryCount: 2,
      skippedCount: 1,
      totalSizeBytes: 2048,
      entries: [
        { path: '/home/user/.claude/settings.json', kind: 'file', sha256: 'a'.repeat(64), sizeBytes: 1024, mode: 0o600, mtimeMs: 1 },
        { path: '/home/user/.codex/config.toml', kind: 'file', sha256: 'b'.repeat(64), sizeBytes: 1024, mode: 0o600, mtimeMs: 1 },
      ],
      skipped: [{ path: '/home/user/.claude/.credentials.json', reason: 'protected-auth' }],
    };

    for (const { color, icon, w, h } of [
      { color: false, icon: 'ascii', w: 60, h: 18 },
      { color: true, icon: 'unicode', w: 120, h: 32 },
    ]) {
      setColorEnabled(color);
      setIconMode(icon);

      // 1. Snapshots view
      const bm = createBackupModalState({ snapshots: [sampleSnap], totalBlobBytes: 1024 });
      const snapBuilt = renderBackupModal(bm, w, h);
      assert.ok(snapBuilt.lines.length > 0 && snapBuilt.lines.length <= h);
      for (const line of snapBuilt.lines) {
        assert.ok(visibleLength(line) <= w, `Snapshot modal line exceeded width ${w}: ${visibleLength(line)}`);
        if (!color) {
          assert.equal(
            /\x1b\[(?:3[0-8]|4[0-8]|9[0-7]|10[0-7])/.test(line),
            false,
            'NO_COLOR must emit zero ANSI color escapes'
          );
        }
      }
      if (icon === 'ascii') {
        assert.equal(/[\u2500-\u257f]/.test(stripAnsi(snapBuilt.lines.join('\n'))), false, 'ASCII mode must not emit Unicode box chars');
      }

      // 2. Files view
      bm.view = 'files';
      bm.activeSnapshot = sampleSnap;
      const filesBuilt = renderBackupModal(bm, w, h);
      assert.ok(filesBuilt.lines.length > 0 && filesBuilt.lines.length <= h);
      for (const line of filesBuilt.lines) {
        assert.ok(visibleLength(line) <= w, `Files modal line exceeded width ${w}`);
      }

      // 3. Diff view
      bm.view = 'diff';
      bm.diffTitle = 'settings.json';
      bm.diffLines = ['--- backup', '+++ live', '@@ -1,1 +1,1 @@', '-"old": 1', '+"new": 2'];
      const diffBuilt = renderBackupModal(bm, w, h);
      assert.ok(diffBuilt.lines.length > 0 && diffBuilt.lines.length <= h);
      for (const line of diffBuilt.lines) {
        assert.ok(visibleLength(line) <= w, `Diff modal line exceeded width ${w}`);
      }
    }

    // dismissActiveModal dismisses backupModal cleanly
    const st = createInitialTuiState({ backupModal: createBackupModalState({ snapshots: [], totalBlobBytes: 0 }) });
    assert.equal(dismissActiveModal(st), 'backup');
    assert.equal(st.backupModal, null);

    // renderFrame renders backupModal cleanly
    const stRender = createInitialTuiState({ backupModal: createBackupModalState({ snapshots: [sampleSnap], totalBlobBytes: 512 }) });
    const frame = renderFrame(stRender, 100, 28);
    assert.match(stripAnsi(frame), /Backups & Restore/);
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcon);
  }
});

test('#199 tui: interactive Backup modal navigation, checkpoint creation, diff, restore confirm, and pre-mutation backup toast', async () => {
  const sb = createSandbox();
  const { stdin, stdout } = createFakeTtyStreams(110, 30);
  let app = null;
  try {
    const cfgPath = writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"theme":"nord"}\n', 'utf8');
    const rulePath = writeFileEnsure(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Rule v1\n', 'utf8');
    // Seed a snapshot
    const initialSnap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'seed', targets: [cfgPath, rulePath] });
    assert.equal(initialSnap.ok, true);
    fs.writeFileSync(rulePath, '# Rule v2\n', 'utf8');

    app = await runTui({
      stdin,
      stdout,
      env: sb.env,
      escapeCodeTimeout: 5,
      exitFn: () => {},
      skipInitialRefresh: true,
      initialState: {
        harnesses: [],
        utilities: [],
        artifacts: [],
        ecosystem: { configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] },
        welcomeModal: null,
      },
      services: createStubTuiServices(sb, {
        createBackupSnapshot: (o) => createBackupSnapshot({ ...sb.opts, ...o, targets: [cfgPath, rulePath] }),
      }),
    });

    const waitTick = () => new Promise((r) => setTimeout(r, 10));

    // Open Command Palette (`:`), type `backups`, press Enter
    stdin.write(':');
    await waitTick();
    assert.ok(app.state.paletteModal, 'Command palette should open');
    stdin.write('backups');
    await waitTick();
    stdin.write('\r');
    await waitTick();
    assert.ok(app.state.backupModal, 'Backups & Restore modal should open from Command Palette');
    assert.equal(app.state.backupModal.view, 'snapshots');

    // Press `n` to create a manual checkpoint inside modal
    const beforeCount = app.state.backupModal.snapshots.length;
    stdin.write('n');
    await waitTick();
    assert.equal(app.state.backupModal.snapshots.length, beforeCount + 1, 'Pressing n should create a new checkpoint');
    assert.ok(app.state.toast?.text, 'Toast notice should show after checkpoint creation');

    // Select the seeded snapshot (index 1 since newest is 0) and press Enter -> files view
    stdin.write('\x1b[B'); // Down arrow
    await waitTick();
    stdin.write('\r');
    await waitTick();
    assert.equal(app.state.backupModal.view, 'files');
    assert.ok(app.state.backupModal.activeSnapshot?.entries.length >= 2);

    // Move to CLAUDE.md and press `v` -> redacted diff view
    const ruleIdx = app.state.backupModal.activeSnapshot.entries.findIndex((e) => e.path === rulePath);
    if (ruleIdx > 0) {
      for (let i = 0; i < ruleIdx; i++) {
        stdin.write('\x1b[B');
        await waitTick();
      }
    }
    stdin.write('v');
    await waitTick();
    assert.equal(app.state.backupModal.view, 'diff');
    assert.match(stripAnsi(app.state.backupModal.diffLines.join('\n')), /Rule v1/);

    // Press `r` to trigger restore confirm modal, then `y` to confirm
    stdin.write('r');
    await waitTick();
    assert.ok(app.state.confirm, 'Restore must open confirm modal');
    stdin.write('y');
    await waitTick();
    assert.equal(fs.readFileSync(rulePath, 'utf8'), '# Rule v1\n', 'Selected file should be restored');

    // Backspace back to files -> Backspace back to snapshots -> Esc closes modal
    stdin.write('\x7f');
    await waitTick();
    assert.equal(app.state.backupModal.view, 'files');
    stdin.write('\x7f');
    await waitTick();
    assert.equal(app.state.backupModal.view, 'snapshots');
    stdin.write('\x1b');
    await waitForCondition(() => app.state.backupModal === null, { intervalMs: 10, timeoutMs: 1000, throwOnTimeout: false });
    assert.equal(app.state.backupModal, null);

    app.exit(0);
    await app.waitForExit();
  } finally {
    app?.exit?.(0);
    sb.cleanup();
  }
});
test('#199 cli: human-readable output across all hm backup subcommands and error codes', async () => {
  const sb = createSandbox();
  try {
    const cfg = writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"theme":"nord"}\n', 'utf8');

    // Empty list
    const emptyList = await runHmCli(['backup', 'list'], sb);
    assert.equal(emptyList.status, 0);
    assert.match(emptyList.stdout, /No backup snapshots/i);

    // Human create
    const createHuman = await runHmCli(['backup', 'create', '--note=human note'], sb);
    assert.equal(createHuman.status, 0, createHuman.stderr);
    assert.match(createHuman.stdout, /Created backup snapshot/i);
    assert.match(createHuman.stdout, /human note/);

    const listHuman = await runHmCli(['backup', 'list'], sb);
    assert.equal(listHuman.status, 0);
    assert.match(listHuman.stdout, /Backup Snapshots/i);

    const snapId = listBackupSnapshots(sb.opts).snapshots[0].id;

    const showHuman = await runHmCli(['backup', 'show', snapId], sb);
    assert.equal(showHuman.status, 0);
    assert.match(showHuman.stdout, /Files \(/);

    // Identical diff
    const diffSame = await runHmCli(['backup', 'diff', snapId], sb);
    assert.equal(diffSame.status, 0);
    assert.match(diffSame.stdout, /No differences/i);

    // Dry-run & real restore human output
    fs.writeFileSync(cfg, '{"theme":"dracula"}\n', 'utf8');
    const dryHuman = await runHmCli(['backup', 'restore', snapId, '--dry-run'], sb);
    assert.equal(dryHuman.status, 0);
    assert.match(dryHuman.stdout, /Dry run/i);

    const restoreHuman = await runHmCli(['backup', 'restore', snapId, '--yes'], sb);
    assert.equal(restoreHuman.status, 0);
    assert.match(restoreHuman.stdout, /Restored/i);
    assert.match(restoreHuman.stdout, /Pre-restore backup:/i);

    // Export human + error on missing dest
    const expBad = await runHmCli(['backup', 'export', snapId], sb);
    assert.equal(expBad.status, 2);

    const expHuman = await runHmCli(['backup', 'export', snapId, sb.exportDir], sb);
    assert.equal(expHuman.status, 0, expHuman.stderr);
    assert.match(expHuman.stdout, /Exported/i);

    // Prune human
    const pruneHuman = await runHmCli(['backup', 'prune'], sb);
    assert.equal(pruneHuman.status, 0);
    assert.match(pruneHuman.stdout, /Pruned/i);

    // Delete human + invalid ID exit 2 + missing ID exit 1
    const delHuman = await runHmCli(['backup', 'delete', snapId, '--yes'], sb);
    assert.equal(delHuman.status, 0);
    assert.match(delHuman.stdout, /Deleted snapshot/i);

    const invalidId = await runHmCli(['backup', 'show', '../bad-id'], sb);
    assert.equal(invalidId.status, 2);

    const missingSnap = await runHmCli(['backup', 'show', '20260101T000000Z-deadbeef'], sb);
    assert.equal(missingSnap.status, 1);

    // Help output includes backup
    const helpRes = await runHmCli(['backup', '--help'], sb);
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /hm backup/);
  } finally {
    sb.cleanup();
  }
});

test('#199 core: symlink guards, store byte-cap pruning, and export tamper detection', () => {
  const sb = createSandbox();
  try {
    const targetA = writeFileEnsure(path.join(sb.configDir, 'config.json'), 'a'.repeat(1200) + '\n', 'utf8');
    const outsideTarget = writeFileEnsure(path.join(sb.outsideDir, 'ext.txt'), 'secret-outside\n', 'utf8');
    const authTarget = writeFileEnsure(path.join(sb.homeDir, '.claude', '.credentials.json'), '{"t":"x"}\n', 'utf8');

    // Snapshot the regular file before replacing it with a link.
    const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [targetA] });
    assert.equal(snap.ok, true);

    const internalLink = path.join(sb.homeDir, '.claude', 'link-internal.md');
    const escapeLink = path.join(sb.homeDir, '.claude', 'link-escape.md');
    const authLink = path.join(sb.homeDir, '.claude', 'link-auth.json');
    fs.mkdirSync(path.dirname(internalLink), { recursive: true });
    let symlinksSupported = false;
    try {
      fs.symlinkSync(targetA, internalLink, 'file');
      fs.symlinkSync(outsideTarget, escapeLink, 'file');
      fs.symlinkSync(authTarget, authLink, 'file');
      symlinksSupported = true;
    } catch (err) {
      if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
    }

    if (symlinksSupported) {
      const symSnap = createBackupSnapshot({
        ...sb.opts,
        trigger: 'manual',
        targets: [internalLink, escapeLink, authLink],
      });
      assert.equal(symSnap.ok, true);
      assert.ok(symSnap.snapshot.entries.some((e) => e.path === internalLink && e.kind === 'symlink'));
      assert.ok(symSnap.snapshot.skipped.some((s) => s.path === escapeLink && s.reason === 'outside-root'));
      assert.ok(symSnap.snapshot.skipped.some((s) => s.path === authLink && s.reason === 'protected-auth'));

      // Restore replaces the link without changing its outside-root target.
      fs.unlinkSync(targetA);
      fs.symlinkSync(outsideTarget, targetA, 'file');
      const restored = restoreBackupSnapshot(snap.snapshot.id, sb.opts);
      assert.equal(restored.ok, true, restored.error);
      assert.equal(fs.readFileSync(targetA, 'utf8'), 'a'.repeat(1200) + '\n');
      assert.equal(fs.readFileSync(outsideTarget, 'utf8'), 'secret-outside\n');
      assert.ok(fs.lstatSync(targetA).isFile());
    }

    // Export refuses filesystem root and homeDir directly
    assert.equal(exportBackupSnapshot(snap.snapshot.id, sb.homeDir, sb.opts).ok, false);

    // Export fails closed if blob is tampered
    const entry = snap.snapshot.entries[0];
    const blobPath = path.join(getBackupStoreDir(sb.opts), 'blobs', `${entry.sha256}.gz`);
    fs.writeFileSync(blobPath, zlib.gzipSync(Buffer.from('CORRUPT')));
    const badExp = exportBackupSnapshot(snap.snapshot.id, sb.exportDir, sb.opts);
    assert.equal(badExp.ok, false);
    assert.equal(badExp.code, 'ECORRUPT');

    // createPreMutationBackup handles empty target list gracefully without throwing
    assert.equal(createPreMutationBackup('noop', [], sb.opts).ok, false);

    // deleteBackupSnapshot removes snapshot + unreferenced blobs and rejects invalid IDs
    assert.equal(deleteBackupSnapshot('../bad', sb.opts).ok, false);
    const delDirect = deleteBackupSnapshot(snap.snapshot.id, sb.opts);
    assert.equal(delDirect.ok, true);
    assert.equal(getBackupSnapshot(snap.snapshot.id, sb.opts).ok, false);

    // Store byte-cap pruning removes oldest snapshots when over maxStoreBytes
    const sb2 = createSandbox('hm-backup-bytes-');
    try {
      const f = path.join(sb2.configDir, 'big.txt');
      for (let i = 0; i < 4; i++) {
        const rand = crypto.randomBytes(6000).toString('hex');
        writeFileEnsure(f, rand, 'utf8');
        createBackupSnapshot({
          ...sb2.opts,
          trigger: 'auto:test',
          targets: [f],
          skipPrune: true,
          nowMs: 1_700_000_000_000 + i * 1000,
        });
      }
      const pRes = pruneBackupStore({ ...sb2.opts, maxSnapshots: 30, maxStoreBytes: 7000 });
      assert.equal(pRes.ok, true);
      assert.ok(pRes.prunedSnapshots.length >= 2, 'Should prune oldest snapshots to satisfy maxStoreBytes');
    } finally {
      sb2.cleanup();
    }
  } finally {
    sb.cleanup();
  }
});

test('#199 tui: backup modal empty state, mouse isolation, full snapshot restore (R), and pre-mutation skill/lock hooks', async () => {
  const sb = createSandbox();
  const { stdin, stdout } = createFakeTtyStreams(110, 30);
  let app = null;
  try {
    // Pure empty state & scroll helpers
    const emptyBm = createBackupModalState({ snapshots: [], totalBlobBytes: 0 });
    const emptyBuilt = renderBackupModal(emptyBm, 80, 22);
    assert.match(stripAnsi(emptyBuilt.lines.join('\n')), /No backup snapshots yet/);

    const cfgPath = writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"theme":"nord"}\n', 'utf8');
    const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'full-r', targets: [cfgPath] });
    assert.equal(snap.ok, true);
    fs.writeFileSync(cfgPath, '{"theme":"modified"}\n', 'utf8');

    const preCalls = [];
    app = await runTui({
      stdin,
      stdout,
      env: sb.env,
      escapeCodeTimeout: 5,
      exitFn: () => {},
      skipInitialRefresh: true,
      initialState: {
        harnesses: [],
        utilities: [],
        artifacts: [],
        ecosystem: { configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] },
        welcomeModal: null,
        backupModal: createBackupModalState(listBackupSnapshots(sb.opts)),
      },
      services: createStubTuiServices(sb, {
        createBackupSnapshot: (o) => createBackupSnapshot({ ...sb.opts, ...o, targets: [cfgPath] }),
        createPreMutationBackup: (act, targets, o) => {
          preCalls.push({ act, targets });
          return createPreMutationBackup(act, targets, { ...sb.opts, ...o });
        },
      }),
    });

    const waitTick = () => new Promise((r) => setTimeout(r, 10));

    // Enter files view -> press `R` (full snapshot restore) -> confirm with `y`
    stdin.write('\r');
    await waitTick();
    assert.equal(app.state.backupModal.view, 'files');
    stdin.write('R');
    await waitTick();
    assert.ok(app.state.confirm, 'Pressing R must open full-snapshot restore confirm modal');
    stdin.write('y');
    await waitTick();
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), '{"theme":"nord"}\n');

    // Mouse wheel events while backupModal is open do NOT change background tab selection
    const prevTab = app.state.tab;
    stdin.write('\x1b[<65;50;12M'); // wheel down
    stdin.write('\x1b[<64;50;12M'); // wheel up
    await waitTick();
    assert.equal(app.state.tab, prevTab);

    // Click outside modal (col 1, row 1) closes backupModal cleanly
    stdin.write('\x1b[<0;1;1M');
    await waitTick();
    assert.equal(app.state.backupModal, null);

    app.exit(0);
    await app.waitForExit();
  } finally {
    app?.exit?.(0);
    sb.cleanup();
  }
});

test('#199 review fixes (H1, H2, H3, H5, H8, H9, H15): pre-restore completeness, manifest-id binding, lockfile, GC halt, caps, blob repair', () => {
  const sb = createSandbox('hm-backup-rev1-');
  try {
    const f1 = writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"v":1}\n', 'utf8');
    const f2 = writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{"v":1}\n', 'utf8');

    const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'base', targets: [f1, f2] });
    assert.equal(snap.ok, true);
    const snapId = snap.snapshot.id;

    // H1: Live target becomes binary before restore -> pre-restore snapshot skips it -> restore MUST abort BEFORE writing f1 or f2!
    fs.writeFileSync(f1, '{"v":"live-edited"}\n', 'utf8');
    fs.writeFileSync(f2, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]));
    const abortRes = restoreBackupSnapshot(snapId, sb.opts);
    assert.equal(abortRes.ok, false);
    assert.equal(abortRes.code, 'EPREBACKUP');
    assert.ok(Array.isArray(abortRes.missingPaths) && abortRes.missingPaths.includes(f2));
    assert.equal(fs.readFileSync(f1, 'utf8'), '{"v":"live-edited"}\n', 'Aborted restore must not overwrite f1');

    // Restore f2 to text for subsequent tests
    fs.writeFileSync(f2, '{"v":"live-text"}\n', 'utf8');

    // H9: Corrupt existing blob -> next createBackupSnapshot with same content verifies & repairs it instead of blind dedup
    const f1Entry = snap.snapshot.entries.find((e) => e.path === f1);
    const f1Blob = path.join(getBackupStoreDir(sb.opts), 'blobs', `${f1Entry.sha256}.gz`);
    fs.writeFileSync(f1Blob, zlib.gzipSync(Buffer.from('CORRUPTED-BLOB')));
    fs.writeFileSync(f1, '{"v":1}\n', 'utf8');
    const repairSnap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [f1] });
    assert.equal(repairSnap.ok, true);
    assert.equal(repairSnap.deduplicatedCount, 0, 'Corrupted blob must NOT be blindly deduplicated');
    assert.equal(zlib.gunzipSync(fs.readFileSync(f1Blob)).toString('utf8'), '{"v":1}\n');

    // H8: Enforce MAX_MANIFEST_BYTES before publishing
    const tooBigManifest = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [f1], maxManifestBytes: 64 });
    assert.equal(tooBigManifest.ok, false);
    assert.equal(tooBigManifest.code, 'EMANIFESTSIZE');

    // H15: Oversized checkpoint exceeding maxStoreBytes fails BEFORE evicting existing history
    const countBeforeOversized = listBackupSnapshots(sb.opts).snapshots.length;
    const bigText = writeFileEnsure(path.join(sb.homeDir, '.claude', 'big.txt'), crypto.randomBytes(12_000).toString('hex'), 'utf8');
    const oversized = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [bigText], maxStoreBytes: 500 });
    assert.equal(oversized.ok, false);
    assert.equal(oversized.code, 'ESTORECAP');
    assert.equal(listBackupSnapshots(sb.opts).snapshots.length, countBeforeOversized, 'Existing snapshots must NOT be evicted');

    // H3: Interprocess store lock blocks concurrent access when fresh, recovers when stale
    const lockPath = path.join(getBackupStoreDir(sb.opts), '.store.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8');
    const lockedRes = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [f1], lockTimeoutMs: 0 });
    assert.equal(lockedRes.ok, false);
    assert.equal(lockedRes.code, 'ELOCKED');
    // Make lock stale with non-existent PID and old mtime -> auto-recovers
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, createdAt: 1 }), 'utf8');
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(lockPath, oldTime, oldTime);
    const recoveredRes = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [f1], staleLockMs: 1000 });
    assert.equal(recoveredRes.ok, true);
    assert.equal(fs.existsSync(lockPath), false, 'Lockfile must be cleaned up after completion');

    // H2 & H5: Manifest ID mismatch rejected AND incomplete manifest scan halts blob GC (zero blobs deleted)
    const bogusId = '20261208T010203Z-11223344';
    const bogusPath = path.join(getBackupStoreDir(sb.opts), 'snapshots', `${bogusId}.json`);
    fs.writeFileSync(
      bogusPath,
      JSON.stringify({ schema: 1, id: '20261208T010203Z-99999999', createdAt: new Date().toISOString(), trigger: 'manual', entries: [], skipped: [] }),
      'utf8'
    );
    const mismatchGet = getBackupSnapshot(bogusId, sb.opts);
    assert.equal(mismatchGet.ok, false);
    assert.equal(mismatchGet.code, 'ECORRUPT');

    const blobsDir = path.join(getBackupStoreDir(sb.opts), 'blobs');
    const orphanBlob = path.join(blobsDir, `${'f'.repeat(64)}.gz`);
    fs.writeFileSync(orphanBlob, zlib.gzipSync(Buffer.from('keep-during-incomplete-scan')));

    const haltedPrune = pruneBackupStore(sb.opts);
    assert.equal(haltedPrune.ok, false);
    assert.equal(haltedPrune.code, 'ESCANINCOMPLETE');
    assert.equal(haltedPrune.gcSkipped, true);
    assert.equal(fs.existsSync(orphanBlob), true, 'Incomplete manifest scan must NOT delete any blobs');

    // Delete with broken sibling manifest also skips GC safely
    const delWithBroken = deleteBackupSnapshot(repairSnap.snapshot.id, sb.opts);
    assert.equal(delWithBroken.ok, true);
    assert.equal(delWithBroken.gcSkipped, true);
    assert.equal(fs.existsSync(orphanBlob), true);

    fs.unlinkSync(bogusPath);
    const cleanPrune = pruneBackupStore(sb.opts);
    assert.equal(cleanPrune.ok, true);
    assert.equal(fs.existsSync(orphanBlob), false, 'Clean prune should GC orphan blob once scan is complete');
  } finally {
    sb.cleanup();
  }
});

test('#199 review fixes (H4, H11, H12, H13, M16, M18, M19, M20, M22): ambiguity, resolved exclusions, diff roots/raw-eq/symlinks, export safety, discovery skips', () => {
  const sb = createSandbox('hm-backup-rev2-');
  try {
    // H11: Ambiguous basename in targeted restore & diff fails with EAMBIGUOUS
    const claudeSet = writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{"who":"claude"}\n', 'utf8');
    const geminiSet = writeFileEnsure(path.join(sb.homeDir, '.gemini', 'settings.json'), '{"who":"gemini"}\n', 'utf8');
    const ambigSnap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [claudeSet, geminiSet] });
    assert.equal(ambigSnap.ok, true);

    const ambigRestore = restoreBackupSnapshot(ambigSnap.snapshot.id, { ...sb.opts, targetPath: 'settings.json', dryRun: true });
    assert.equal(ambigRestore.ok, false);
    assert.equal(ambigRestore.code, 'EAMBIGUOUS');
    assert.equal(ambigRestore.matches.length, 2);

    // Fuller unique suffix succeeds
    const uniqueRestore = restoreBackupSnapshot(ambigSnap.snapshot.id, { ...sb.opts, targetPath: '.claude/settings.json', dryRun: true });
    assert.equal(uniqueRestore.ok, true);
    assert.equal(uniqueRestore.restored.length, 1);
    assert.equal(uniqueRestore.restored[0].path, claudeSet);

    // M16: Secret-only edit reports modified (differsOnlyInRedacted: true) WITHOUT leaking secrets; identical >64KiB reports identical
    const tok1 = ['sk', 'proj', '1111222233334444555566667777888899990000'].join('-');
    const tok2 = ['sk', 'proj', 'AAAABBBBCCCCDDDDEEEEFFFF0000111122223333'].join('-');
    const secFile = writeFileEnsure(path.join(sb.homeDir, '.claude.json'), JSON.stringify({ key: tok1 }) + '\n', 'utf8');
    const largeText = 'line-of-text-for-large-identical-check\n'.repeat(2200); // > 80 KiB (>64 KiB diff cap)
    const largeFile = writeFileEnsure(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), largeText, 'utf8');
    const diffSnap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [secFile, largeFile] });
    assert.equal(diffSnap.ok, true);

    fs.writeFileSync(secFile, JSON.stringify({ key: tok2 }) + '\n', 'utf8');
    const dRes = diffBackupSnapshot(diffSnap.snapshot.id, null, sb.opts);
    assert.equal(dRes.ok, true);
    const secDiff = dRes.files.find((f) => f.path === secFile);
    assert.equal(secDiff.status, 'modified', 'Secret-only edit must still report modified');
    assert.equal(secDiff.identical, false);
    assert.equal(secDiff.differsOnlyInRedacted, true);
    const joinedSec = secDiff.unifiedLines.map((l) => stripAnsi(l)).join('\n');
    assert.equal(joinedSec.includes(tok1), false);
    assert.equal(joinedSec.includes(tok2), false);

    const largeDiff = dRes.files.find((f) => f.path === largeFile);
    assert.equal(largeDiff.status, 'identical', 'Identical >64 KiB file must report identical');
    assert.equal(largeDiff.identical, true);

    // H13: Tampered snapshot manifest referencing an outside-root path must be refused during diff
    const outsideSecret = writeFileEnsure(path.join(sb.outsideDir, 'outside-target.txt'), 'TOP-SECRET-OUTSIDE\n', 'utf8');
    const fakeId = '20261208T020304Z-abcdef12';
    const fakeSnapPath = path.join(getBackupStoreDir(sb.opts), 'snapshots', `${fakeId}.json`);
    const validSha = diffSnap.snapshot.entries[0].sha256;
    fs.writeFileSync(
      fakeSnapPath,
      JSON.stringify({
        schema: 1,
        id: fakeId,
        createdAt: new Date().toISOString(),
        trigger: 'manual',
        entries: [{ path: outsideSecret, kind: 'file', sha256: validSha, sizeBytes: 10, mode: 0o600, mtimeMs: 1 }],
        skipped: [],
      }),
      'utf8'
    );
    const outsideDiff = diffBackupSnapshot(fakeId, null, sb.opts);
    assert.equal(outsideDiff.ok, true);
    assert.equal(outsideDiff.files[0].status, 'error');
    assert.match(outsideDiff.files[0].error, /outside-root/i);
    fs.unlinkSync(fakeSnapPath);

    // M18: Export collision detection rejects duplicate destination paths cleanly
    const colId = '20261208T030405Z-1234abcd';
    const colSnapPath = path.join(getBackupStoreDir(sb.opts), 'snapshots', `${colId}.json`);
    fs.writeFileSync(
      colSnapPath,
      JSON.stringify({
        schema: 1,
        id: colId,
        createdAt: new Date().toISOString(),
        trigger: 'manual',
        entries: [
          { path: claudeSet, kind: 'file', sha256: validSha, sizeBytes: 10, mode: 0o600, mtimeMs: 1 },
          { path: claudeSet, kind: 'file', sha256: validSha, sizeBytes: 10, mode: 0o600, mtimeMs: 1 },
        ],
        skipped: [],
      }),
      'utf8'
    );
    const colExpRes = exportBackupSnapshot(colId, path.join(sb.root, 'exp-collision'), sb.opts);
    assert.equal(colExpRes.ok, false);
    assert.equal(colExpRes.code, 'ECOLLISION');
    fs.unlinkSync(colSnapPath);

    // M22: Deeply nested discovery dir hits max-depth and propagates skip into manifest
    let deepDir = path.join(sb.homeDir, '.agents', 'skills', 'deep-skill');
    for (let i = 0; i < 4; i++) deepDir = path.join(deepDir, `d${i}`);
    writeFileEnsure(path.join(deepDir, 'leaf.md'), '# deep\n', 'utf8');
    const det = discoverBackupTargetsDetailed({ ...sb.opts, maxWalkDepth: 2 });
    assert.ok(det.skipped.some((s) => s.reason === 'max-depth'), 'Expected max-depth skip from discovery');
    const deepSnap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', maxWalkDepth: 2 });
    assert.equal(deepSnap.ok, true);
    assert.ok(deepSnap.snapshot.skipped.some((s) => s.reason === 'max-depth'), 'Discovery walk skips must propagate to manifest');

    // H4, H12, M19, M20: Symlink tests (when OS permits symlink creation)
    const sshDir = path.join(sb.homeDir, '.ssh');
    writeFileEnsure(path.join(sshDir, 'custom-config'), 'Host foo\n', 'utf8');
    const parentLink = path.join(sb.homeDir, '.claude', 'sneaky-dir');
    let symlinksSupported = false;
    try {
      fs.symlinkSync(sshDir, parentLink, 'dir');
      symlinksSupported = true;
    } catch (err) {
      if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
    }

    if (symlinksSupported) {
      // H12: File reached through symlinked parent pointing to ~/.ssh must be excluded as protected-auth
      const sneakyFile = path.join(parentLink, 'custom-config');
      const h12Snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [sneakyFile] });
      assert.equal(h12Snap.ok, true);
      assert.equal(h12Snap.snapshot.entries.length, 0);
      assert.equal(h12Snap.snapshot.skipped[0]?.reason, 'protected-auth');

      // M20: Live symlink diff reports identical, modified, and missing accurately
      const symTarget1 = writeFileEnsure(path.join(sb.homeDir, '.claude', 'target1.md'), 't1\n', 'utf8');
      const symTarget2 = writeFileEnsure(path.join(sb.homeDir, '.claude', 'target2.md'), 't2\n', 'utf8');
      const liveSym = path.join(sb.homeDir, '.claude', 'my-link.md');
      fs.symlinkSync(symTarget1, liveSym, 'file');
      const symSnap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [liveSym] });
      assert.equal(diffBackupSnapshot(symSnap.snapshot.id, null, sb.opts).files[0].status, 'identical');
      fs.unlinkSync(liveSym);
      assert.equal(diffBackupSnapshot(symSnap.snapshot.id, null, sb.opts).files[0].status, 'missing');
      fs.symlinkSync(symTarget2, liveSym, 'file');
      assert.equal(diffBackupSnapshot(symSnap.snapshot.id, null, sb.opts).files[0].status, 'modified');

      // H4: Symlinked backup store directory is refused
      const sbSym = createSandbox('hm-backup-symstore-');
      try {
        const realStoreTarget = path.join(sbSym.outsideDir, 'real-backups');
        fs.mkdirSync(realStoreTarget, { recursive: true });
        fs.symlinkSync(realStoreTarget, path.join(sbSym.configDir, 'backups'), 'dir');
        const symStoreRes = createBackupSnapshot({ ...sbSym.opts, trigger: 'manual', targets: [] });
        assert.equal(symStoreRes.ok, false);
        assert.equal(symStoreRes.code, 'EACCES');
        assert.equal(pruneBackupStore(sbSym.opts).ok, false);
      } finally {
        sbSym.cleanup();
      }

      // M19: Export refuses symlinked ancestor directory inside destDir before mkdirSync
      const expDest = path.join(sb.root, 'exp-sym-check');
      fs.mkdirSync(path.join(expDest, 'home'), { recursive: true });
      fs.symlinkSync(sb.outsideDir, path.join(expDest, 'home', '.claude'), 'dir');
      const expSymRes = exportBackupSnapshot(ambigSnap.snapshot.id, expDest, sb.opts);
      assert.equal(expSymRes.ok, false);
      assert.equal(expSymRes.code, 'EACCES');
    }
  } finally {
    sb.cleanup();
  }
});

test('#199 review fixes (H7, H10, M17, M23): CLI --dry-run guard, scoped restore hint, diff error exit 1, and purge backup discoverability', async () => {
  const sb = createSandbox('hm-backup-rev3-');
  try {
    const cfg = writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"theme":"nord"}\n', 'utf8');
    const created = await runHmCli(['backup', 'create', '--json'], sb);
    assert.equal(created.status, 0, created.stderr);
    const snapId = JSON.parse(created.stdout).snapshot.id;

    // H7: Unsupported --dry-run on prune/delete/create exits 2 and NEVER executes mutation
    for (const badArgs of [
      ['backup', 'prune', '--dry-run'],
      ['backup', 'delete', snapId, '--dry-run', '--yes'],
      ['backup', 'create', '--dry-run'],
    ]) {
      const res = await runHmCli(badArgs, sb);
      assert.equal(res.status, 2, `Expected exit 2 for hm ${badArgs.join(' ')}`);
    }
    assert.equal(getBackupSnapshot(snapId, sb.opts).ok, true, 'delete --dry-run must NOT delete snapshot');

    // H10: Non-interactive targeted restore without --yes preserves target scope in hint
    const scopedRefused = await runHmCli(['backup', 'restore', snapId, 'config.json'], sb);
    assert.equal(scopedRefused.status, 2);
    assert.match(scopedRefused.stderr, /config\.json/);
    assert.match(scopedRefused.stderr, /--yes/);

    // M23: Per-file diff error exits 1 in both human and --json modes
    fs.writeFileSync(cfg, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x02]));
    const diffErrHuman = await runHmCli(['backup', 'diff', snapId], sb);
    assert.equal(diffErrHuman.status, 1, 'hm backup diff must exit 1 on per-file error');
    assert.match(diffErrHuman.stderr, /live-file-is-binary/);

    const diffErrJson = await runHmCli(['backup', 'diff', snapId, '--json'], sb);
    assert.equal(diffErrJson.status, 1, 'hm backup diff --json must exit 1 on per-file error');
    const diffErrParsed = JSON.parse(diffErrJson.stdout);
    assert.equal(diffErrParsed.ok, false);
    assert.equal(diffErrParsed.hasErrors, true);

    // M17: `hm config purge --yes` under a separate HM_CONFIG_DIR reports backupStoreDir & backupConfigDir cleanly
    const customHmDir = path.join(sb.root, 'alt-cfg', 'harness-mgr');
    writeFileEnsure(path.join(customHmDir, 'config.json'), '{"theme":"dracula"}\n', 'utf8');
    // #259: the canonical config.json is binary here, so it cannot be backed up and needs --force.
    const purgeJsonRes = await runHmCli(['config', 'purge', '--yes', '--force', '--json'], sb, { HM_CONFIG_DIR: customHmDir });
    assert.equal(purgeJsonRes.status, 0, purgeJsonRes.stderr);
    const purgePayload = JSON.parse(purgeJsonRes.stdout);
    assert.equal(purgePayload.ok, true);
    assert.ok(purgePayload.backupId);
    assert.ok(purgePayload.backupStoreDir);
    assert.equal(path.resolve(purgePayload.backupConfigDir), path.resolve(sb.configDir));
    assert.equal(fs.existsSync(customHmDir), false, 'Separate HM_CONFIG_DIR should still be removed when emptied');
  } finally {
    sb.cleanup();
  }
});

function canCreateSymlinks(dir) {
  const probeTarget = path.join(dir, '.sym-probe-target');
  const probeLink = path.join(dir, '.sym-probe-link');
  try {
    fs.writeFileSync(probeTarget, 'ok', 'utf8');
    fs.symlinkSync(probeTarget, probeLink, 'file');
    fs.unlinkSync(probeLink);
    fs.unlinkSync(probeTarget);
    return true;
  } catch {
    try { fs.unlinkSync(probeLink); } catch {}
    try { fs.unlinkSync(probeTarget); } catch {}
    return false;
  }
}

test('#199 round-2 core (H1, H2, H3, H4, H6, H7, H8, M10, M11, M12, M13, M14): pinning, live lock, empty target, exclusive create, physical ancestors, exclusions, incremental cap, XDG OpenCode', () => {
  const sb = createSandbox('hm-backup-r2-core-');
  try {
    const f1 = writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"v":1}\n', 'utf8');

    // H1: Restoring the oldest snapshot when at maxSnapshots must NOT prune source mid-restore
    const s1 = createBackupSnapshot({
      ...sb.opts,
      trigger: 'auto:one',
      targets: [f1],
      maxSnapshots: 2,
      nowMs: 1_710_000_001_000,
    });
    assert.equal(s1.ok, true);
    fs.writeFileSync(f1, '{"v":2}\n', 'utf8');
    const s2 = createBackupSnapshot({
      ...sb.opts,
      trigger: 'auto:two',
      targets: [f1],
      maxSnapshots: 2,
      nowMs: 1_710_000_002_000,
    });
    assert.equal(s2.ok, true);
    const rOldest = restoreBackupSnapshot(s1.snapshot.id, { ...sb.opts, maxSnapshots: 2 });
    assert.equal(rOldest.ok, true, rOldest.error);
    assert.equal(fs.readFileSync(f1, 'utf8'), '{"v":1}\n');
    // Both source s1 and the new pre-restore snapshot must remain pinned in store
    assert.equal(getBackupSnapshot(s1.snapshot.id, sb.opts).ok, true);
    assert.equal(getBackupSnapshot(rOldest.preRestoreSnapshotId, sb.opts).ok, true);

    // H2: Live process lock is NEVER stolen even when mtime is much older than staleLockMs
    const lockPath = path.join(getBackupStoreDir(sb.opts), '.store.lock');
    const liveToken = 'keep-live-owner-token';
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, token: liveToken, createdAt: Date.now() - 300_000 }),
      'utf8'
    );
    const oldTime = new Date(Date.now() - 300_000);
    fs.utimesSync(lockPath, oldTime, oldTime);
    const blockedByLive = createBackupSnapshot({
      ...sb.opts,
      trigger: 'manual',
      targets: [f1],
      lockTimeoutMs: 120,
      staleLockMs: 20,
    });
    assert.equal(blockedByLive.ok, false);
    assert.equal(blockedByLive.code, 'ELOCKED');
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, liveToken, 'Live process lock must NOT be removed');
    // Replace with dead PID lock -> reclaimed cleanly
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999999, token: 'dead-owner', createdAt: Date.now() - 300_000 }),
      'utf8'
    );
    fs.utimesSync(lockPath, oldTime, oldTime);
    const reclaimed = listBackupSnapshots({ ...sb.opts, lockTimeoutMs: 500, staleLockMs: 20 });
    assert.equal(reclaimed.ok, true, reclaimed.error);

    // H3 (core): Explicitly empty/whitespace targetPath is rejected with EINVAL
    for (const badTarget of ['', '   ', '\t']) {
      const rBad = restoreBackupSnapshot(s1.snapshot.id, { ...sb.opts, targetPath: badTarget });
      assert.equal(rBad.ok, false);
      assert.equal(rBad.code, 'EINVAL');
      const dBad = diffBackupSnapshot(s1.snapshot.id, badTarget, sb.opts);
      assert.equal(dBad.ok, false);
      assert.equal(dBad.code, 'EINVAL');
    }

    // H4: Planned create (missing file) succeeds via exclusive create
    const fMissing = writeFileEnsure(path.join(sb.homeDir, '.claude', 'fresh.json'), '{"fresh":true}\n', 'utf8');
    const snapFresh = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [fMissing] });
    assert.equal(snapFresh.ok, true);
    fs.unlinkSync(fMissing);
    const dryMissing = restoreBackupSnapshot(snapFresh.snapshot.id, { ...sb.opts, dryRun: true });
    assert.equal(dryMissing.ok, true);
    assert.equal(dryMissing.restored[0].action, 'create');
    const restoredMissing = restoreBackupSnapshot(snapFresh.snapshot.id, sb.opts);
    assert.equal(restoredMissing.ok, true, restoredMissing.error);
    assert.equal(fs.readFileSync(fMissing, 'utf8'), '{"fresh":true}\n');

    // H7: Restore & diff reject ANY non-null exclusion reason (e.g., .git/config and ephemeral version-cache.json)
    const gitCfg = path.join(sb.homeDir, '.git', 'config');
    const cacheFile = path.join(sb.configDir, 'version-cache.json');
    const sampleBlobSha = snapFresh.snapshot.entries[0].sha256;
    const exclSnapId = '20260102T000000Z-a1b2c3d4';
    const exclManifest = {
      schema: 1,
      id: exclSnapId,
      createdAt: '2026-01-02T00:00:00.000Z',
      trigger: 'manual',
      note: 'crafted excluded entries',
      platform: process.platform,
      hmVersion: '2.7.0',
      entries: [
        { path: gitCfg, kind: 'file', sha256: sampleBlobSha, sizeBytes: 15, mode: 0o600, mtimeMs: Date.now() },
        { path: cacheFile, kind: 'file', sha256: sampleBlobSha, sizeBytes: 15, mode: 0o600, mtimeMs: Date.now() },
      ],
      skipped: [],
    };
    fs.writeFileSync(
      path.join(getBackupStoreDir(sb.opts), 'snapshots', `${exclSnapId}.json`),
      JSON.stringify(exclManifest),
      'utf8'
    );
    const diffExcl = diffBackupSnapshot(exclSnapId, null, sb.opts);
    assert.equal(diffExcl.ok, true);
    assert.equal(diffExcl.files.length, 2);
    assert.ok(diffExcl.files.every((f) => f.status === 'error' && /excluded target/i.test(f.error)));
    const restoreExcl = restoreBackupSnapshot(exclSnapId, sb.opts);
    assert.equal(restoreExcl.ok, false);
    assert.equal(restoreExcl.code, 'EACCES');
    fs.unlinkSync(path.join(getBackupStoreDir(sb.opts), 'snapshots', `${exclSnapId}.json`));

    // H6 & H8: Symlinked ancestor several levels up pointing to .ssh is rejected before mkdirSync;
    // symlinked home root resolves cleanly against resolved allowlisted roots
    if (canCreateSymlinks(sb.root)) {
      const sshDir = path.join(sb.homeDir, '.ssh');
      fs.mkdirSync(sshDir, { recursive: true });
      const sshAlias = path.join(sb.homeDir, '.claude', 'alias-ssh');
      fs.symlinkSync(sshDir, sshAlias, 'dir');
      const deepUnderAlias = path.join(sshAlias, 'nested', 'new-file.txt');
      const deepCreateRes = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [deepUnderAlias] });
      assert.equal(deepCreateRes.ok, true);
      assert.equal(deepCreateRes.snapshot.entries.length, 0);
      assert.equal(deepCreateRes.snapshot.skipped[0]?.reason, 'protected-auth');
      const deepSnapId = '20260103T000000Z-b2c3d4e5';
      fs.writeFileSync(
        path.join(getBackupStoreDir(sb.opts), 'snapshots', `${deepSnapId}.json`),
        JSON.stringify({
          ...exclManifest,
          id: deepSnapId,
          entries: [
            { path: deepUnderAlias, kind: 'file', sha256: sampleBlobSha, sizeBytes: 15, mode: 0o600, mtimeMs: Date.now() },
          ],
        }),
        'utf8'
      );
      const restoreDeep = restoreBackupSnapshot(deepSnapId, sb.opts);
      assert.equal(restoreDeep.ok, false);
      assert.equal(restoreDeep.code, 'EACCES');
      assert.equal(fs.existsSync(path.join(sshDir, 'nested')), false, 'Must NOT mkdirSync inside symlinked .ssh');
      fs.unlinkSync(path.join(getBackupStoreDir(sb.opts), 'snapshots', `${deepSnapId}.json`));

      // H8: Symlinked home root still allows backup & restore cleanly
      const linkHome = path.join(sb.root, 'home-symlink');
      fs.symlinkSync(sb.homeDir, linkHome, 'dir');
      const linkOpts = {
        homeDir: linkHome,
        configDir: path.join(linkHome, '.config', 'harness-mgr'),
        xdgConfigHome: path.join(linkHome, '.config'),
      };
      const linkFile = path.join(linkHome, '.claude', 'fresh.json');
      const linkSnap = createBackupSnapshot({ ...linkOpts, trigger: 'manual', targets: [linkFile] });
      assert.equal(linkSnap.ok, true, linkSnap.error);
      assert.equal(linkSnap.snapshot.entries.length, 1);
    }

    // M10: Exact POSIX filenames with trailing space do not collide
    if (process.platform !== 'win32') {
      const fPlain = writeFileEnsure(path.join(sb.homeDir, '.claude', 'notes'), 'plain\n', 'utf8');
      const fSpace = writeFileEnsure(path.join(sb.homeDir, '.claude', 'notes '), 'with-space\n', 'utf8');
      const spaceSnap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [fPlain, fSpace] });
      assert.equal(spaceSnap.ok, true, spaceSnap.error);
      assert.equal(spaceSnap.snapshot.entries.length, 2, 'Distinct POSIX filenames must not collide');
    }

    // M11: Incremental store byte cap stops staging immediately on ESTORECAP and cleans up staged blobs
    const sbCap = createSandbox('hm-backup-r2-cap-');
    try {
      const randA = writeFileEnsure(path.join(sbCap.configDir, 'a.txt'), crypto.randomBytes(600).toString('hex'), 'utf8');
      const randB = writeFileEnsure(path.join(sbCap.configDir, 'b.txt'), crypto.randomBytes(600).toString('hex'), 'utf8');
      const capRes = createBackupSnapshot({
        ...sbCap.opts,
        trigger: 'manual',
        targets: [randA, randB],
        maxStoreBytes: 150,
      });
      assert.equal(capRes.ok, false);
      assert.equal(capRes.code, 'ESTORECAP');
      const blobsDir = path.join(getBackupStoreDir(sbCap.opts), 'blobs');
      const leftover = fs.existsSync(blobsDir) ? fs.readdirSync(blobsDir) : [];
      assert.equal(leftover.length, 0, 'Staged blobs from aborted snapshot must be cleaned up');
    } finally {
      sbCap.cleanup();
    }

    // M12 (core): Corrupt sibling manifest surfaces retentionWarning on createBackupSnapshot
    const corruptPath = path.join(getBackupStoreDir(sb.opts), 'snapshots', '20260104T000000Z-deadbeef.json');
    fs.writeFileSync(corruptPath, '{corrupt', 'utf8');
    const warnSnap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [f1] });
    assert.equal(warnSnap.ok, true);
    assert.ok(warnSnap.retentionWarning, 'Should surface retentionWarning when prune fails');
    fs.unlinkSync(corruptPath);

    // M13: Pre-existing empty store dir succeeds cleanly
    const sbEmpty = createSandbox('hm-backup-r2-empty-');
    try {
      fs.mkdirSync(path.join(sbEmpty.configDir, 'backups'), { recursive: true });
      const fE = writeFileEnsure(path.join(sbEmpty.configDir, 'config.json'), '{"ok":true}\n', 'utf8');
      const eRes = createBackupSnapshot({ ...sbEmpty.opts, trigger: 'manual', targets: [fE] });
      assert.equal(eRes.ok, true, eRes.error);
    } finally {
      sbEmpty.cleanup();
    }

    // M14: OpenCode discovery honors custom XDG_CONFIG_HOME
    const customXdg = path.join(sb.homeDir, 'my-xdg-config');
    const ocJson = writeFileEnsure(path.join(customXdg, 'opencode', 'opencode.json'), '{"model":"sonnet"}\n', 'utf8');
    const ocSkill = writeFileEnsure(path.join(customXdg, 'opencode', 'skills', 'demo', 'SKILL.md'), '# demo\n', 'utf8');
    const discovered = discoverBackupTargets({ ...sb.opts, xdgConfigHome: customXdg });
    assert.ok(
      discovered.some((t) => t.path === ocJson),
      'Should discover opencode.json under custom XDG_CONFIG_HOME'
    );
    assert.ok(
      discovered.some((t) => t.path === ocSkill),
      'Should discover OpenCode skills under custom XDG_CONFIG_HOME'
    );
  } finally {
    sb.cleanup();
  }
});

test('#199 round-2 cli (H3, H5, M9, M12): empty target exit 2, symlinked config reset target, HM_BACKUP_DIR purge restore, prune warning', async () => {
  const sb = createSandbox('hm-backup-r2-cli-');
  try {
    const cfg = writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"theme":"nord"}\n', 'utf8');
    const created = await runHmCli(['backup', 'create', '--json'], sb);
    assert.equal(created.status, 0, created.stderr);
    const snapId = JSON.parse(created.stdout).snapshot.id;

    // H3 (CLI): Explicitly empty or whitespace [path] exits 2 instead of widening to all files
    for (const badArgs of [
      ['backup', 'restore', snapId, '', '--yes'],
      ['backup', 'restore', snapId, '   ', '--yes'],
      ['backup', 'diff', snapId, ''],
      ['backup', 'diff', snapId, '   '],
    ]) {
      const r = await runHmCli(badArgs, sb);
      assert.equal(r.status, 2, `Expected exit 2 for hm ${badArgs.join(' ')}`);
    }

    // M9: Separate HM_CONFIG_DIR purge -> human stderr advertises HM_BACKUP_DIR, and HM_BACKUP_DIR restores it cleanly
    const customHmDir = path.join(sb.root, 'sep-cfg', 'harness-mgr');
    const customCfg = writeFileEnsure(path.join(customHmDir, 'config.json'), '{"theme":"gruvbox"}\n', 'utf8');
    const purgeHuman = await runHmCli(['config', 'purge', '--yes'], sb, { HM_CONFIG_DIR: customHmDir });
    assert.equal(purgeHuman.status, 0, purgeHuman.stderr);
    assert.match(purgeHuman.stderr, /HM_BACKUP_DIR=/);
    assert.equal(fs.existsSync(customCfg), false);
    const backupIdMatch = purgeHuman.stderr.match(/Backup saved:\s+(\S+)/);
    assert.ok(backupIdMatch, `Expected backup id in stderr: ${purgeHuman.stderr}`);
    const purgeBackupId = backupIdMatch[1];
    const canonicalStoreDir = path.join(sb.configDir, 'backups');

    const listWithBackupEnv = await runHmCli(['backup', 'list', '--json'], sb, {
      HM_CONFIG_DIR: customHmDir,
      HM_BACKUP_DIR: canonicalStoreDir,
    });
    assert.equal(listWithBackupEnv.status, 0, listWithBackupEnv.stderr);
    const listed = JSON.parse(listWithBackupEnv.stdout);
    assert.ok(listed.snapshots.some((s) => s.id === purgeBackupId));

    const restorePurged = await runHmCli(['backup', 'restore', purgeBackupId, '--yes', '--json'], sb, {
      HM_CONFIG_DIR: customHmDir,
      HM_BACKUP_DIR: canonicalStoreDir,
    });
    assert.equal(restorePurged.status, 0, restorePurged.stderr);
    assert.equal(fs.readFileSync(customCfg, 'utf8'), '{"theme":"gruvbox"}\n');

    // H5: Symlinked config.json on `hm config reset --yes` backs up resolved regular file contents
    if (canCreateSymlinks(sb.root)) {
      const realCfgTarget = writeFileEnsure(path.join(sb.homeDir, 'real-hm-cfg.json'), '{"theme":"solarized"}\n', 'utf8');
      fs.unlinkSync(cfg);
      fs.symlinkSync(realCfgTarget, cfg, 'file');
      const resetRes = await runHmCli(['config', 'reset', '--yes', '--json'], sb);
      assert.equal(resetRes.status, 0, resetRes.stderr);
      const resetParsed = JSON.parse(resetRes.stdout);
      assert.ok(resetParsed.backupId, 'Symlinked config.json under allowed root should produce a backupId');
      const gotResetSnap = getBackupSnapshot(resetParsed.backupId, sb.opts);
      assert.equal(gotResetSnap.ok, true);
      assert.ok(gotResetSnap.snapshot.entries.some((e) => e.kind === 'file'), 'Should capture real file bytes, not symlink metadata');

      // Symlink pointing outside allowed roots must NOT falsely claim a backupId
      const extTarget = writeFileEnsure(path.join(sb.outsideDir, 'ext-cfg.json'), '{"theme":"ext"}\n', 'utf8');
      fs.unlinkSync(cfg);
      fs.symlinkSync(extTarget, cfg, 'file');
      // #259: no backup possible, so the destructive reset is blocked unless forced.
      assert.equal((await runHmCli(['config', 'reset', '--yes', '--json'], sb)).status, 1);
      const resetExt = await runHmCli(['config', 'reset', '--yes', '--force', '--json'], sb);
      assert.equal(resetExt.status, 0, resetExt.stderr);
      const resetExtParsed = JSON.parse(resetExt.stdout);
      assert.equal(resetExtParsed.backupId, undefined, 'Outside-root symlink target must not claim a backupId');
      fs.unlinkSync(cfg);
      writeFileEnsure(cfg, '{"theme":"nord"}\n', 'utf8');
    }

    // M12 (CLI): Corrupt sibling manifest surfaces retentionWarning in JSON & human stderr
    const corruptManifest = path.join(sb.configDir, 'backups', 'snapshots', '20260105T000000Z-cafebabe.json');
    fs.writeFileSync(corruptManifest, '{broken', 'utf8');
    const createWarnJson = await runHmCli(['backup', 'create', '--json'], sb);
    assert.equal(createWarnJson.status, 0, createWarnJson.stderr);
    assert.ok(JSON.parse(createWarnJson.stdout).retentionWarning);
    const createWarnHuman = await runHmCli(['backup', 'create'], sb);
    assert.equal(createWarnHuman.status, 0, createWarnHuman.stderr);
    assert.match(createWarnHuman.stderr, /retention prune failed/i);
    fs.unlinkSync(corruptManifest);
  } finally {
    sb.cleanup();
  }
});

test('#199 round-2 tui (M12, M15, M16, M17): diff refresh after restore, sanitized identical diff headers, prune warning toast, partial skill backup notice', async () => {
  const sb = createSandbox('hm-backup-r2-tui-');
  const { stdin, stdout } = createFakeTtyStreams(110, 30);
  let app = null;
  try {
    const cfgPath = writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"theme":"nord"}\n', 'utf8');
    const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'r2-tui', targets: [cfgPath] });
    assert.equal(snap.ok, true);
    fs.writeFileSync(cfgPath, '{"theme":"changed"}\n', 'utf8');

    let nextCreateWarn = true;
    app = await runTui({
      stdin,
      stdout,
      env: sb.env,
      escapeCodeTimeout: 5,
      exitFn: () => {},
      skipInitialRefresh: true,
      initialState: {
        harnesses: [],
        utilities: [],
        artifacts: [],
        ecosystem: { configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] },
        welcomeModal: null,
        backupModal: createBackupModalState(listBackupSnapshots(sb.opts)),
      },
      services: createStubTuiServices(sb, {
        createBackupSnapshot: (o) => {
          const r = createBackupSnapshot({ ...sb.opts, ...o, targets: [cfgPath] });
          if (nextCreateWarn && r.ok) {
            nextCreateWarn = false;
            return { ...r, retentionWarning: 'Simulated prune failure' };
          }
          return r;
        },
        diffBackupSnapshot: (id, p, o) => diffBackupSnapshot(id, p, { ...sb.opts, ...o }),
        restoreBackupSnapshot: (id, o) => restoreBackupSnapshot(id, { ...sb.opts, ...o }),
        getBackupSnapshot: (id, o) => getBackupSnapshot(id, { ...sb.opts, ...o }),
        listBackupSnapshots: (o) => listBackupSnapshots({ ...sb.opts, ...o }),
      }),
    });

    const waitTick = () => new Promise((r) => setTimeout(r, 35));
    const waitUntil = async (pred, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    // M12 (TUI): Pressing `n` with retentionWarning emits a 'warn' toast
    stdin.write('n');
    await waitUntil(() => app.state.notice?.level === 'warn');
    assert.equal(app.state.notice?.level, 'warn');
    assert.match(app.state.notice?.text || '', /prune warning/i);

    // Move to the original snapshot (index 1 since `n` prepended a newer one) -> Enter -> `v` (diff view)
    stdin.write('\x1b[B'); // down to r2-tui snapshot
    await waitUntil(() => app.state.backupModal.selected === 1);
    stdin.write('\r'); // open files
    await waitUntil(() => app.state.backupModal.view === 'files');
    assert.equal(app.state.backupModal.view, 'files');
    stdin.write('v'); // open diff
    await waitUntil(() => app.state.backupModal.view === 'diff');
    assert.equal(app.state.backupModal.view, 'diff');
    assert.ok(app.state.backupModal.diffLines.some((l) => l.includes('changed')), 'Pre-restore diff should show live change');

    // M16: Restore from diff view (`r` -> `y`) refreshes diffLines immediately so stale diff is replaced
    stdin.write('r');
    await waitUntil(() => Boolean(app.state.confirm));
    assert.ok(app.state.confirm);
    stdin.write('y');
    await waitTick();
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), '{"theme":"nord"}\n');
    assert.equal(app.state.backupModal.view, 'diff');
    assert.equal(app.state.backupModal.diffScroll, 0);
    assert.ok(
      app.state.backupModal.diffLines.some((l) => /\(no differences\)|\(files are identical\)/.test(l)),
      `Expected refreshed identical diff after restore, got: ${JSON.stringify(app.state.backupModal.diffLines)}`
    );
    // M15: No raw control/ANSI characters in identical diff lines
    for (const line of app.state.backupModal.diffLines) {
      assert.equal(/\x1b\[/.test(line), false, 'Identical diff lines must be sanitized');
    }

    app.exit(0);
    await app.waitForExit();
  } finally {
    app?.exit?.(0);
    sb.cleanup();
  }

  // M17 (TUI): Duplicate skill removal with skipped binary asset emits warn toast disclosing partial backup
  const sbSkill = createSandbox('hm-backup-r2-skill-');
  try {
    const { createTuiActions } = await import('../../src/tui/actions.js');
    const skillDir1 = path.join(sbSkill.homeDir, '.claude', 'skills', 'demo-skill');
    const skillDir2 = path.join(sbSkill.homeDir, '.codex', 'skills', 'demo-skill');
    const sk1 = writeFileEnsure(path.join(skillDir1, 'SKILL.md'), '# demo\n', 'utf8');
    const sk2 = writeFileEnsure(path.join(skillDir2, 'SKILL.md'), '# demo\n', 'utf8');
    writeFileEnsure(path.join(skillDir1, 'helper.bin'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00]));

    const notices = [];
    const mockState = {
      confirm: null,
      ecosystem: {
        skills: [{ name: 'demo-skill', path: sk1, paths: [sk1, sk2], scopes: ['claude', 'codex'] }],
      },
    };
    const origHome = process.env.HOME;
    const origUserProfile = process.env.USERPROFILE;
    process.env.HOME = sbSkill.homeDir;
    process.env.USERPROFILE = sbSkill.homeDir;
    try {
      const actions = createTuiActions({
        state: mockState,
        runtime: {},
        services: createStubTuiServices(sbSkill, {
          createPreMutationBackup: (act, targets, o) => createPreMutationBackup(act, targets, { ...sbSkill.opts, ...o }),
        }),
        core: {
          render: () => {},
          setNotice: (level, text) => notices.push({ level, text }),
          refreshAll: async () => {},
        },
      });
      actions.confirmRemoveSkillCopy(sk1, {
        name: 'demo-skill',
        skill: { name: 'demo-skill', path: sk1, paths: [sk1, sk2], scopes: ['claude', 'codex'] },
      });
      assert.ok(mockState.confirm, 'confirmRemoveSkillCopy should open confirmation dialog');
      await mockState.confirm.onConfirm();
      assert.equal(fs.existsSync(skillDir1), false, 'Duplicate skill dir should be removed');
      const partialNotice = notices.find((n) => /partial backup/i.test(n.text));
      assert.ok(partialNotice, `Expected partial backup warning notice, got: ${JSON.stringify(notices)}`);
      assert.equal(partialNotice.level, 'warn');
      assert.match(partialNotice.text, /1 asset\(s\) skipped/);
    } finally {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = origUserProfile;
    }
  } finally {
    sbSkill.cleanup();
  }
});

test('#199 round-3 core (H1, H2, H3, H4, H6, M9, M10, M11, M12, M16): env isolation, reclaim guard, manifest entry validation, absolute selector, GC ownership, partial restore, no orphan pre-restore, hook discovery, async lock, POSIX backslash export', async (t) => {
  // H1: createSandbox unsets ambient HM_BACKUP_DIR
  const prevBackupEnv = process.env.HM_BACKUP_DIR;
  process.env.HM_BACKUP_DIR = path.join(os.tmpdir(), 'ambient-should-not-leak');
  let sb;
  try {
    sb = createSandbox('hm-backup-r3-core-');
    assert.equal(sb.env.HM_BACKUP_DIR, undefined, 'createSandbox must strip ambient HM_BACKUP_DIR');
  } finally {
    if (prevBackupEnv === undefined) delete process.env.HM_BACKUP_DIR;
    else process.env.HM_BACKUP_DIR = prevBackupEnv;
  }

  try {
    const f1 = writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"theme":"nord"}\n', 'utf8');
    const f2 = writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{"v":1}\n', 'utf8');

    const baseSnap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [f1, f2] });
    assert.equal(baseSnap.ok, true);
    const snapId = baseSnap.snapshot.id;
    const storeDir = getBackupStoreDir(sb.opts);

    // H2: Serialized stale-lock reclamation via .lock.reclaim
    const lockPath = path.join(storeDir, '.store.lock');
    const reclaimPath = path.join(storeDir, '.lock.reclaim');
    const oldTime = new Date(Date.now() - 120_000);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999999, token: 'dead-1', createdAt: 1 }), 'utf8');
    fs.utimesSync(lockPath, oldTime, oldTime);
    // Active live .lock.reclaim prevents reclamation while held
    fs.writeFileSync(reclaimPath, JSON.stringify({ pid: process.pid, token: 'live-reclaim', createdAt: Date.now() }), 'utf8');
    const heldReclaim = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [f1], lockTimeoutMs: 80, staleLockMs: 20 });
    assert.equal(heldReclaim.ok, false);
    assert.equal(heldReclaim.code, 'ELOCKED');
    // Dead stale .lock.reclaim is cleaned up and reclamation succeeds cleanly
    fs.writeFileSync(reclaimPath, JSON.stringify({ pid: 999999999, token: 'dead-reclaim', createdAt: 1 }), 'utf8');
    fs.utimesSync(reclaimPath, oldTime, oldTime);
    const reclaimedOk = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [f1], lockTimeoutMs: 500, staleLockMs: 20 });
    assert.equal(reclaimedOk.ok, true, reclaimedOk.error);
    assert.throws(() => fs.readFileSync(lockPath), { code: 'ENOENT' });
    assert.equal(fs.existsSync(reclaimPath), false);

    // H3: Manifest with malformed entry (relative path / bad sha256) fails load AND halts blob GC
    const badEntryId = '20260106T000000Z-11223344';
    const badEntryPath = path.join(storeDir, 'snapshots', `${badEntryId}.json`);
    const orphanBlobSha = 'b'.repeat(64);
    const orphanBlobPath = path.join(storeDir, 'blobs', `${orphanBlobSha}.gz`);
    fs.writeFileSync(orphanBlobPath, zlib.gzipSync(Buffer.from('keep-me-when-corrupt')));
    fs.writeFileSync(
      badEntryPath,
      JSON.stringify({
        schema: 1,
        id: badEntryId,
        createdAt: '2026-01-06T00:00:00.000Z',
        trigger: 'manual',
        note: 'bad entry',
        platform: process.platform,
        hmVersion: '2.7.0',
        entries: [{ path: 'relative/not-abs.json', kind: 'file', sha256: 'not-a-sha' }],
        skipped: [],
      }),
      'utf8'
    );
    const gotBad = getBackupSnapshot(badEntryId, sb.opts);
    assert.equal(gotBad.ok, false);
    assert.equal(gotBad.code, 'ECORRUPT');
    const pruneHalted = pruneBackupStore(sb.opts);
    assert.equal(pruneHalted.ok, false);
    assert.equal(pruneHalted.gcSkipped, true);
    assert.equal(fs.existsSync(orphanBlobPath), true, 'GC must NOT delete blobs when a manifest has malformed entries');
    fs.unlinkSync(badEntryPath);

    // H6: Blob GC restricts deletion strictly to store-owned <64-hex-sha256>.gz files
    const unrelatedGz = path.join(storeDir, 'blobs', 'archive.gz');
    fs.writeFileSync(unrelatedGz, zlib.gzipSync(Buffer.from('user-archive')));
    const cleanPrune = pruneBackupStore(sb.opts);
    assert.equal(cleanPrune.ok, true, cleanPrune.error);
    assert.equal(fs.existsSync(orphanBlobPath), false, 'Unreferenced valid sha256 blob should be GCd');
    assert.equal(fs.existsSync(unrelatedGz), true, 'Unrelated non-sha256 .gz file must NEVER be deleted by GC');
    fs.unlinkSync(unrelatedGz);

    // H4: Unmatched absolute restore/diff path returns ENOENT instead of suffix-matching
    const unmatchedAbs = IS_WIN ? 'C:\\nonexistent-root\\config.json' : '/etc/config.json';
    const absRestore = restoreBackupSnapshot(snapId, { ...sb.opts, targetPath: unmatchedAbs, dryRun: true });
    assert.equal(absRestore.ok, false);
    assert.equal(absRestore.code, 'ENOENT');
    const absDiff = diffBackupSnapshot(snapId, unmatchedAbs, sb.opts);
    assert.equal(absDiff.ok, false);
    assert.equal(absDiff.code, 'ENOENT');
    // Relative suffix still works
    const relRestore = restoreBackupSnapshot(snapId, { ...sb.opts, targetPath: 'config.json', dryRun: true });
    assert.equal(relRestore.ok, true);

    // M10: Repeated EPREBACKUP failures must NOT accumulate orphan pre-restore snapshots
    const countBeforePreFail = listBackupSnapshots(sb.opts).snapshots.length;
    fs.writeFileSync(f2, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]));
    for (let i = 0; i < 3; i++) {
      const failPre = restoreBackupSnapshot(snapId, sb.opts);
      assert.equal(failPre.ok, false);
      assert.equal(failPre.code, 'EPREBACKUP');
      assert.equal(failPre.preRestoreSnapshotId, null);
    }
    assert.equal(
      listBackupSnapshots(sb.opts).snapshots.length,
      countBeforePreFail,
      'Failed EPREBACKUP must not publish orphan pre-restore snapshots'
    );
    fs.writeFileSync(f2, '{"v":1}\n', 'utf8');

    // M9: Partial write-phase restore failure returns structured { ok: false, failedPath, restored, preRestoreSnapshotId }
    const nestedDir = path.join(sb.homeDir, '.claude', 'sub-target');
    const nestedFile = writeFileEnsure(path.join(nestedDir, 'part2.json'), '{"p":2}\n', 'utf8');
    const multiSnap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [f1, nestedFile] });
    assert.equal(multiSnap.ok, true);
    fs.writeFileSync(f1, '{"theme":"edited"}\n', 'utf8');
    // A new file appears after preflight, when the safety snapshot is published.
    fs.unlinkSync(nestedFile);
    const rename = fs.renameSync;
    const publish = t.mock.method(fs, 'renameSync', (from, to) => {
      rename(from, to);
      if (path.dirname(to) === path.join(getBackupStoreDir(sb.opts), 'snapshots')) {
        fs.writeFileSync(nestedFile, 'keep concurrent file', { flag: 'wx' });
      }
    });
    try {
      const partialRes = restoreBackupSnapshot(multiSnap.snapshot.id, sb.opts);
      assert.equal(partialRes.ok, false);
      assert.equal(partialRes.failedPath, nestedFile);
      assert.equal(partialRes.code, 'EEXIST');
      assert.equal(fs.readFileSync(nestedFile, 'utf8'), 'keep concurrent file');
      assert.ok(Array.isArray(partialRes.restored) && partialRes.restored.length === 1);
      assert.equal(partialRes.restored[0].path, f1);
      assert.ok(partialRes.preRestoreSnapshotId, 'Partial restore failure must include preRestoreSnapshotId');
      assert.equal(partialRes.preRestoreBackupId, partialRes.preRestoreSnapshotId);
    } finally {
      publish.mock.restore();
    }

    // M11: Global hook/command discovery includes OpenCode command/ & agent/, Cursor hooks.json, Antigravity hooks.json
    const ocCmd = writeFileEnsure(path.join(sb.homeDir, '.config', 'opencode', 'command', 'deploy.md'), '# cmd\n', 'utf8');
    const ocAgent = writeFileEnsure(path.join(sb.homeDir, '.config', 'opencode', 'agent', 'review.md'), '# agent\n', 'utf8');
    const cursorHooks = writeFileEnsure(path.join(sb.homeDir, '.cursor', 'hooks.json'), '{"hooks":{}}\n', 'utf8');
    const agyHooks = writeFileEnsure(path.join(sb.homeDir, '.gemini', 'antigravity-cli', 'hooks.json'), '{"hooks":{}}\n', 'utf8');
    const disc = discoverBackupTargets(sb.opts).map((t) => t.path);
    assert.ok(disc.includes(ocCmd), 'Should discover OpenCode command/');
    assert.ok(disc.includes(ocAgent), 'Should discover OpenCode agent/');
    assert.ok(disc.includes(cursorHooks), 'Should discover Cursor global hooks.json');
    assert.ok(disc.includes(agyHooks), 'Should discover Antigravity hooks.json');

    // M12: Async backup lock does NOT block JS timers on the event loop while waiting
    const holdToken = 'brief-async-holder';
    const asyncLockFd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    try {
      fs.writeSync(asyncLockFd, JSON.stringify({ pid: process.pid, token: holdToken, createdAt: Date.now() }));
    } finally {
      fs.closeSync(asyncLockFd);
    }
    let timerFiredWhileWaiting = false;
    setTimeout(() => {
      timerFiredWhileWaiting = true;
      try { fs.unlinkSync(lockPath); } catch {}
    }, 60);
    const asyncCreate = await createBackupSnapshotAsync({
      ...sb.opts,
      trigger: 'manual',
      targets: [f1],
      lockTimeoutMs: 1000,
    });
    assert.equal(timerFiredWhileWaiting, true, 'Event loop timers must keep firing while async backup waits for lock');
    assert.equal(asyncCreate.ok, true, asyncCreate.error);
    const asyncList = await listBackupSnapshotsAsync(sb.opts);
    assert.equal(asyncList.ok, true);
    const asyncRestore = await restoreBackupSnapshotAsync(asyncCreate.snapshot.id, { ...sb.opts, dryRun: true });
    assert.equal(asyncRestore.ok, true);

    // M16: POSIX export preserves literal backslashes (`a\b` -> `a%5Cb`) without colliding with `a/b`
    const posixSnapId = '20260107T000000Z-55667788';
    const sampleSha = baseSnap.snapshot.entries[0].sha256;
    const posixManifest = {
      schema: 1,
      id: posixSnapId,
      createdAt: '2026-01-07T00:00:00.000Z',
      trigger: 'manual',
      note: 'posix backslash test',
      platform: 'linux',
      hmVersion: '2.7.0',
      entries: [
        { path: '/home/alice/.claude/a\\b', kind: 'file', sha256: sampleSha, sizeBytes: 17, mode: 0o600, mtimeMs: 1 },
        { path: '/home/alice/.claude/a/b', kind: 'file', sha256: sampleSha, sizeBytes: 17, mode: 0o600, mtimeMs: 1 },
      ],
      skipped: [],
    };
    fs.writeFileSync(path.join(storeDir, 'snapshots', `${posixSnapId}.json`), JSON.stringify(posixManifest), 'utf8');
    const expPosixDir = path.join(sb.root, 'exp-posix-bs');
    const expPosix = exportBackupSnapshot(posixSnapId, expPosixDir, {
      ...sb.opts,
      backupDir: storeDir,
      homeDir: '/home/alice',
      configDir: '/home/alice/.config/harness-manager',
    });
    assert.equal(expPosix.ok, true, expPosix.error);
    assert.equal(expPosix.exported.length, 2);
    assert.ok(
      expPosix.exported.some((e) => e.exportedPath.includes('a%5Cb')),
      `Expected escaped literal backslash in export path: ${JSON.stringify(expPosix.exported)}`
    );
    fs.unlinkSync(path.join(storeDir, 'snapshots', `${posixSnapId}.json`));
  } finally {
    sb.cleanup();
  }
});

test('#199 round-3 cli & tui (H5, H7, M8, M13, M14, M15): surplus args exit 2, purge HM_BACKUP_DIR, corrupt list error, modal sanitization, live config reload, lockfile capture verify', async () => {
  const sb = createSandbox('hm-backup-r3-clitui-');
  try {
    const cfg = writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"theme":"nord"}\n', 'utf8');
    const created = await runHmCli(['backup', 'create', '--json'], sb);
    assert.equal(created.status, 0, created.stderr);
    const snapId = JSON.parse(created.stdout).snapshot.id;

    // H5: Surplus positional arguments rejected with exit 2 before mutation
    for (const extraArgs of [
      ['backup', 'restore', snapId, 'my', 'configs/settings.json', '--yes'],
      ['backup', 'diff', snapId, 'a', 'b'],
      ['backup', 'show', snapId, 'extra'],
      ['backup', 'delete', snapId, 'extra', '--yes'],
      ['backup', 'list', 'extra'],
      ['backup', 'create', 'extra'],
      ['backup', 'prune', 'extra'],
      ['backup', 'export', snapId, sb.exportDir, 'extra'],
    ]) {
      const r = await runHmCli(extraArgs, sb);
      assert.equal(r.status, 2, `Expected exit 2 for surplus args: hm ${extraArgs.join(' ')}`);
    }

    // M8: `hm config purge` honors external HM_BACKUP_DIR, and falls back when HM_BACKUP_DIR is inside purge target
    const externalBackupStore = path.join(sb.root, 'external-backups');
    const customHmDir1 = path.join(sb.root, 'purge-ext', 'harness-manager');
    writeFileEnsure(path.join(customHmDir1, 'config.json'), '{"theme":"dracula"}\n', 'utf8');
    const purgeHonor = await runHmCli(['config', 'purge', '--yes', '--json'], sb, {
      HM_CONFIG_DIR: customHmDir1,
      HM_BACKUP_DIR: externalBackupStore,
    });
    assert.equal(purgeHonor.status, 0, purgeHonor.stderr);
    const purgeHonorData = JSON.parse(purgeHonor.stdout);
    assert.equal(path.resolve(purgeHonorData.backupStoreDir), path.resolve(externalBackupStore));
    assert.equal(getBackupSnapshot(purgeHonorData.backupId, { backupDir: externalBackupStore }).ok, true);

    const customHmDir2 = path.join(sb.root, 'purge-inside', 'harness-manager');
    writeFileEnsure(path.join(customHmDir2, 'config.json'), '{"theme":"tokyo"}\n', 'utf8');
    const insideBackupDir = path.join(customHmDir2, 'backups');
    const purgeFallback = await runHmCli(['config', 'purge', '--yes'], sb, {
      HM_CONFIG_DIR: customHmDir2,
      HM_BACKUP_DIR: insideBackupDir,
    });
    assert.equal(purgeFallback.status, 0, purgeFallback.stderr);
    assert.match(purgeFallback.stderr, /HM_BACKUP_DIR=/, 'Fallback store path must be printed when HM_BACKUP_DIR is inside purge target');

    // M13 (CLI): Human `hm backup list` does NOT claim "No backup snapshots found." when only corrupt manifests exist
    const sbCorrupt = createSandbox('hm-backup-r3-corrupt-');
    try {
      const corruptSnap = path.join(sbCorrupt.configDir, 'backups', 'snapshots', '20260108T000000Z-deadbeef.json');
      writeFileEnsure(corruptSnap, '{bad-json', 'utf8');
      const listCorrupt = await runHmCli(['backup', 'list'], sbCorrupt);
      assert.equal(listCorrupt.status, 1, 'Should exit 1 when store has only unreadable manifests');
      assert.match(listCorrupt.stderr, /unreadable\/corrupt/i);
      assert.doesNotMatch(listCorrupt.stdout, /No backup snapshots found/i);
    } finally {
      sbCorrupt.cleanup();
    }

    // M13 (TUI pure renderer): Distinguishes storeError & scanErrors from truly empty store
    const errModal = createBackupModalState({
      snapshots: [],
      totalBlobBytes: 0,
      storeError: 'Refused symlinked backup store',
    });
    const errRendered = stripAnsi(renderBackupModal(errModal, 90, 22).lines.join('\n'));
    assert.match(errRendered, /Backup store unreadable/i);
    assert.doesNotMatch(errRendered, /No backup snapshots yet/i);

    const scanErrModal = createBackupModalState({
      snapshots: [],
      totalBlobBytes: 0,
      scanErrors: [{ path: 'bad.json', error: 'invalid JSON' }],
    });
    const scanErrRendered = stripAnsi(renderBackupModal(scanErrModal, 90, 22).lines.join('\n'));
    assert.match(scanErrRendered, /unreadable\/corrupt manifest/i);
    assert.doesNotMatch(scanErrRendered, /No backup snapshots yet/i);

    // H7, M14, M15 (TUI actions):
    const { createTuiActions } = await import('../../src/tui/actions.js');
    const notices = [];
    let appliedConfigs = [];
    const mockState = {
      confirm: null,
      backupModal: null,
      config: { theme: 'changed' },
      ecosystem: { skills: [] },
    };
    const origHmCfg = process.env.HM_CONFIG_DIR;
    const origHome = process.env.HOME;
    const origUserProfile = process.env.USERPROFILE;
    process.env.HM_CONFIG_DIR = sb.configDir;
    process.env.HOME = sb.homeDir;
    process.env.USERPROFILE = sb.homeDir;
    try {
      const actions = createTuiActions({
        state: mockState,
        runtime: {},
        services: createStubTuiServices(sb, {
          loadConfig: () => JSON.parse(fs.readFileSync(cfg, 'utf8')),
          restoreBackupSnapshot: (id, o) => restoreBackupSnapshot(id, { ...sb.opts, ...o }),
          listBackupSnapshots: (o) => listBackupSnapshots({ ...sb.opts, ...o }),
          diffBackupSnapshot: (id, p, o) => diffBackupSnapshot(id, p, { ...sb.opts, ...o }),
          createPreMutationBackup: () => ({
            ok: true,
            snapshot: { id: '20260109T000000Z-11112222', entries: [], skipped: [{ path: 'lock', reason: 'binary' }] },
          }),
        }),
        core: {
          render: () => {},
          setNotice: (level, text) => notices.push({ level, text }),
          refreshAll: async () => {},
          applyConfigState: (nextCfg) => {
            appliedConfigs.push(nextCfg);
            mockState.config = nextCfg;
          },
        },
      });

      // H7: Restore confirmation modal title strips ANSI escapes & newlines
      const evilFile = path.join(sb.configDir, '\x1b[31mevil\nfake.json');
      actions.confirmRestoreBackup(
        { activeSnapshot: { id: snapId, entries: [{ path: evilFile, kind: 'file' }] } },
        evilFile
      );
      assert.ok(mockState.confirm);
      assert.equal(/\x1b\[|\r|\n/.test(mockState.confirm.title), false, 'Modal title must strip ANSI/newlines');

      // M14: Restoring active config.json reloads and applies settings to running TUI
      fs.writeFileSync(cfg, '{"theme":"changed"}\n', 'utf8');
      actions.confirmRestoreBackup(
        { activeSnapshot: { id: snapId, entries: [{ path: cfg, kind: 'file' }] } },
        cfg
      );
      await mockState.confirm.onConfirm();
      assert.equal(fs.readFileSync(cfg, 'utf8'), '{"theme":"nord"}\n');
      assert.ok(appliedConfigs.length >= 1, 'Restoring active config.json must re-apply config to running TUI');
      assert.equal(mockState.config.theme, 'nord');

      // M15: Stale lock removal does NOT report a backup ID when lockfile was skipped/not captured
      const lockFile = writeFileEnsure(path.join(sb.homeDir, '.hermes', 'stale.lock'), '12345\n', 'utf8');
      actions.confirmRemoveStaleLock({
        path: lockFile,
        harness: { id: 'hermes', name: 'Hermes', staleLockPath: lockFile },
      });
      assert.ok(mockState.confirm);
      const confirmLock = mockState.confirm;
      // #644: a lockfile the backup did not capture is kept on the first attempt...
      await confirmLock.onConfirm();
      assert.equal(fs.existsSync(lockFile), true);
      assert.ok(notices.some((n) => n.level === 'warn' && /Kept stale lockfile: .*Repeat the action/.test(n.text)));
      // ...and removing it again is the explicit override.
      await confirmLock.onConfirm();
      assert.equal(fs.existsSync(lockFile), false);
      const lockNotice = notices.find((n) => /Removed stale lockfile: stale\.lock/i.test(n.text));
      assert.ok(lockNotice);
      assert.equal(lockNotice.level, 'warn');
      assert.match(lockNotice.text, /without restorable backup/i);
    } finally {
      if (origHmCfg === undefined) delete process.env.HM_CONFIG_DIR;
      else process.env.HM_CONFIG_DIR = origHmCfg;
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = origUserProfile;
    }
  } finally {
    sb.cleanup();
  }
});

test('#259 tui: p pins, Preferences takes a session backup, and the periodic check repeats', async () => {
  const sb = createSandbox();
  const { stdin, stdout } = createFakeTtyStreams(110, 30);
  let app = null;
  try {
    const cfgPath = writeFileEnsure(path.join(sb.configDir, 'config.json'), '{"theme":"nord"}\n', 'utf8');
    assert.equal(createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [cfgPath] }).ok, true);
    const pins = [];
    const sessions = [];
    let autoRuns = 0;
    app = await runTui({
      stdin,
      stdout,
      env: sb.env,
      escapeCodeTimeout: 5,
      exitFn: () => {},
      skipInitialRefresh: true,
      autoBackupDelayMs: 5,
      autoBackupRecheckMs: 10,
      initialState: {
        harnesses: [],
        utilities: [],
        artifacts: [],
        ecosystem: { configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] },
        welcomeModal: null,
      },
      services: createStubTuiServices(sb, {
        setBackupSnapshotPinned: (id, pinned) => (pins.push(pinned), { ok: true, id, pinned }),
        snapshotSettingsSession: (session) => (sessions.push(session), null),
        runAutoBackup: async () => ((autoRuns += 1), { status: 'cooldown' }),
      }),
    });
    const waitTick = () => new Promise((r) => setTimeout(r, 10));
    stdin.write(':');
    await waitTick();
    stdin.write('backups');
    await waitTick();
    stdin.write('\r');
    await waitTick();
    await waitTick();
    assert.ok(app.state.backupModal);
    stdin.write('p');
    await waitTick();
    assert.deepEqual(pins, [true]);
    stdin.write('q');
    await waitTick();
    stdin.write(',');
    await waitTick();
    assert.ok(app.state.settingsModal, 'Preferences should open');
    for (let i = 0; i < 4 && sessions.length === 0; i++) {
      stdin.write(' ');
      await waitTick();
      stdin.write('\x1b[B');
      await waitTick();
    }
    assert.ok(sessions.length > 0, 'a Preferences edit should request the session backup');
    assert.ok(autoRuns >= 2, `periodic check ran ${autoRuns} time(s)`);
  } finally {
    app?.exit?.(0);
    sb.cleanup();
  }
});
});

describe('backup-edge-cases-837', () => {
// Regression tests for #837: missing-dir ancestor pinning in saveConfig(), Windows PATH staged
// record content verification, positive-path symlinked config backup+save, and `hm backup verify`
// repair hints for non-quarantinable / mixed manifests.


const HERE = path.dirname(fileURLToPath(import.meta.url));
const HM_BIN = path.join(HERE, '..', '..', 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function sandbox(t) {
  const root = realpathPhysical(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-837-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'cfg');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  const store = path.join(configDir, 'backups');
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    HM_CONFIG_DIR: configDir,
    HM_CACHE_DIR: path.join(root, 'cache'),
    HM_BACKUP_DIR: store,
    NO_COLOR: '1',
    PAGER: '',
  };
  return { root, homeDir, configDir, store, env, opts: { homeDir, configDir } };
}

function runHm(args, s) {
  return spawnSync(process.execPath, [HM_BIN, ...args], {
    cwd: s.root,
    env: s.env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 30_000,
  });
}

function trySymlink(target, linkPath, type) {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (IS_WIN && (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'ENOTSUP')) return false;
    throw err;
  }
}

function storeWithTwoSnapshots(t) {
  const s = sandbox(t);
  const f1 = path.join(s.homeDir, '.claude', 'settings.json');
  const f2 = path.join(s.homeDir, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(f1), { recursive: true });
  fs.mkdirSync(path.dirname(f2), { recursive: true });
  fs.writeFileSync(f1, '{"a":1}\n');
  fs.writeFileSync(f2, 'model = "test"\n');
  const one = createBackupSnapshot({ ...s.opts, targets: [f1], trigger: 'auto:test-one' });
  const two = createBackupSnapshot({ ...s.opts, targets: [f2], trigger: 'auto:test-two' });
  assert.equal(one.ok, true, one.error);
  assert.equal(two.ok, true, two.error);
  return { s, one: one.snapshot, two: two.snapshot };
}

function pathAdapter(values) {
  const calls = { reads: 0, writes: [] };
  return {
    calls,
    readUserPath: async () => values[Math.min(calls.reads++, values.length - 1)],
    writeUserPath: async (value, kind) => {
      calls.writes.push({ value, kind });
      return { ok: true };
    },
  };
}

const dupPlan = () => ({ kind: 'path-hygiene', status: 'planned', ok: true, hygieneKind: 'duplicates' });
const isDir = () => ({ isDirectory: () => true });

// ── 1. First saveConfig() into a missing config directory pins nearest existing physical ancestor ─

test('first saveConfig() into a non-existent nested config directory succeeds and pins nearest physical ancestor', async (t) => {
  const s = sandbox(t);
  const missingNested = path.join(s.root, 'brand-new', 'nested', 'cfg');
  const backup = await backupConfigBeforeSave({ configDir: missingNested }, null);
  assert.equal(backup.ok, true, backup.error);
  assert.equal(backup.backupId, null);
  assert.equal(backup.expectedHash, null);
  assert.equal(backup.expectedTarget, path.join(missingNested, 'config.json'));
  assert.equal(backup.expectedAncestor?.path, s.root, 'pins nearest existing physical ancestor');
  assert.equal(typeof backup.expectedAncestor?.dev, 'bigint');
  assert.equal(typeof backup.expectedAncestor?.ino, 'bigint');

  const saved = await saveConfig({ theme: 'dracula' }, { configDir: missingNested });
  assert.equal(saved.ok, true, saved.error?.message);
  assert.equal(saved.data.backupId, null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(missingNested, 'config.json'), 'utf8')).theme, 'dracula');
  if (!IS_WIN) {
    assert.equal(fs.statSync(path.join(missingNested, 'config.json')).mode & 0o077, 0, 'config written 0600');
  }
});

test('first save into a missing config directory rejects a concurrent dangling directory symlink swap with ECONFLICT', async (t) => {
  const s = sandbox(t);
  const missingDir = path.join(s.root, 'dangling-target-dir');
  const nonexistentElsewhere = path.join(s.root, 'does-not-exist-elsewhere');
  const backup = await backupConfigBeforeSave({ configDir: missingDir }, null);
  assert.equal(backup.ok, true);
  assert.equal(backup.expectedAncestor?.path, s.root);

  if (!trySymlink(nonexistentElsewhere, missingDir, IS_WIN ? 'junction' : 'dir')) {
    return t.skip('symlink/junction privilege unavailable');
  }

  const res = saveConfigSafe(
    { theme: 'dracula' },
    {
      configDir: missingDir,
      expectedHash: backup.expectedHash,
      expectedTarget: backup.expectedTarget,
      expectedAncestor: backup.expectedAncestor,
    },
  );
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT', 'dangling symlink swap must fail with ECONFLICT before mkdirSync');
  assert.equal(fs.existsSync(nonexistentElsewhere), false, 'target directory was never created');
});

test('first save into a missing config directory rejects a concurrent replacement of the nearest existing physical ancestor', async (t) => {
  const s = sandbox(t);
  const ancestor = path.join(s.root, 'ancestor');
  const movedAway = path.join(s.root, 'ancestor-old');
  const elsewhere = path.join(s.root, 'elsewhere');
  fs.mkdirSync(ancestor);
  fs.mkdirSync(elsewhere);
  const missingDir = path.join(ancestor, 'cfg');

  const backup = await backupConfigBeforeSave({ configDir: missingDir }, null);
  assert.equal(backup.ok, true);
  assert.equal(backup.expectedAncestor?.path, ancestor);

  // Swap the existing ancestor directory itself with a symlink to elsewhere
  fs.renameSync(ancestor, movedAway);
  if (!trySymlink(elsewhere, ancestor, IS_WIN ? 'junction' : 'dir')) {
    return t.skip('symlink/junction privilege unavailable');
  }

  const symlinkSwap = replaceConfigSafe(
    { theme: 'dracula' },
    {
      configDir: missingDir,
      expectedHash: backup.expectedHash,
      expectedTarget: backup.expectedTarget,
      expectedAncestor: backup.expectedAncestor,
    },
  );
  assert.equal(symlinkSwap.ok, false);
  assert.equal(symlinkSwap.code, 'ECONFLICT');
  assert.equal(fs.existsSync(path.join(elsewhere, 'cfg')), false, 'nothing created through swapped ancestor link');

  // Even replacing the ancestor with a brand-new real directory (new inode) is rejected when ino !== 0n
  fs.unlinkSync(ancestor);
  fs.mkdirSync(ancestor);
  if (backup.expectedAncestor && backup.expectedAncestor.ino !== 0n) {
    const inodeSwap = replaceConfigSafe(
      { theme: 'dracula' },
      {
        configDir: missingDir,
        expectedHash: backup.expectedHash,
        expectedTarget: backup.expectedTarget,
        expectedAncestor: backup.expectedAncestor,
      },
    );
    assert.equal(inodeSwap.ok, false);
    assert.equal(inodeSwap.code, 'ECONFLICT');
    assert.equal(fs.existsSync(path.join(ancestor, 'cfg')), false, 'nothing created under replaced ancestor inode');
  }
});

test('end-to-end saveConfig() into a missing config directory rejects a mid-save directory symlink swap', async (t) => {
  const s = sandbox(t);
  const missingDir = path.join(s.root, 'race-missing-dir');
  const displaced = path.join(s.root, 'race-displaced-dir');
  const elsewhere = path.join(s.root, 'race-elsewhere');
  fs.mkdirSync(elsewhere);

  let swapped = false;
  let skippedNoSymlink = false;
  const racingConfig = {
    get theme() {
      if (!swapped && fs.existsSync(missingDir)) {
        swapped = true;
        fs.renameSync(missingDir, displaced);
        if (!trySymlink(elsewhere, missingDir, IS_WIN ? 'junction' : 'dir')) {
          fs.renameSync(displaced, missingDir);
          skippedNoSymlink = true;
        }
      }
      return 'dracula';
    },
  };

  const res = await saveConfig(racingConfig, { configDir: missingDir, replace: true });
  if (skippedNoSymlink) return t.skip('symlink/junction privilege unavailable');
  assert.equal(swapped, true, 'getter must execute the mid-save directory swap');
  assert.equal(res.ok, false, 'mid-save swap of newly created config dir must be rejected');
  assert.match(res.error?.message || '', /Config changed/i);
  assert.equal(fs.existsSync(path.join(elsewhere, 'config.json')), false, 'symlink destination was never written');
});

test('matchesPinnedAncestor verifies directory type, canonical path, and dev/ino identity', (t) => {
  const s = sandbox(t);
  const dir = path.join(s.root, 'pin-me');
  fs.mkdirSync(dir);
  const st = fs.lstatSync(dir, { bigint: true });
  assert.equal(matchesPinnedAncestor(null), true);
  assert.equal(matchesPinnedAncestor({ path: dir, dev: st.dev, ino: st.ino }), true);
  assert.equal(matchesPinnedAncestor({ path: dir, dev: st.dev, ino: 0n }), true);
  assert.equal(matchesPinnedAncestor({ path: dir, dev: st.dev + 1n, ino: 0n }), false, 'dev mismatch fails even when pinned ino is 0n');
  if (st.ino !== 0n) {
    assert.equal(matchesPinnedAncestor({ path: dir, dev: st.dev, ino: st.ino + 1n }), false);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(matchesPinnedAncestor({ path: dir, dev: st.dev, ino: st.ino }), false);
  const notADir = path.join(s.root, 'not-a-dir');
  fs.writeFileSync(notADir, 'not-a-dir\n');
  assert.equal(matchesPinnedAncestor({ path: notADir, dev: st.dev, ino: 0n }), false);
});

// ── 2. Windows PATH fixer verifies staged record content/fd/hash before registry write ─────────

test('verifyStagedFile accepts an intact staged record and rejects content tampering, deletion, or replacement', (t) => {
  const s = sandbox(t);
  const payload = JSON.stringify({ previousValue: 'C:\\a;C:\\a', nextValue: 'C:\\a' }) + '\n';
  const staged = stageInPhysicalDir(s.configDir, 'path-verify-test.json', payload);
  assert.equal(staged.ok, true, staged.error);
  t.after(() => {
    if (staged.fd !== undefined) {
      try { fs.closeSync(staged.fd); } catch { /* already closed */ }
    }
  });

  assert.equal(verifyStagedFile(s.configDir, staged).ok, true);

  // Tamper same-length bytes in-place: dev/ino/size stay identical, only SHA-256 changes.
  const tampered = payload.replace('C:\\\\a;C:\\\\a', 'C:\\\\b;C:\\\\b');
  assert.notEqual(tampered, payload);
  assert.equal(Buffer.byteLength(tampered), Buffer.byteLength(payload));
  fs.writeFileSync(staged.filePath, tampered, 'utf8');
  const badHash = verifyStagedFile(s.configDir, staged);
  assert.equal(badHash.ok, false);
  assert.match(badHash.error || '', /changed or vanished/);

  // Delete staged file: must fail (never silently succeed on ENOENT).
  fs.unlinkSync(staged.filePath);
  const missing = verifyStagedFile(s.configDir, staged);
  assert.equal(missing.ok, false);
  assert.match(missing.error || '', /changed or vanished/);
});

test('Windows User PATH fixer aborts without writing registry when staged record content is tampered before commit', async (t) => {
  const s = sandbox(t);
  const adapter = pathAdapter([{ value: 'C:\\a;C:\\a', kind: 'String' }]);
  let stagedFileSeen = null;
  const res = await applyDoctorFix(dupPlan(), {
    platform: 'win32',
    winUserPathAdapter: adapter,
    configDir: s.configDir,
    statFn: isDir,
    env: {},
    createBackup: (_action, targetPaths) => {
      stagedFileSeen = targetPaths[0];
      const orig = fs.readFileSync(stagedFileSeen, 'utf8');
      const tampered = orig.replace('C:\\\\a;C:\\\\a', 'C:\\\\z;C:\\\\z');
      assert.equal(Buffer.byteLength(tampered), Buffer.byteLength(orig), 'same-size in-place tamper');
      fs.writeFileSync(stagedFileSeen, tampered, 'utf8');
      return { ok: true, snapshot: { id: 'mock-snap-tampered', entries: [] } };
    },
  });
  assert.ok(stagedFileSeen, 'backup hook observed staged PATH record');
  assert.equal(res.ok, false);
  assert.equal(res.status, 'failed');
  assert.match(res.error || '', /staged PATH record changed or vanished/i);
  assert.deepEqual(adapter.calls.writes, [], 'registry write must never run after staged content tamper');
});

test('Windows User PATH fixer aborts without writing registry when staged record vanishes before commit', async (t) => {
  const s = sandbox(t);
  const adapter = pathAdapter([{ value: 'C:\\a;C:\\a', kind: 'String' }]);
  const res = await applyDoctorFix(dupPlan(), {
    platform: 'win32',
    winUserPathAdapter: adapter,
    configDir: s.configDir,
    statFn: isDir,
    env: {},
    createBackup: (_action, targetPaths) => {
      fs.unlinkSync(targetPaths[0]);
      return { ok: true, snapshot: { id: 'mock-snap-deleted', entries: [] } };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'failed');
  assert.match(res.error || '', /staged PATH record changed or vanished/i);
  assert.deepEqual(adapter.calls.writes, [], 'registry write must never run when staged record vanished');
});

test('Windows User PATH fixer aborts without writing registry when backup snapshot entry hash does not match staged record', async (t) => {
  const s = sandbox(t);
  const adapter = pathAdapter([{ value: 'C:\\a;C:\\a', kind: 'String' }]);
  const res = await applyDoctorFix(dupPlan(), {
    platform: 'win32',
    winUserPathAdapter: adapter,
    configDir: s.configDir,
    statFn: isDir,
    env: {},
    createBackup: (_action, targetPaths) => ({
      ok: true,
      snapshot: {
        id: 'mock-snap-bad-hash',
        entries: [{ path: targetPaths[0], kind: 'file', sha256: '0'.repeat(64) }],
      },
    }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'failed');
  assert.match(res.error || '', /verified PATH record hash/i);
  assert.deepEqual(adapter.calls.writes, [], 'registry write must never run on snapshot hash mismatch');
});

// ── 3. Positive-path end-to-end backup + write through a cross-directory symlinked config ──────

test('end-to-end CLI config write through a dotfiles symlink under HOME creates a verified backup and updates the target', (t) => {
  const s = sandbox(t);
  const dotfilesDir = path.join(s.homeDir, 'dotfiles');
  fs.mkdirSync(dotfilesDir, { recursive: true });
  const realTarget = path.join(dotfilesDir, 'hm-config.json');
  const initialContent = '{"theme":"nord","mouse":false}\n';
  fs.writeFileSync(realTarget, initialContent, { mode: 0o600 });
  const configLink = path.join(s.configDir, 'config.json');
  if (!trySymlink(realTarget, configLink, 'file')) {
    return t.skip('file symlink privilege unavailable');
  }

  const run = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { saveConfig } from ${JSON.stringify(pathToFileURL(path.join(HERE, '..', '..', 'src', 'api.js')).href)};
       const res = await saveConfig({ theme: 'dracula' }, { configDir: process.env.HM_CONFIG_DIR });
       console.log(JSON.stringify(res));`,
    ],
    {
      cwd: s.root,
      env: s.env,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 30_000,
    },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const res = JSON.parse(run.stdout);
  assert.equal(res.ok, true, res.error?.message);
  assert.ok(res.data.backupId, 'saveConfig created a pre-save backup snapshot');
  assert.equal(res.data.backupWarning, undefined);
  assert.equal(fs.lstatSync(configLink).isSymbolicLink(), true, 'config.json stays a symlink');
  const updated = JSON.parse(fs.readFileSync(realTarget, 'utf8'));
  assert.equal(updated.theme, 'dracula');
  assert.equal(updated.mouse, false);

  const snap = getBackupSnapshot(res.data.backupId, s.opts);
  assert.equal(snap.ok, true);
  assert.equal(
    snap.snapshot.entries.some(
      (e) => e.kind === 'file' && e.path === realTarget && e.sha256 === sha(Buffer.from(initialContent)),
    ),
    true,
    'backup snapshot captured the exact pre-save symlink target bytes',
  );
});

// ── 4. hm backup verify repair hint for non-quarantinable and mixed manifests ──────────────────

test('hm backup verify suppresses --repair hint when the only manifest issue is oversized', (t) => {
  const { s, one } = storeWithTwoSnapshots(t);
  const manifest = path.join(s.store, 'snapshots', `${one.id}.json`);
  const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  fs.writeFileSync(manifest, JSON.stringify({ ...parsed, pad: 'x'.repeat(MAX_MANIFEST_BYTES) }));

  const cli = runHm(['backup', 'verify'], s);
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(cli.stderr, /too large to check; left in place/);
  assert.doesNotMatch(cli.stderr, /verify --repair/, 'must not suggest --repair for oversized-only manifest');
  assert.doesNotMatch(cli.stderr, /fix their permissions/);
  assert.equal(pruneBackupStore(s.opts).ok, false, 'GC stays blocked while oversized manifest remains active');
});

test('hm backup verify clarifies which manifests --repair will leave untouched in mixed stores', (t) => {
  const { s, one, two } = storeWithTwoSnapshots(t);
  const futureManifest = path.join(s.store, 'snapshots', `${one.id}.json`);
  const parsedOne = JSON.parse(fs.readFileSync(futureManifest, 'utf8'));
  fs.writeFileSync(futureManifest, JSON.stringify({ ...parsedOne, schema: BACKUP_SCHEMA_VERSION + 1 }));

  const corruptManifest = path.join(s.store, 'snapshots', `${two.id}.json`);
  fs.writeFileSync(corruptManifest, '{not valid json');

  const check = runHm(['backup', 'verify'], s);
  assert.equal(check.status, 1, check.stdout + check.stderr);
  assert.match(check.stderr, /hm backup verify --repair/, 'still offers --repair for the malformed manifest');
  assert.match(check.stderr, /1 malformed manifest\(s\)/);
  assert.match(check.stderr, /1 newer-schema, oversized, or unreadable manifest\(s\) will be left in place/);
  assert.doesNotMatch(check.stderr, /so prune and GC run again/, 'must not promise prune/GC will resume when non-quarantinable manifests remain');

  const repaired = runHm(['backup', 'verify', '--repair'], s);
  assert.equal(repaired.status, 1, 'store remains unhealthy because the future-schema manifest stays active');
  assert.match(repaired.stderr, /quarantined to/);
  assert.match(repaired.stderr, /written by a newer hm; left in place/);
  assert.equal(fs.existsSync(corruptManifest), false, 'malformed manifest was quarantined');
  assert.equal(fs.existsSync(futureManifest), true, 'future-schema manifest stayed active');
  assert.equal(pruneBackupStore(s.opts).ok, false, 'GC remains blocked by the active future-schema manifest');
});

test('hm backup verify suppresses --repair hint when the only manifest issue is a transient permission error', { skip: IS_WIN || IS_ROOT }, (t) => {
  const { s, one } = storeWithTwoSnapshots(t);
  const manifest = path.join(s.store, 'snapshots', `${one.id}.json`);
  fs.chmodSync(manifest, 0o000);
  t.after(() => {
    try { fs.chmodSync(manifest, 0o600); } catch { /* cleanup */ }
  });

  const cli = runHm(['backup', 'verify'], s);
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(cli.stderr, /fix their permissions/);
  assert.doesNotMatch(cli.stderr, /verify --repair/, 'must not suggest --repair for permission-error-only manifest');
});
});

describe('backup-failures-558', () => {
function fixture(t, { precedingFiles = [] } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-backup-558-')));
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(homeDir);
  const backupDir = path.join(root, 'store');
  const opts = { homeDir, configDir: path.join(homeDir, 'config'), backupDir };
  const target = path.join(homeDir, 'preferences');
  fs.writeFileSync(target, 'saved', { mode: 0o600 });
  const firstTargets = precedingFiles.map(name => path.join(homeDir, name));
  for (const file of firstTargets) fs.writeFileSync(file, 'saved first', { mode: 0o600 });
  const created = createBackupSnapshot({ ...opts, targets: [...firstTargets, target] });
  assert.equal(created.ok, true, created.error);
  const { snapshot } = created;
  assert.deepEqual(snapshot.entries.map(entry => entry.path), [...firstTargets, target]);
  const blob = path.join(backupDir, 'blobs', `${snapshot.entries.at(-1).sha256}.gz`);
  const manifest = path.join(backupDir, 'snapshots', `${snapshot.id}.json`);
  return { opts, target, firstTargets, snapshot, blob, manifest };
}

for (const [label, create, diff, restore] of [
  ['sync', createBackupSnapshot, diffBackupSnapshot, restoreBackupSnapshot],
  ['async', createBackupSnapshotAsync, diffBackupSnapshotAsync, restoreBackupSnapshotAsync],
]) {
  test(`${label} diff and restore reject corrupt blobs before changing live files`, async t => {
    const { opts, target, firstTargets: [first], snapshot, blob, manifest } = fixture(t, {
      precedingFiles: ['first-preferences'],
    });
    fs.writeFileSync(first, 'keep first');
    fs.writeFileSync(target, 'keep live');
    for (const [content, expected] of [
      [null, /missing or unreadable/i],
      [Buffer.alloc(MAX_FILE_BYTES + 128 * 1024 + 1), /oversized/],
      [Buffer.from('invalid gzip'), /decompress/],
      [gzipSync('different'), /integrity mismatch/],
    ]) {
      if (content === null) fs.unlinkSync(blob);
      else fs.writeFileSync(blob, content, { mode: 0o600 });
      const report = await diff(snapshot.id, target, opts);
      assert.equal(report.ok, true);
      assert.equal(report.files[0].status, 'error');
      assert.match(report.files[0].error, expected);
      const result = await restore(snapshot.id, opts);
      assert.equal(result.code, 'ECORRUPT');
      assert.equal(result.corruptedPath, target);
      assert.match(result.error, expected);
      assert.equal(fs.readFileSync(first, 'utf8'), 'keep first');
      assert.equal(fs.readFileSync(target, 'utf8'), 'keep live');
      assert.deepEqual(fs.readdirSync(path.dirname(manifest)), [path.basename(manifest)]);
    }
  });

  test(`${label} diff tracks link changes and restore skips the link`, async t => {
    const { opts, target } = fixture(t);
    const link = path.join(opts.homeDir, 'profile-link');
    const first = path.join(opts.homeDir, 'first');
    const second = path.join(opts.homeDir, 'second');
    for (const dir of [first, second]) fs.mkdirSync(dir);
    // Directory junctions do not need symlink privileges on Windows.
    const type = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(first, link, type);
    const created = await create({ ...opts, targets: [link] });
    assert.equal(created.ok, true, created.error);
    assert.equal(created.snapshot.entries[0].kind, 'symlink');
    const id = created.snapshot.id;
    const check = async (status, description) => {
      const report = await diff(id, link, opts);
      assert.equal(report.files[0].status, status);
      assert.match(report.files[0].unifiedLines.at(-1), description);
    };
    await check('identical', /symlink -> .*first/);
    fs.unlinkSync(link);
    await check('missing', /missing/);
    fs.symlinkSync(second, link, type);
    await check('modified', /symlink -> .*second/);
    fs.unlinkSync(link);
    fs.mkdirSync(link);
    await check('modified', /directory/);
    fs.rmdirSync(link);
    fs.copyFileSync(target, link);
    await check('modified', /regular file/);
    const result = await restore(id, opts);
    assert.deepEqual(result.restored, []);
    assert.deepEqual(result.skipped, [{ path: link, reason: 'symlink-not-restored' }]);
    assert.equal(fs.readFileSync(link, 'utf8'), 'saved');
  });

  test(`${label} diff and restore reject missing snapshots and invalid selectors`, async t => {
    const { opts, target, manifest, snapshot } = fixture(t);
    for (const [selector, code] of [[' ', 'EINVAL'], ['absent', 'ENOENT']]) {
      assert.equal((await diff(snapshot.id, selector, opts)).code, code);
      assert.equal((await restore(snapshot.id, { ...opts, targetPath: selector })).code, code);
    }
    fs.unlinkSync(manifest);
    for (const backupDir of [opts.backupDir, path.join(opts.homeDir, 'missing-store')]) {
      assert.equal((await diff(snapshot.id, target, { ...opts, backupDir })).code, 'ENOENT');
      assert.equal((await restore(snapshot.id, { ...opts, backupDir })).code, 'ENOENT');
    }
    assert.equal(fs.existsSync(path.join(opts.homeDir, 'missing-store')), false);
    assert.equal(fs.readFileSync(target, 'utf8'), 'saved');
  });

  test(`${label} restore rejects invalid manifests and duplicate destinations`, async t => {
    const { opts, target, snapshot, manifest } = fixture(t);
    fs.writeFileSync(target, 'keep live');
    for (const [raw, code, message] of [
      ['{', 'ECORRUPT', /invalid JSON/],
      [JSON.stringify({ ...snapshot, schema: 0 }), 'ECORRUPT', /unsupported or corrupt manifest/],
      [JSON.stringify({ ...snapshot, id: null }), 'ECORRUPT', /ID mismatch/],
      [JSON.stringify({ ...snapshot, entries: [null] }), 'ECORRUPT', /malformed manifest entry/],
      [JSON.stringify({ ...snapshot, entries: [...snapshot.entries, ...snapshot.entries] }), 'EAMBIGUOUS', /duplicate/],
    ]) {
      fs.writeFileSync(manifest, raw);
      const result = await restore(snapshot.id, opts);
      assert.equal(result.code, code);
      assert.match(result.error, message);
      assert.equal(fs.readFileSync(target, 'utf8'), 'keep live');
    }
  });

  test(`${label} restore preserves an existing directory at the destination`, async t => {
    const { opts, target, snapshot, manifest } = fixture(t);
    fs.unlinkSync(target);
    fs.mkdirSync(target);
    const directory = await restore(snapshot.id, opts);
    assert.equal(directory.code, 'EACCES');
    assert.equal(directory.path, target);
    assert.equal(fs.statSync(target).isDirectory(), true);
    assert.deepEqual(fs.readdirSync(path.dirname(manifest)), [path.basename(manifest)]);
  });

  test(`${label} restore preserves a live binary that cannot be backed up`, async t => {
    const { opts, target, snapshot, manifest } = fixture(t);
    const binary = Buffer.from([0, 1]);
    fs.writeFileSync(target, binary, { mode: 0o600 });
    const report = await diff(snapshot.id, target, opts);
    assert.equal(report.files[0].error, 'live-file-is-binary');
    const result = await restore(snapshot.id, opts);
    assert.equal(result.code, 'EPREBACKUP');
    assert.deepEqual(result.missingPaths, [target]);
    assert.equal(result.preRestoreSnapshotId, null);
    assert.deepEqual(fs.readFileSync(target), binary);
    assert.deepEqual(fs.readdirSync(path.dirname(manifest)), [path.basename(manifest)]);
  });

  test(`${label} snapshot rolls back new blobs and preserves existing history on failure`, async t => {
    const { opts, target, snapshot, blob, manifest } = fixture(t);
    const newFile = path.join(opts.homeDir, 'new-file');
    fs.writeFileSync(newFile, 'different content', { mode: 0o600 });
    const missing = path.join(opts.homeDir, 'absent');
    const originalBlob = fs.readFileSync(blob);
    for (const [options, code] of [
      [{ maxManifestBytes: 1 }, 'EMANIFESTSIZE'],
      [{ requiredPaths: [missing] }, 'EPREBACKUP'],
      [{ requireComplete: true }, 'EPREBACKUP'],
      [{ maxStoreBytes: originalBlob.length }, 'ESTORECAP'],
    ]) {
      const result = await create({ ...opts, targets: [target, newFile, missing], ...options });
      assert.equal(result.code, code);
      assert.deepEqual(fs.readdirSync(path.dirname(blob)), [path.basename(blob)]);
      assert.deepEqual(fs.readFileSync(blob), originalBlob);
      assert.deepEqual(fs.readdirSync(path.dirname(manifest)), [path.basename(manifest)]);
      assert.deepEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')), snapshot);
    }
  });

  test(`${label} retention preserves blobs when it cannot remove an older manifest`, async t => {
    const { opts, target, snapshot, manifest, blob } = fixture(t);
    const operations = label === 'sync' ? fs : fs.promises;
    const method = label === 'sync' ? 'unlinkSync' : 'unlink';
    const unlink = operations[method];
    t.mock.method(operations, method, file => {
      if (file === manifest) throw Object.assign(new Error('busy manifest'), { code: 'EBUSY' });
      return unlink(file);
    });
    fs.writeFileSync(target, 'new revision');
    const result = await create({ ...opts, targets: [target], includeManual: true, maxSnapshots: 1 });
    assert.equal(result.ok, true);
    assert.match(result.retentionWarning, /Failed to delete 1 snapshot/);
    assert.deepEqual(result.pruned.unlinkErrors, [{ id: snapshot.id, path: manifest, error: 'busy manifest' }]);
    assert.equal(result.pruned.remainingSnapshots, 2);
    assert.equal(result.pruned.removedBlobs, 0);
    assert.equal(fs.existsSync(blob), true);
    assert.equal((await diff(snapshot.id, target, opts)).files[0].status, 'modified');
  });

  test(`${label} retention skips garbage collection when a manifest is unreadable`, async t => {
    const { opts, target, manifest, blob } = fixture(t);
    fs.writeFileSync(manifest, '{');
    fs.writeFileSync(target, 'new revision');
    const result = await create({ ...opts, targets: [target] });
    assert.equal(result.ok, true);
    assert.equal(result.pruned.code, 'ESCANINCOMPLETE');
    assert.equal(result.pruned.gcSkipped, true);
    assert.equal(result.pruned.removedBlobs, 0);
    assert.match(result.retentionWarning, /could not be read cleanly/);
    assert.equal(fs.existsSync(blob), true);
    assert.equal(fs.readFileSync(manifest, 'utf8'), '{');
    assert.equal((await diff(result.snapshot.id, target, opts)).files[0].status, 'identical');
  });

  test(`${label} restore reports the rollback snapshot when it cannot replace a live file`, async t => {
    const { opts, target, snapshot } = fixture(t);
    fs.writeFileSync(target, 'keep live');
    const observe = (to) => {
      if (path.dirname(to) === path.join(opts.backupDir, 'snapshots')) fs.writeFileSync(target, 'concurrent edit');
    };
    if (label === 'sync') {
      const rename = fs.renameSync;
      t.mock.method(fs, 'renameSync', (from, to) => { rename(from, to); observe(to); });
    } else {
      const rename = fs.promises.rename;
      t.mock.method(fs.promises, 'rename', async (from, to) => { await rename(from, to); observe(to); });
    }
    const failed = await restore(snapshot.id, opts);
    assert.equal(failed.code, 'ECONFLICT');
    assert.equal(failed.failedPath, target);
    assert.deepEqual(failed.restored, []);
    assert.equal(fs.readFileSync(target, 'utf8'), 'concurrent edit');
    assert.deepEqual(fs.readdirSync(opts.homeDir), [path.basename(target)]);
    const rollback = await diff(failed.preRestoreSnapshotId, target, opts);
    assert.equal(rollback.files[0].status, 'modified');
    assert.ok(rollback.files[0].diff.ops.some(op => op.type === 'delete' && op.text === 'keep live'));
  });
}

test('cancelled backup operations preserve the existing snapshot and live file', async t => {
  const { opts, target, snapshot, manifest } = fixture(t);
  const signal = AbortSignal.abort();
  const cancelled = { ...opts, signal };
  fs.writeFileSync(target, 'keep live');
  for (const result of [
    await createBackupSnapshotAsync({ ...cancelled, targets: [target] }),
    await listBackupSnapshotsAsync(cancelled),
    await getBackupSnapshotAsync(snapshot.id, cancelled),
    await diffBackupSnapshotAsync(snapshot.id, target, cancelled),
    await restoreBackupSnapshotAsync(snapshot.id, cancelled),
  ]) assert.equal(result.code, 'EABORTED');
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep live');
  assert.deepEqual(fs.readdirSync(path.dirname(manifest)), [path.basename(manifest)]);
});

test('restore rechecks live bytes after staging the replacement', t => {
  const { opts, target, snapshot } = fixture(t);
  const bytes = Buffer.from('concurrent edit');
  const entry = snapshot.entries[0];
  const request = { ...inspectRestorePath(opts.homeDir, target), limit: MAX_FILE_BYTES,
    expectedHash: entry.sha256, sha256: createHash('sha256').update(bytes).digest('hex'), mode: 0o600 };
  const cwd = process.cwd();
  const open = fs.openSync;
  process.chdir(request.anchor.path);
  try {
    t.mock.method(fs, 'openSync', (name, ...args) => {
      const fd = open(name, ...args);
      if (path.basename(name).startsWith('.hm-tmp.')) fs.writeFileSync(target, 'live edit');
      return fd;
    });
    assert.throws(() => applyRestore(request, bytes), { code: 'ECONFLICT' });
    assert.equal(fs.readFileSync(target, 'utf8'), 'live edit');
    assert.deepEqual(fs.readdirSync(opts.homeDir), [path.basename(target)]);
  } finally {
    process.chdir(cwd);
  }
});
});

describe('backup-restore-symlink-708', () => {
const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-restore-')));
  t.after(() => rmTemp(base));
  const homeDir = path.join(base, 'home');
  const copy = path.join(homeDir, '.claude', 'skills', 'example');
  const canonical = path.join(homeDir, '.agents', 'skills', 'example');
  for (const dir of [copy, canonical]) fs.mkdirSync(dir, { recursive: true });
  const opts = { homeDir, configDir: path.join(base, 'config'), backupDir: path.join(base, 'store') };
  return { base, opts, copy, canonical };
}

function snapshot(opts, targets) {
  const result = createBackupSnapshot({ ...opts, targets });
  assert.equal(result.ok, true, result.error);
  assert.ok(result.snapshot.entries.length);
  return result.snapshot;
}

function cliRestore(id, opts, human = false) {
  const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const args = [bin, 'backup', 'restore', id, opts.dryRun ? '--dry-run' : '--yes'];
  if (!human) args.push('--json');
  const result = spawnSync(process.execPath, args, {
    shell: false, encoding: 'utf8', timeout: 20_000,
    env: {
      ...process.env, HOME: opts.homeDir, USERPROFILE: opts.homeDir,
      HM_CONFIG_DIR: opts.configDir, HM_BACKUP_DIR: opts.backupDir,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return human ? result.stdout : JSON.parse(result.stdout);
}

for (const [label, restore] of [
  ['sync', restoreBackupSnapshot], ['async', restoreBackupSnapshotAsync], ['CLI', cliRestore],
]) {
  test(`#708 seed 300 (${label}): restore the older skill after deduplication`, async t => {
    const { opts, copy, canonical } = fixture(t);
    const skill = 'SKILL.md';
    const guide = path.join('references', 'guide.md');
    const canonicalOnly = 'new.md';
    fs.mkdirSync(path.join(copy, 'references'));
    fs.writeFileSync(path.join(copy, skill), '4.7.5', { mode: 0o600 });
    fs.writeFileSync(path.join(copy, guide), 'older guide', { mode: 0o600 });
    fs.writeFileSync(path.join(canonical, skill), '4.7.6');
    fs.writeFileSync(path.join(canonical, canonicalOnly), 'newer guide');
    const saved = snapshot(opts, [copy, canonical]);
    fs.rmSync(copy, { recursive: true });
    fs.symlinkSync(canonical, copy, directoryLink);
    const before = fs.statSync(path.join(canonical, skill), { bigint: true });

    const preview = await restore(saved.id, { ...opts, dryRun: true });
    assert.equal(preview.ok, true, preview.error);
    assert.equal(preview.preRestoreSnapshotId, null);
    assert.deepEqual([...new Set(preview.restored.map(e => e.detachLink).filter(Boolean))], [copy]);
    assert.ok(fs.lstatSync(copy).isSymbolicLink());
    if (label === 'CLI') {
      const human = cliRestore(saved.id, { ...opts, dryRun: true }, true);
      assert.ok(human.includes('[detach link] ' + copy));
    }
    const result = await restore(saved.id, opts);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.restored.length, 4);
    assert.ok(fs.lstatSync(copy).isDirectory());
    assert.equal(fs.readFileSync(path.join(copy, skill), 'utf8'), '4.7.5');
    assert.equal(fs.readFileSync(path.join(copy, guide), 'utf8'), 'older guide');
    assert.equal(fs.existsSync(path.join(copy, canonicalOnly)), false);
    assert.deepEqual(fs.readdirSync(canonical).sort(), [skill, canonicalOnly].sort());
    assert.equal(fs.readFileSync(path.join(canonical, skill), 'utf8'), '4.7.6');
    assert.equal(fs.readFileSync(path.join(canonical, canonicalOnly), 'utf8'), 'newer guide');
    const after = fs.statSync(path.join(canonical, skill), { bigint: true });
    assert.deepEqual([after.ino, after.mtimeNs, after.mode], [before.ino, before.mtimeNs, before.mode]);
    const rollback = getBackupSnapshot(result.preRestoreSnapshotId, opts);
    assert.deepEqual(rollback.snapshot.entries.filter(e => e.kind === 'symlink').map(e => e.path), [copy]);
    assert.deepEqual(rollback.snapshot.entries.filter(e => e.kind === 'file').map(e => e.path).sort(),
      [path.join(canonical, skill), path.join(canonical, canonicalOnly)].sort());
    // Never hide the restored directory or any user edits during recovery.
    const blocked = await restoreBackupSnapshotAsync(result.preRestoreSnapshotId, opts);
    assert.equal(blocked.code, 'ECONFLICT');
    fs.renameSync(copy, path.join(opts.homeDir, 'saved-copy'));
    const recovered = await restore(result.preRestoreSnapshotId, opts);
    assert.equal(recovered.ok, true, recovered.error);
    assert.ok(fs.lstatSync(copy).isSymbolicLink());
    assert.equal(fs.realpathSync(copy), fs.realpathSync(canonical));
  });
}

for (const [label, restore] of [['sync', restoreBackupSnapshot], ['async', restoreBackupSnapshotAsync]]) {
  test(`#708 ${label}: replace a leaf junction or symlink, including a dangling link`, async t => {
    const { opts, base, copy } = fixture(t);
    const file = path.join(copy, 'SKILL.md');
    fs.writeFileSync(file, 'snapshot', { mode: 0o600 });
    const { id } = snapshot(opts, [file]);
    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'sentinel'), 'preserve');
    const missing = path.join(base, 'missing');
    for (const target of [outside, missing]) {
      if (target === missing) fs.mkdirSync(missing);
      fs.unlinkSync(file);
      fs.symlinkSync(target, file, directoryLink);
      if (target === missing) fs.rmdirSync(missing);
      const raw = fs.readlinkSync(file);
      const result = await restore(id, opts);
      assert.equal(result.ok, true, result.error);
      assert.equal(result.restored[0].action, 'overwrite');
      const recovery = getBackupSnapshot(result.preRestoreSnapshotId, opts);
      assert.deepEqual(recovery.snapshot.entries.map(e => [e.kind, e.symlinkTarget]), [['symlink', raw]]);
      assert.equal(fs.readFileSync(file, 'utf8'), 'snapshot');
      assert.equal(fs.readFileSync(path.join(outside, 'sentinel'), 'utf8'), 'preserve');
      assert.ok(fs.lstatSync(file).isFile());
      assert.equal(fs.existsSync(path.join(base, 'missing')), false);
      if (target === missing) {
        fs.unlinkSync(file);
        const recovered = await restore(result.preRestoreSnapshotId, opts);
        assert.equal(recovered.ok, true, recovered.error);
        assert.ok(fs.lstatSync(file).isSymbolicLink());
        assert.equal(fs.readlinkSync(file), raw);
      }
    }
  });

  test(`#708 ${label}: corrupt snapshot leaves an ancestor link intact`, async t => {
    const { opts, copy, canonical } = fixture(t);
    const file = path.join(copy, 'SKILL.md');
    fs.writeFileSync(file, 'snapshot');
    const saved = snapshot(opts, [file]);
    fs.rmSync(copy, { recursive: true });
    fs.symlinkSync(canonical, copy, directoryLink);
    fs.unlinkSync(path.join(opts.backupDir, 'blobs', saved.entries[0].sha256 + '.gz'));
    const result = await restore(saved.id, opts);
    assert.equal(result.code, 'ECORRUPT');
    assert.ok(fs.lstatSync(copy).isSymbolicLink());
    assert.deepEqual(fs.readdirSync(canonical), []);
  });
}

test('#708 preparation refuses an ancestor link that appeared after preflight', t => {
  const { opts, copy, canonical } = fixture(t);
  const file = path.join(copy, 'nested', 'SKILL.md');
  const item = { root: opts.homeDir, path: file, ...inspectRestorePath(opts.homeDir, file) };
  fs.rmdirSync(copy);
  fs.symlinkSync(canonical, copy, directoryLink);
  assert.throws(() => runRestoreWorker(item, Buffer.from("snapshot")), { code: 'ECONFLICT' });
  assert.ok(fs.lstatSync(copy).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(canonical), []);
});

test('#708 targeted restore keeps the configured home alias and detaches an outside ancestor', async t => {
  const { base, opts, copy } = fixture(t);
  const homeAlias = path.join(base, 'alias');
  fs.symlinkSync(opts.homeDir, homeAlias, directoryLink);
  const aliasOpts = { ...opts, homeDir: homeAlias };
  const aliasCopy = path.join(homeAlias, path.relative(opts.homeDir, copy));
  const target = path.join(aliasCopy, 'SKILL.md');
  const other = path.join(aliasCopy, 'other.md');
  fs.writeFileSync(target, 'older');
  fs.writeFileSync(other, 'unselected');
  const saved = snapshot(aliasOpts, [target, other]);
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'SKILL.md'), 'newer');
  fs.rmSync(copy, { recursive: true });
  fs.symlinkSync(outside, copy, directoryLink);
  const result = await restoreBackupSnapshotAsync(saved.id, { ...aliasOpts, targetPath: target });
  assert.equal(result.ok, true, result.error);
  assert.ok(fs.lstatSync(homeAlias).isSymbolicLink());
  assert.ok(fs.lstatSync(copy).isDirectory());
  assert.deepEqual(fs.readdirSync(copy), ['SKILL.md']);
  assert.equal(fs.readFileSync(target, 'utf8'), 'older');
  assert.equal(fs.readFileSync(path.join(outside, 'SKILL.md'), 'utf8'), 'newer');
});

test('#708 a failed leaf publication puts the original link back', t => {
  const { opts, copy, canonical } = fixture(t);
  const file = path.join(copy, 'SKILL.md');
  fs.symlinkSync(canonical, file, directoryLink);
  const request = { ...inspectRestorePath(opts.homeDir, file), mode: 0o600 };
  const savedCwd = process.cwd();
  process.chdir(request.anchor.path);
  try {
    t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }); });
    assert.throws(() => applyRestore(request, Buffer.from('snapshot')), { code: 'ENOTSUP' });
    assert.ok(fs.lstatSync(file).isSymbolicLink());
    assert.equal(fs.realpathSync(file), canonical);
    assert.deepEqual(fs.readdirSync(copy), ['SKILL.md']);
  } finally {
    process.chdir(savedCwd);
  }
});

test('#657 a writer that replaced the link keeps its file at the destination', t => {
  const { opts, copy, canonical } = fixture(t);
  const file = path.join(copy, 'SKILL.md');
  fs.symlinkSync(canonical, file, directoryLink);
  const request = { ...inspectRestorePath(opts.homeDir, file), mode: 0o600 };
  const savedCwd = process.cwd();
  process.chdir(request.anchor.path);
  try {
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(to) === 'original') {
        fs.unlinkSync(from);
        fs.writeFileSync(from, 'writer');
      }
      return rename(from, to);
    });
    assert.throws(() => applyRestore(request, Buffer.from('snapshot')), { code: 'ECONFLICT' });
    assert.equal(fs.readFileSync(file, 'utf8'), 'writer');
    assert.ok(fs.lstatSync(file).isFile());
    assert.deepEqual(fs.readdirSync(copy).filter(name => !name.startsWith('.hm-write')), ['SKILL.md']);
  } finally {
    process.chdir(savedCwd);
  }
});

test('#708 detachment checks the parent identity as well as the link', t => {
  const { opts, base, copy, canonical } = fixture(t);
  const link = path.join(copy, 'link');
  fs.symlinkSync(canonical, link, directoryLink);
  const item = { root: opts.homeDir, path: link, ...inspectRestorePath(opts.homeDir, link) };
  const moved = path.join(base, 'moved');
  fs.renameSync(copy, moved);
  fs.mkdirSync(copy);
  fs.renameSync(path.join(moved, 'link'), link);
  assert.throws(() => runRestoreWorker(item, Buffer.from("snapshot")), { code: 'ECONFLICT' });
  assert.ok(fs.lstatSync(link).isSymbolicLink());
});

test('#708 two spellings of one directory link detach it once', t => {
  const { opts, base, copy, canonical } = fixture(t);
  const alias = path.join(base, 'alias');
  fs.symlinkSync(opts.homeDir, alias, directoryLink);
  const aliased = { ...opts, homeDir: alias };
  const first = path.join(copy, 'first');
  const second = path.join(alias, path.relative(opts.homeDir, copy), 'second');
  fs.writeFileSync(first, 'first');
  fs.writeFileSync(second, 'second');
  const saved = snapshot(aliased, [first, second]);
  fs.rmSync(copy, { recursive: true });
  fs.symlinkSync(canonical, copy, directoryLink);
  const result = restoreBackupSnapshot(saved.id, aliased);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(fs.readdirSync(copy).sort(), ['first', 'second']);
  assert.deepEqual(fs.readdirSync(canonical), []);
  const rollback = getBackupSnapshot(result.preRestoreSnapshotId, aliased);
  assert.equal(rollback.snapshot.entries.length, 1);
});

test('#708 refuse to detach a link on the path to the backup store through a home alias', t => {
  const { opts, base, copy, canonical } = fixture(t);
  const alias = path.join(base, 'alias');
  fs.symlinkSync(opts.homeDir, alias, directoryLink);
  const backupDir = path.join(alias, path.relative(opts.homeDir, copy), 'state', 'backups');
  const aliased = { ...opts, homeDir: alias, backupDir };
  const file = path.join(copy, 'SKILL.md');
  fs.writeFileSync(file, 'old');
  const saved = snapshot(aliased, [file]);
  fs.renameSync(path.join(copy, 'state'), path.join(canonical, 'state'));
  fs.rmSync(copy, { recursive: true });
  fs.symlinkSync(canonical, copy, directoryLink);
  const result = restoreBackupSnapshot(saved.id, aliased);
  assert.equal(result.code, 'EACCES');
  assert.ok(fs.lstatSync(copy).isSymbolicLink());
  assert.match(result.error, /ancestor of the backup store/);
  assert.ok(getBackupSnapshot(saved.id, aliased).ok);
});

test('#708 unrepresentable link text leaves the original link intact', {
  skip: process.platform === 'win32',
}, t => {
  const { opts, copy } = fixture(t);
  const file = path.join(copy, 'SKILL.md');
  fs.writeFileSync(file, 'old');
  const saved = snapshot(opts, [file]);
  fs.unlinkSync(file);
  const raw = Buffer.from([0xff]);
  fs.symlinkSync(raw, file);
  assert.equal(restoreBackupSnapshot(saved.id, opts).code, 'ENOTSUP');
  assert.deepEqual(fs.readlinkSync(file, { encoding: 'buffer' }), raw);
});
});

describe('backup-time-machine-646', () => {
// Issue #646: Time Machine Backup Explorer tests
// Covers: read-only catalog layer, O(N) SHA-256 diffSnapshots, pathHistory, readSnapshotFile,
// shell startup profiles & secret masking, CLI parity (diff/log/show --changed/restore --exact),
// MCP parity (hm_backup_log + hm_backup_diff against), and 3-pane Time Machine TUI render & keypresses.



const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// Synthetic test secrets assembled at runtime so gitleaks never flags static fixtures.
const FAKE_OPENAI_KEY = ['sk', 'proj', 'tm646' + 'A'.repeat(24)].join('-');
const FAKE_GH_TOKEN = ['ghp', 'tm646' + 'b'.repeat(24)].join('_');
const FAKE_OPAQUE_SECRET = ['opaque', 'shell', 'cred', '9876543210'].join('_');

function writeFileEnsure(filePath, content) {
  return writeSharedFileEnsure(filePath, content);
}

function createSandbox(t) {
  return createSharedSandbox(t, 'hm-646-');
}

function runCli(args, sb) {
  return runSharedHm(args, { env: sb.env, cwd: REPO_ROOT });
}

// ───────────────────── 1. Catalog Layer: diffSnapshots, pathHistory, readSnapshotFile ─────────────────────

test('#646 catalog: O(N) diffSnapshots classifies added/removed/modified/symlink-changed/identical and gunzips only changed blobs', (t) => {
  const sb = createSandbox(t);
  const unchangedFile = writeFileEnsure(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# Unchanged Rule\n');
  const modFile = writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{"model":"sonnet"}\n');
  const removedFile = writeFileEnsure(path.join(sb.homeDir, '.codex', 'config.toml'), 'model = "o3"\n');

  const s1 = createBackupSnapshot({
    ...sb.opts,
    trigger: 'manual',
    note: 'snap 1',
    targets: [unchangedFile, modFile, removedFile],
  });
  assert.equal(s1.ok, true);

  // Modify one, remove one, add one, keep one identical
  fs.writeFileSync(modFile, '{"model":"opus"}\n', 'utf8');
  const addedFile = writeFileEnsure(path.join(sb.homeDir, '.gemini', 'GEMINI.md'), '# Gemini Rule\n');
  const s2 = createBackupSnapshot({
    ...sb.opts,
    trigger: 'manual',
    note: 'snap 2',
    targets: [unchangedFile, modFile, addedFile],
  });
  assert.equal(s2.ok, true);

  // Spy on blob reads to prove unchanged blob is NEVER gunzipped
  const readHashes = [];
  const diffRes = diffSnapshots(s1.snapshot.id, s2.snapshot.id, {
    ...sb.opts,
    _readBlob: (storeDir, sha, maxBytes) => {
      readHashes.push(sha);
      return backupMod.readAndVerifyBlob(storeDir, sha, maxBytes);
    },
  });
  assert.equal(diffRes.ok, true);
  assert.equal(diffRes.summary.added, 1);
  assert.equal(diffRes.summary.removed, 1);
  assert.equal(diffRes.summary.modified, 1);
  assert.equal(diffRes.summary.identical, 1);

  const unchangedEntry = s1.snapshot.entries.find((e) => e.path === unchangedFile);
  assert.equal(readHashes.includes(unchangedEntry.sha256), false, 'Unchanged blob must NEVER be gunzipped');
  // 2 reads for modified (before + after), 1 for added, 1 for removed = 4 total (NOT 6!)
  assert.equal(diffRes.blobReads, 4);

  // Stat-only mode (`includeDiff: false`) performs ZERO blob reads
  const statRes = diffSnapshots(s1.snapshot.id, s2.snapshot.id, { ...sb.opts, includeDiff: false });
  assert.equal(statRes.ok, true);
  assert.equal(statRes.blobReads, 0);

  // Symlink-changed detection on pure v1 manifests (no category/pinned fields)
  const v1A = {
    id: '20260101T000000Z-aaaa1111',
    entries: [
      { path: '/home/u/.claude/link.md', kind: 'symlink', symlinkTarget: '/home/u/.agents/a.md' },
      { path: '/home/u/.claude/same.md', kind: 'symlink', symlinkTarget: '/home/u/.agents/same.md' },
    ],
  };
  const v1B = {
    id: '20260102T000000Z-bbbb2222',
    entries: [
      { path: '/home/u/.claude/link.md', kind: 'symlink', symlinkTarget: '/home/u/.agents/b.md' },
      { path: '/home/u/.claude/same.md', kind: 'symlink', symlinkTarget: '/home/u/.agents/same.md' },
    ],
  };
  const symJoin = diffSnapshotManifests(v1A, v1B, { isWin: false });
  assert.equal(symJoin.summary.symlinkChanged, 1);
  assert.equal(symJoin.summary.identical, 1);
});

test('#646 catalog: pathHistory skips unchanged snapshots and readSnapshotFile verifies SHA-256 hash', async (t) => {
  const sb = createSandbox(t);
  const cfg = writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{"v":1}\n');
  const other = writeFileEnsure(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), 'rule 1\n');

  const s1 = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'v1', targets: [cfg, other] });
  fs.writeFileSync(other, 'rule 2\n', 'utf8'); // cfg unchanged in s2!
  const s2 = createBackupSnapshot({ ...sb.opts, trigger: 'auto:periodic', note: 'other only', targets: [cfg, other] });
  // Targeted pre-restore snapshot omitting cfg must NOT emit phantom removed/added revisions (#646 review)
  const sPre = createBackupSnapshot({ ...sb.opts, trigger: 'pre-restore', note: 'partial pre-restore', targets: [other] });
  fs.writeFileSync(cfg, '{"v":2}\n', 'utf8'); // cfg modified in s3
  const s3 = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'v2', targets: [cfg, other] });
  // Real full snapshot after deleting cfg genuinely establishes removal in s4
  fs.unlinkSync(cfg);
  const s4 = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'removed cfg' });

  assert.ok(s1.ok && s2.ok && sPre.ok && s3.ok && s4.ok);

  const hist = pathHistory('settings.json', sb.opts);
  assert.equal(hist.ok, true);
  assert.equal(hist.totalRevisions, 3, 'Unchanged snapshot s2 and partial pre-restore snapshot must be skipped');
  assert.deepEqual(
    hist.revisions.map((r) => [r.snapshotId, r.status]),
    [
      [s4.snapshot.id, 'removed'],
      [s3.snapshot.id, 'modified'],
      [s1.snapshot.id, 'added'],
    ]
  );

  const histAsync = await pathHistoryAsync('settings.json', { ...sb.opts, order: 'asc' });
  assert.equal(histAsync.ok, true);
  assert.equal(histAsync.revisions[0].snapshotId, s1.snapshot.id);

  // readSnapshotFile & readSnapshotFileAsync verify SHA-256 and never create a lock file
  const rf = readSnapshotFile(s3.snapshot.id, 'settings.json', sb.opts);
  assert.equal(rf.ok, true);
  assert.equal(rf.text, '{"v":2}\n');
  assert.equal(rf.category, 'harness-config');
  assert.equal(rf.harness, 'claude');

  const rfAsync = await readSnapshotFileAsync('HEAD~1', 'settings.json', sb.opts);
  assert.equal(rfAsync.ok, true);
  assert.equal(rfAsync.snapshotId, s3.snapshot.id);
  assert.equal(fs.existsSync(path.join(sb.backupDir, '.backup.lock')), false, 'Catalog reads must remain lockless');

  // Corrupt blob triggers hash verification failure
  const blobPath = path.join(getBackupStoreDir(sb.opts), 'blobs', `${rf.sha256}.gz`);
  const origBlob = fs.readFileSync(blobPath);
  fs.writeFileSync(blobPath, Buffer.from('corrupt-bytes'));
  const badRead = readSnapshotFile(s3.snapshot.id, 'settings.json', sb.opts);
  assert.equal(badRead.ok, false);
  assert.equal(badRead.code, 'ECORRUPT');
  fs.writeFileSync(blobPath, origBlob);
});

// ───────────────────── 2. Shell Startup Profiles (Owner Scope Addition) ─────────────────────

test('#646 shell-profiles: first-class category, $PROFILE/~/.zshrc history, export/$env: secret masking, and drift', async (t) => {
  const sb = createSandbox(t);
  const zshrc = writeFileEnsure(
    path.join(sb.homeDir, '.zshrc'),
    `export PATH="$HOME/.local/bin:$PATH"\nexport OPENAI_API_KEY="${FAKE_OPENAI_KEY}"\nexport MY_CUSTOM_TOKEN="${FAKE_OPAQUE_SECRET}"\n`
  );
  const psProfile = writeFileEnsure(
    path.join(sb.homeDir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
    `$env:GH_TOKEN = "${FAKE_GH_TOKEN}"\n$env:PROMPT_STYLE = "compact"\n`
  );

  assert.equal(isShellProfilePath(zshrc), true);
  assert.equal(isShellProfilePath(psProfile), true);
  assert.equal(classifyBackupEntryCategory({ path: zshrc }), 'shell-profile');
  assert.equal(classifyBackupEntryCategory({ path: psProfile }), 'shell-profile');
  assert.equal(inferEntryHarness(zshrc), 'shell');

  const s1 = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'shell v1', targets: [zshrc, psProfile] });
  assert.equal(s1.ok, true);

  fs.writeFileSync(
    zshrc,
    `export PATH="$HOME/.local/bin:$PATH"\nexport EDITOR="nvim"\nexport OPENAI_API_KEY="${FAKE_OPENAI_KEY}"\nexport MY_CUSTOM_TOKEN="${FAKE_OPAQUE_SECRET}_v2"\n`,
    'utf8'
  );
  fs.writeFileSync(
    psProfile,
    `$env:GH_TOKEN = "${FAKE_GH_TOKEN}"\n$env:PROMPT_STYLE = "full"\n`,
    'utf8'
  );
  const s2 = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'shell v2', targets: [zshrc, psProfile] });
  assert.equal(s2.ok, true);

  // Snapshot-to-snapshot diff MUST mask shell export and PowerShell $env: secrets!
  const diffRes = await diffSnapshotsAsync(s1.snapshot.id, s2.snapshot.id, sb.opts);
  assert.equal(diffRes.ok, true);
  const allDiffText = diffRes.files.flatMap((f) => f.unifiedLines).join('\n');
  assert.equal(allDiffText.includes(FAKE_OPENAI_KEY), false, 'OPENAI_API_KEY must be masked');
  assert.equal(allDiffText.includes(FAKE_OPAQUE_SECRET), false, 'MY_CUSTOM_TOKEN must be masked');
  assert.equal(allDiffText.includes(FAKE_GH_TOKEN), false, '$env:GH_TOKEN must be masked');
  assert.match(allDiffText, /EDITOR="nvim"/);
  assert.match(allDiffText, /PROMPT_STYLE/);

  // Per-file history works with `~/.zshrc` AND `$PROFILE`!
  const zshHist = pathHistory('~/.zshrc', sb.opts);
  assert.equal(zshHist.ok, true);
  assert.equal(zshHist.totalRevisions, 2);
  assert.equal(zshHist.revisions[0].category, 'shell-profile');

  const psHist = pathHistory('$PROFILE', sb.opts);
  assert.equal(psHist.ok, true);
  assert.equal(psHist.totalRevisions, 2);
  assert.equal(psHist.revisions[0].category, 'shell-profile');

  // Drift indicator reflects live state (`in-sync`, `changed`, `missing`)
  const entry2 = s2.snapshot.entries.find((e) => e.path === zshrc);
  assert.equal(computeEntryLiveDrift(entry2, sb.opts), 'in-sync');
  fs.appendFileSync(zshrc, '\n# local drift\n', 'utf8');
  assert.equal(computeEntryLiveDrift(entry2, sb.opts), 'changed');
  fs.unlinkSync(zshrc);
  assert.equal(computeEntryLiveDrift(entry2, sb.opts), 'missing');

  // Single-file restore brings shell profile back cleanly
  const restoreRes = restoreBackupSnapshot(s2.snapshot.id, { ...sb.opts, targetPath: zshrc });
  assert.equal(restoreRes.ok, true);
  assert.equal(computeEntryLiveDrift(entry2, sb.opts), 'in-sync');

  // Cross-platform Windows path resolution (case-insensitive)
  const winEntries = [
    { path: 'C:\\Users\\Dev\\Documents\\PowerShell\\Microsoft.PowerShell_profile.ps1', category: 'shell-profile' },
  ];
  const winPs = resolvePathSelector('$PROFILE', winEntries, { homeDir: 'C:\\Users\\Dev', isWin: true });
  assert.equal(winPs.ok, true);
  assert.equal(winPs.entries.length, 1);
  const winExact = resolvePathSelector('c:\\users\\dev\\documents\\powershell\\microsoft.powershell_profile.ps1', winEntries, {
    homeDir: 'C:\\Users\\Dev',
    isWin: true,
  });
  assert.equal(winExact.ok, true);

  // Fish `set -gx` secret masking via redactBackupDiffText
  const fishMasked = redactBackupDiffText(`set -gx ANTHROPIC_API_KEY ${FAKE_OPENAI_KEY}\nset -gx EDITOR hx\n`, '/home/u/.config/fish/config.fish');
  assert.equal(fishMasked.includes(FAKE_OPENAI_KEY), false);
  assert.match(fishMasked, /EDITOR hx/);
});

// ───────────────────── 3. CLI Parity: diff, log, show --changed, restore --exact ─────────────────────

test('#646 cli: hm backup diff <A> <B> [--stat], hm backup log [path], hm backup show --changed', (t) => {
  const sb = createSandbox(t);
  const claudeCfg = writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{"model":"sonnet"}\n');
  const zshrc = writeFileEnsure(path.join(sb.homeDir, '.zshrc'), `export OPENAI_API_KEY="${FAKE_OPENAI_KEY}"\nalias ll='ls -la'\n`);
  const s1 = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'first', targets: [claudeCfg, zshrc] });
  assert.equal(s1.ok, true);

  fs.writeFileSync(claudeCfg, '{"model":"opus"}\n', 'utf8');
  fs.writeFileSync(zshrc, `export OPENAI_API_KEY="${FAKE_OPENAI_KEY}"\nalias ll='ls -lah'\n`, 'utf8');
  const s2 = createBackupSnapshot({ ...sb.opts, trigger: 'auto:update', note: 'second', targets: [claudeCfg, zshrc] });
  assert.equal(s2.ok, true);

  // hm backup diff <A> <B> --json and --stat (exits 1 when differences exist, 0 when identical)
  const diffJson = runCli(['backup', 'diff', s1.snapshot.id, s2.snapshot.id, '--json'], sb);
  assert.equal(diffJson.status, 1, diffJson.stderr);
  const diffPayload = JSON.parse(diffJson.stdout);
  assert.equal(diffPayload.mode, 'snapshot-to-snapshot');
  assert.equal(diffPayload.hasDifferences, true);
  assert.equal(diffPayload.summary.modified, 2);
  assert.equal(diffJson.stdout.includes(FAKE_OPENAI_KEY), false, 'CLI snapshot-to-snapshot diff must redact shell secrets');

  const diffSame = runCli(['backup', 'diff', s2.snapshot.id, s2.snapshot.id, '--json'], sb);
  assert.equal(diffSame.status, 0, diffSame.stderr);
  assert.equal(JSON.parse(diffSame.stdout).hasDifferences, false);

  const diffStat = runCli(['backup', 'diff', s1.snapshot.id, s2.snapshot.id, '--stat'], sb);
  assert.equal(diffStat.status, 1, diffStat.stderr);
  assert.match(diffStat.stdout, /Backup Diffstat/);
  assert.match(diffStat.stdout, /\[shell\]/);

  // hm backup diff <A> --live
  const diffLive = runCli(['backup', 'diff', s1.snapshot.id, '--live', '--json'], sb);
  assert.equal(diffLive.status, 1, diffLive.stderr);
  assert.equal(JSON.parse(diffLive.stdout).mode, 'snapshot-to-live');

  // hm backup show <id> --changed
  const showChanged = runCli(['backup', 'show', s2.snapshot.id, '--changed', '--json'], sb);
  assert.equal(showChanged.status, 0, showChanged.stderr);
  const showPayload = JSON.parse(showChanged.stdout);
  assert.equal(showPayload.changedOnly, true);
  assert.equal(showPayload.previousSnapshotId, s1.snapshot.id);
  assert.equal(showPayload.changedEntries.length, 2);

  // hm backup log (timeline + filters + per-file)
  const logTimeline = runCli(['backup', 'log', '--trigger', 'manual', '--limit', '5', '--json'], sb);
  assert.equal(logTimeline.status, 0, logTimeline.stderr);
  const logData = JSON.parse(logTimeline.stdout);
  assert.equal(logData.mode, 'timeline');
  assert.equal(logData.entries.length, 1);
  assert.equal(logData.entries[0].id, s1.snapshot.id);

  const logShell = runCli(['backup', 'log', '~/.zshrc', '--json'], sb);
  assert.equal(logShell.status, 0, logShell.stderr);
  const logShellData = JSON.parse(logShell.stdout);
  assert.equal(logShellData.mode, 'path');
  assert.equal(logShellData.revisions.length, 2);

  // hm backup diff HEAD~1 prev resolves `prev` relative to HEAD~1 (compares HEAD~1 vs HEAD~2, not itself)
  fs.writeFileSync(claudeCfg, '{"model":"haiku"}\n', 'utf8');
  const s3 = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'third', targets: [claudeCfg, zshrc] });
  assert.equal(s3.ok, true);
  const diffRelPrev = runCli(['backup', 'diff', 'HEAD~1', 'prev', '--json'], sb);
  assert.equal(diffRelPrev.status, 1, diffRelPrev.stderr);
  const relPayload = JSON.parse(diffRelPrev.stdout);
  assert.equal(relPayload.fromSnapshotId, s2.snapshot.id);
  assert.equal(relPayload.toSnapshotId, s1.snapshot.id);

  // Misplaced flags rejected with exit 2
  assert.equal(runCli(['backup', 'list', '--stat'], sb).status, 2);
  assert.equal(runCli(['backup', 'show', s1.snapshot.id, '--exact'], sb).status, 2);
  assert.equal(runCli(['backup', 'diff', s1.snapshot.id, '--changed'], sb).status, 2);
  assert.equal(runCli(['backup', 'create', '--harness', 'claude'], sb).status, 2);
});

test('#646 cli & core: hm backup restore <ref> --exact removes post-snapshot files inside captured groups after pre-restore capture', (t) => {
  const sb = createSandbox(t);
  const hooksDir = path.join(sb.homeDir, '.claude', 'hooks');
  const hook1 = writeFileEnsure(path.join(hooksDir, 'keep.sh'), '#!/bin/sh\necho keep\n');
  const outsideFile = writeFileEnsure(path.join(sb.homeDir, 'notes.txt'), 'user personal note\n');

  // Full directory capture records `capturedDirs: [hooksDir]`
  const s1 = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'before extra hook', targets: [hooksDir] });
  assert.equal(s1.ok, true);
  assert.ok(Array.isArray(s1.snapshot.capturedDirs) && s1.snapshot.capturedDirs.includes(hooksDir));

  // Add a file inside the captured hooks directory group AFTER snapshot s1
  const addedHook = writeFileEnsure(path.join(hooksDir, 'added-later.sh'), '#!/bin/sh\necho extra\n');
  fs.writeFileSync(hook1, '#!/bin/sh\necho modified\n', 'utf8');

  // Dry-run previews the extra removal without touching disk
  const dry = runCli(['backup', 'restore', s1.snapshot.id, '--exact', '--dry-run', '--json'], sb);
  assert.equal(dry.status, 0, dry.stderr);
  const dryJson = JSON.parse(dry.stdout);
  assert.equal(dryJson.removed.length, 1);
  assert.equal(dryJson.removed[0].path, addedHook);
  assert.equal(fs.existsSync(addedHook), true, 'Dry run must not delete files');

  // Live --exact restore removes addedHook AFTER capturing it into pre-restore snapshot, and leaves outsideFile intact
  const live = runCli(['backup', 'restore', s1.snapshot.id, '--exact', '--yes', '--json'], sb);
  assert.equal(live.status, 0, live.stderr);
  const liveJson = JSON.parse(live.stdout);
  assert.equal(liveJson.ok, true);
  assert.ok(liveJson.preRestoreSnapshotId, 'Must create pre-restore safety snapshot');
  assert.equal(liveJson.removed.length, 1);
  assert.equal(fs.existsSync(addedHook), false, 'Extra file in captured group must be removed');
  assert.equal(fs.readFileSync(hook1, 'utf8'), '#!/bin/sh\necho keep\n');
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'user personal note\n', 'Files outside captured groups must remain untouched');

  // Prove the removed extra file was safely captured in the pre-restore snapshot!
  const preSnap = getBackupSnapshot(liveJson.preRestoreSnapshotId, sb.opts);
  assert.equal(preSnap.ok, true);
  assert.ok(
    preSnap.snapshot.entries.some((e) => e.path === addedHook),
    'Removed extra file MUST be preserved in pre-restore safety snapshot'
  );
  const recovered = readSnapshotFile(liveJson.preRestoreSnapshotId, addedHook, sb.opts);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.text, '#!/bin/sh\necho extra\n');

  // Targeted single-file snapshot has NO capturedDirs and MUST NEVER delete sibling files under --exact!
  const siblingHook = writeFileEnsure(path.join(hooksDir, 'preexisting-sibling.sh'), '#!/bin/sh\necho sibling\n');
  const singleSnap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'single file only', targets: [hook1] });
  assert.equal(singleSnap.ok, true);
  const singleExact = restoreBackupSnapshot(singleSnap.snapshot.id, { ...sb.opts, exact: true });
  assert.equal(singleExact.ok, true);
  assert.equal(fs.existsSync(siblingHook), true, 'Targeted single-file snapshot must never delete uncaptured siblings');

  // Atomic claim-then-verify preserves concurrently edited files on ECONFLICT (no TOCTOU data loss)
  const conflictFile = writeFileEnsure(path.join(hooksDir, 'edited-concurrently.sh'), 'new unsaved edit\n');
  const wrongPreHash = new Map([[conflictFile, '0'.repeat(64)]]);
  const conflictRes = commitExactRestoreRemovals([{ path: conflictFile, sizeBytes: 17, action: 'remove-extra' }], {
    preCapturedHashByPath: wrongPreHash,
    allowedRoots: [sb.homeDir],
    storeDir: sb.backupDir,
    classifyPathExclusion: () => null,
    exactFsKey: (p) => p,
  });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(conflictFile, 'utf8'), 'new unsaved edit\n', 'Concurrent edit must be preserved on conflict');

  // Incomplete walk (> max depth) refuses exact restore before modifying live files
  let deepDir = path.join(hooksDir, 'd0');
  for (let i = 1; i <= 12; i++) deepDir = path.join(deepDir, `d${i}`);
  writeFileEnsure(path.join(deepDir, 'deep.sh'), 'deep\n');
  const deepPlan = planExactRestoreRemovals(s1.snapshot, {
    opts: { exact: true },
    allowedRoots: [sb.homeDir],
    storeDir: sb.backupDir,
    snapshotEntryKeys: new Set(s1.snapshot.entries.map((e) => e.path)),
    classifyPathExclusion: () => null,
    exactFsKey: (p) => p,
  });
  assert.equal(deepPlan.ok, false);
  assert.equal(deepPlan.code, 'EINCOMPLETE');

  // Directory with `exceeds-dir-cap` skip must NEVER receive capturedDirs deletion authority (#646 R2)
  const capDirs = computeCompleteCapturedDirs(
    [{ path: hook1, groupDir: hooksDir }],
    [{ path: path.join(hooksDir, 'huge.sh'), reason: 'exceeds-dir-cap' }],
    false,
    (p) => p
  );
  assert.deepEqual(capDirs, []);

  // Drift guard refuses UNC paths, paths outside allowed roots, and symlink replacements (#646 R2/R3)
  assert.equal(computeEntryLiveDrift({ path: '\\\\server\\share\\file.json', kind: 'file', sha256: 'a'.repeat(64) }, sb.opts), 'unknown');
  const outsideRootFile = writeFileEnsure(path.join(sb.root, 'outside-root.json'), '{"x":1}\n');
  assert.equal(computeEntryLiveDrift({ path: outsideRootFile, kind: 'file', sha256: 'a'.repeat(64) }, sb.opts), 'unknown');

  // Home-relative selector `~/...` stays anchored to home and rejects project-local `.zshrc` (#646 R3)
  const projOnly = [{ path: path.join(sb.homeDir, 'proj', '.zshrc') }];
  assert.equal(resolvePathSelector('~/.zshrc', projOnly, { homeDir: sb.homeDir, isWin: false }).code, 'ENOENT');
});

// ───────────────────── 4. MCP Parity: hm_backup_log + hm_backup_diff(against) ─────────────────────

test('#646 mcp: hm_backup_log and hm_backup_diff(against) are read-only, lockless, and secret-redacted', async (t) => {
  const sb = createSandbox(t);
  const zshrc = writeFileEnsure(path.join(sb.homeDir, '.zshrc'), `export OPENAI_API_KEY="${FAKE_OPENAI_KEY}"\nexport MODE=a\n`);
  const s1 = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'mcp snap 1', targets: [zshrc] });
  fs.writeFileSync(zshrc, `export OPENAI_API_KEY="${FAKE_OPENAI_KEY}"\nexport MODE=b\n`, 'utf8');
  const s2 = createBackupSnapshot({ ...sb.opts, trigger: 'auto:update', note: 'mcp snap 2', targets: [zshrc] });
  assert.ok(s1.ok && s2.ok);

  const backupStub = {
    isValidSnapshotId: backupMod.isValidSnapshotId,
    getBackupStoreDir: () => backupMod.getBackupStoreDir(sb.opts),
    diffBackupSnapshotAsync: (id, p, o) => backupMod.diffBackupSnapshotAsync(id, p, { ...o, ...sb.opts }),
  };
  const modules = {
    backup: backupStub,
    platform: { getConfigDir: () => sb.configDir, getLegacyConfigDir: () => path.join(sb.root, 'none') },
  };
  const handlers = createDefaultToolHandlers({
    loadModule: async (key) => modules[key],
    loadConfig: () => ({ customHarnesses: [] }),
    getCwd: () => REPO_ROOT,
  });
  const server = createMcpServer({ toolHandlers: handlers, homeDir: sb.homeDir });

  // 1. hm_backup_log timeline mode
  const logResp = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'hm_backup_log', arguments: { limit: 10 } },
  });
  assert.equal(logResp.result.isError, false, JSON.stringify(logResp.result));
  assert.equal(logResp.result.structuredContent.mode, 'timeline');
  assert.equal(logResp.result.structuredContent.entries.length, 2);
  assert.equal(logResp.result.structuredContent.entries[0].hasShellProfileChanges, true);

  // 2. hm_backup_log per-file mode for .zshrc
  const pathLogResp = await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'hm_backup_log', arguments: { path: '.zshrc' } },
  });
  assert.equal(pathLogResp.result.isError, false, JSON.stringify(pathLogResp.result));
  assert.equal(pathLogResp.result.structuredContent.mode, 'path');
  assert.equal(pathLogResp.result.structuredContent.revisions.length, 2);

  // 3. hm_backup_diff with `against: 'prev'`
  const diffPrevResp = await server.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'hm_backup_diff', arguments: { id: s2.snapshot.id, against: 'prev' } },
  });
  assert.equal(diffPrevResp.result.isError, false, JSON.stringify(diffPrevResp.result));
  const diffBody = diffPrevResp.result.structuredContent;
  assert.equal(diffBody.mode, 'snapshot-to-snapshot');
  assert.equal(diffBody.fromSnapshotId, s1.snapshot.id);
  assert.equal(diffBody.toSnapshotId, s2.snapshot.id);
  const rawJson = JSON.stringify(diffPrevResp);
  assert.equal(rawJson.includes(FAKE_OPENAI_KEY), false, 'MCP snapshot-to-snapshot diff must redact shell secrets');
  assert.match(rawJson, /MODE=b/);

  // 4. Rejects traversal in `against`
  const badAgainst = await server.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'hm_backup_diff', arguments: { id: s2.snapshot.id, against: '../../etc/passwd' } },
  });
  assert.equal(badAgainst.result.isError, true);
  assert.equal(fs.existsSync(path.join(sb.backupDir, '.backup.lock')), false, 'MCP tools must be lockless');
});

// ───────────────────── 5. 3-Pane Time Machine TUI Render & Keypresses ─────────────────────

test('#646 tui: 3-pane Time Machine renders responsively at 80x24 and 120x30 with NO_COLOR, --ascii, themes, and full keybindings', async (t) => {
  const sb = createSandbox(t);
  const zshrc = writeFileEnsure(path.join(sb.homeDir, '.zshrc'), `export OPENAI_API_KEY="${FAKE_OPENAI_KEY}"\nexport THEME=v1\n`);
  const claudeCfg = writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{"model":"sonnet"}\n');

  const s1 = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'baseline', targets: [zshrc, claudeCfg] });
  fs.writeFileSync(zshrc, `export OPENAI_API_KEY="${FAKE_OPENAI_KEY}"\nexport THEME=v2\n`, 'utf8');
  const s2 = createBackupSnapshot({ ...sb.opts, trigger: 'auto:update', note: 'pre-op update', targets: [zshrc, claudeCfg] });
  fs.writeFileSync(claudeCfg, '{"model":"opus"}\n', 'utf8');
  const s3 = createBackupSnapshot({ ...sb.opts, trigger: 'auto:periodic', note: 'periodic', targets: [zshrc, claudeCfg] });
  assert.ok(s1.ok && s2.ok && s3.ok);
  setBackupSnapshotPinned(s1.snapshot.id, true, sb.opts);

  // Create live drift on .zshrc
  fs.writeFileSync(zshrc, `export OPENAI_API_KEY="${FAKE_OPENAI_KEY}"\nexport THEME=live-drift\n`, 'utf8');

  const listed = listBackupSnapshots(sb.opts);
  const syncLog = buildBackupLog({ ...sb.opts, harness: 'shell' });
  assert.equal(syncLog.ok, true);
  assert.equal(syncLog.entries.length >= 2, true);
  const logRes = await buildBackupLogAsync(sb.opts);
  const bm = createBackupModalState({ snapshots: listed.snapshots, totalBlobBytes: listed.totalBlobBytes });
  for (const e of logRes.entries) bm.snapshotDeltas[e.id] = e;
  bm.activeSnapshot = getBackupSnapshot(s3.snapshot.id, sb.opts).snapshot;
  bm.driftByPath = {};
  for (const entry of bm.activeSnapshot.entries) {
    bm.driftByPath[entry.path] = computeEntryLiveDrift(entry, sb.opts);
  }
  const d = diffSnapshots('prev', s3.snapshot.id, sb.opts);
  bm.diffTitle = 'settings.json';
  bm.diffTargetPath = claudeCfg;
  bm.diffLines = d.files.find((f) => f.path === claudeCfg).unifiedLines;

  const prevColor = isColorEnabled();
  const prevIcon = getIconMode();
  try {
    // Responsive at 80x24, 120x30, and 60x18 across NO_COLOR, --ascii, and themes
    for (const cfg of [
      { w: 80, h: 24, color: true, icon: 'unicode', themeId: 'default' },
      { w: 80, h: 24, color: false, icon: 'ascii', themeId: 'default' },
      { w: 120, h: 30, color: true, icon: 'unicode', themeId: 'dracula' },
      { w: 60, h: 18, color: false, icon: 'ascii', themeId: 'default' },
    ]) {
      setColorEnabled(cfg.color);
      setIconMode(cfg.icon);
      setTheme(cfg.themeId);
      const out = renderBackupModal(bm, cfg.w, cfg.h);
      assert.ok(out.lines.length > 0 && out.lines.length <= cfg.h, `Height within ${cfg.h}`);
      for (const line of out.lines) {
        assert.ok(visibleLength(line) <= cfg.w, `Width ${visibleLength(line)} exceeded ${cfg.w}`);
        if (!cfg.color) {
          assert.equal(/\x1b\[(?:3[0-8]|4[0-8]|9[0-7]|10[0-7])/.test(line), false, 'NO_COLOR emits zero ANSI color escapes');
        }
      }
      const plain = stripAnsi(out.lines.join('\n'));
      if (cfg.icon === 'ascii') {
        assert.equal(/[^\x00-\x7f]/.test(plain), false, '--ascii must emit zero non-ASCII glyphs');
      }
      if (cfg.w >= 80 && cfg.h >= 24) {
        assert.match(plain, /Timeline/, '80x24+ must show Timeline pane');
        assert.match(plain, /Files/, '80x24+ must show Files pane');
        assert.match(plain, /Diff/, '80x24+ must show Diff pane');
        assert.match(plain, /\[shell\]/, 'Shell profile badge visible');
      }
    }
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcon);
    setTheme('default');
  }

  // Interactive keypress flow wired to real backup catalog actions
  const state = { backupModal: bm, config: {}, confirm: null, notice: null };
  const runtime = { exited: false, lastHitMap: { backupMaxScroll: 50 } };
  const core = {
    render: () => {},
    setNotice: (level, text) => {
      state.notice = { level, text };
    },
    copyTextToClipboard: () => {},
    refreshAll: async () => {},
  };
  const services = {
    listBackupSnapshots: () => listBackupSnapshots(sb.opts),
    getBackupSnapshot: (id) => getBackupSnapshot(id, sb.opts),
    diffBackupSnapshot: (id, p) => backupMod.diffBackupSnapshotAsync(id, p, sb.opts),
    diffBackupSnapshots: (a, b, o) => diffSnapshotsAsync(a, b, { ...sb.opts, ...o }),
    getBackupPathHistory: (p) => pathHistoryAsync(p, sb.opts),
    buildBackupLog: (o) => buildBackupLogAsync({ ...sb.opts, ...o }),
    computeBackupEntryDrift: (e) => computeEntryLiveDrift(e, sb.opts),
    restoreBackupSnapshot: (id, o) => restoreBackupSnapshot(id, { ...sb.opts, ...o }),
  };
  const actions = createBackupActions({ state, runtime, services, core, actions: {} });
  const kctx = { state, runtime, services, core, actions };

  // `[` steps older, `]` steps newer
  assert.equal(bm.selectedSnap, 0);
  await handleBackupModalKeypress(kctx, '[', { name: '[' });
  await new Promise((r) => setImmediate(r));
  assert.equal(bm.selectedSnap, 1);
  await handleBackupModalKeypress(kctx, ']', { name: ']' });
  await new Promise((r) => setImmediate(r));
  assert.equal(bm.selectedSnap, 0);

  // `m` toggles diff mode vs-prev <-> vs-live
  assert.equal(bm.diffMode, 'vs-prev');
  await handleBackupModalKeypress(kctx, 'm', { name: 'm' });
  assert.equal(bm.diffMode, 'vs-live');
  await handleBackupModalKeypress(kctx, 'm', { name: 'm' });
  assert.equal(bm.diffMode, 'vs-prev');

  // `b` marks compare anchor snapshot
  await handleBackupModalKeypress(kctx, 'b', { name: 'b' });
  assert.equal(bm.compareSnapId, s3.snapshot.id);
  await handleBackupModalKeypress(kctx, 'b', { name: 'b' });
  assert.equal(bm.compareSnapId, null);

  // `f` cycles filter chips all -> manual -> auto -> pre-op -> shell-profile -> all
  const visitedFilters = [bm.timelineFilter];
  for (let i = 0; i < 5; i++) {
    await handleBackupModalKeypress(kctx, 'f', { name: 'f' });
    visitedFilters.push(bm.timelineFilter);
  }
  assert.deepEqual(visitedFilters, ['all', 'manual', 'auto', 'pre-op', 'shell-profile', 'all']);

  // Enter -> Files pane, `c` toggles changed-only, `H` opens File History, `p` jumps to older change
  bm.view = 'files';
  await handleBackupModalKeypress(kctx, 'c', { name: 'c' });
  assert.equal(bm.changedOnly, true);
  await handleBackupModalKeypress(kctx, 'c', { name: 'c' });
  assert.equal(bm.changedOnly, false);

  bm.diffTargetPath = zshrc;
  await handleBackupModalKeypress(kctx, 'H', { name: 'H', shift: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bm.view, 'history');
  assert.equal(bm.historyRevisions.length, 2);
  assert.equal(scrollBackupModal(bm, 1), true);
  assert.equal(bm.selectedHistory, 1);

  // Return to files, `p` jumps to previous snapshot that changed `.zshrc`, `r` opens single-file restore confirm
  await handleBackupModalKeypress(kctx, 'H', { name: 'H', shift: true });
  assert.equal(bm.view, 'files');
  bm.selectedSnap = 0; // s3 did not change .zshrc; s2 changed it
  bm.diffTargetPath = zshrc;
  await handleBackupModalKeypress(kctx, 'p', { name: 'p' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bm.selectedSnap, 1, 'p should jump to snapshot s2 where .zshrc changed');

  // `r` single-file restore confirmation for shell profile
  bm.selectedFile = bm.activeSnapshot.entries.findIndex((e) => e.path === zshrc);
  await handleBackupModalKeypress(kctx, 'r', { name: 'r' });
  assert.ok(state.confirm, 'r should open confirmation modal for single-file restore');
  assert.match(state.confirm.title, /\.zshrc/);
  state.confirm = null;

  // `u` undo latest pre-op opens confirm for s2 (auto:update)
  await handleBackupModalKeypress(kctx, 'u', { name: 'u' });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(state.confirm, 'u should open confirmation modal for latest pre-op snapshot');
  assert.match(state.confirm.title, new RegExp(s2.snapshot.id));

  // Verify resolveSnapshotRef error codes (EINVAL on traversal, ENOENT on valid-looking missing id)
  assert.equal(resolveSnapshotRef('../bad', listed.snapshots).code, 'EINVAL');
  assert.equal(resolveSnapshotRef('20200101T000000Z-deadbeef', listed.snapshots).code, 'ENOENT');
});

test('#646 Round-3 regressions: production TUI wiring, absent receipts, exact-restore guards, diff direction, prefix resolution, corrupt scanErrors', async (t) => {
  const tmp = createSandbox(t);
  const claudeDir = path.join(tmp.homeDir, '.claude');
  const fileA = path.join(claudeDir, 'settings.json');
  writeFileEnsure(fileA, '{"step":1}\n');
  const s1 = createBackupSnapshot({ ...tmp.opts, trigger: 'manual', nowMs: Date.UTC(2026, 5, 1, 10, 0, 0) });
  assert.equal(s1.ok, true);

  writeFileEnsure(fileA, '{"step":2}\n');
  const s2 = createBackupSnapshot({ ...tmp.opts, trigger: 'manual', nowMs: Date.UTC(2026, 5, 1, 11, 0, 0) });
  assert.equal(s2.ok, true);

  // Live diverges from s2 AND s1 so vs-prev != vs-live
  writeFileEnsure(fileA, '{"step":3}\n');

  // 1. Unique short snapshot hex suffix / prefix resolution (no premature ENOENT)
  const listed = listBackupSnapshots(tmp.opts);
  const shortPrefix = s1.snapshot.id.slice(0, 17);
  const prefRes = resolveSnapshotRef(shortPrefix, listed.snapshots);
  assert.equal(prefRes.ok, true);
  assert.equal(prefRes.snapshot.id, s1.snapshot.id);

  // 2. CLI `hm backup diff <oldest> prev --json` preserves oldest -> empty direction (files reported as removed)
  const cliDirRes = runCli(['backup', 'diff', s1.snapshot.id, 'prev', '--json'], tmp);
  assert.equal(cliDirRes.status, 1, cliDirRes.stderr);
  const dirJson = JSON.parse(cliDirRes.stdout);
  assert.equal(dirJson.fromSnapshotId, s1.snapshot.id);
  assert.equal(dirJson.toSnapshotId, null);
  assert.ok(dirJson.summary.removed >= 1, 'oldest -> empty diff must report files as removed');

  // 3. Production TUI wiring: createTuiActions & ActionBindings.prototype.createServices expose Time Machine surface
  const boundServices = ActionBindings.prototype.createServices.call(
    { shouldResolveOutsideCheckout: false },
    {
      services: {
        diffBackupSnapshots: (a, b, o) => diffSnapshotsAsync(a, b, { ...tmp.opts, ...o }),
        getBackupPathHistory: (p, o) => pathHistoryAsync(p, { ...tmp.opts, ...o }),
        buildBackupLog: (o) => buildBackupLogAsync({ ...tmp.opts, ...o }),
        computeBackupEntryDrift: (e, o) => computeEntryLiveDrift(e, { ...tmp.opts, ...o }),
      },
      mutationGate: { authorize: () => true },
      env: tmp.env,
    }
  );
  assert.equal(typeof boundServices.diffBackupSnapshots, 'function');
  assert.equal(typeof boundServices.getBackupPathHistory, 'function');
  assert.equal(typeof boundServices.buildBackupLog, 'function');
  assert.equal(typeof boundServices.computeBackupEntryDrift, 'function');

  const bm = createBackupModalState();
  bm.snapshots = listed.snapshots;
  bm.activeSnapshot = getBackupSnapshot(s2.snapshot.id, tmp.opts).snapshot;
  bm.selectedSnap = 0;
  bm.diffMode = 'vs-prev';
  bm.diffTargetPath = fileA;
  const prodState = { backupModal: bm, confirm: null, statusLine: '', activity: [] };
  const prodActions = createTuiActions({
    state: prodState,
    runtime: {
      isAlive: () => true,
      scheduleRender: () => {},
      renderNow: () => {},
      setNotice: () => {},
      getTerminalSize: () => ({ cols: 120, rows: 34 }),
      createAsyncRun: () => ({ signal: new AbortController().signal, isCurrent: () => true }),
      cancelAsyncRun: () => {},
      clearNotice: () => {},
    },
    services: {
      ...boundServices,
      listBackupSnapshots: (o) => backupMod.listBackupSnapshotsAsync({ ...tmp.opts, ...o }),
      getBackupSnapshot: (id, o) => backupMod.getBackupSnapshotAsync(id, { ...tmp.opts, ...o }),
      diffBackupSnapshot: (id, p, o) => backupMod.diffBackupSnapshotAsync(id, p, { ...tmp.opts, ...o }),
      createBackupSnapshot: (o) => backupMod.createBackupSnapshotAsync({ ...tmp.opts, ...o }),
      restoreBackupSnapshot: (id, o) => backupMod.restoreBackupSnapshotAsync(id, { ...tmp.opts, ...o }),
      setBackupSnapshotPinned: (id, p, o) => backupMod.setBackupSnapshotPinnedAsync(id, p, { ...tmp.opts, ...o }),
      deleteBackupSnapshot: (id, o) => backupMod.deleteBackupSnapshotAsync(id, { ...tmp.opts, ...o }),
      readSettings: () => ({}),
    },
    core: { env: tmp.env, appVersion: '2.16.0', getBackupOpts: () => tmp.opts },
  });
  for (const fnName of [
    'hydrateTimelineDeltas',
    'refreshActiveDiffPreview',
    'loadSnapshotPreview',
    'stepBackupSnapshotAction',
    'cycleTimelineFilterAction',
    'toggleChangedOnlyAction',
    'toggleDiffModeAction',
    'toggleCompareMarkAction',
    'openFileHistoryAction',
    'refreshHistoryDiffPreview',
    'jumpFileChangeAction',
    'undoLatestPreOpAction',
  ]) {
    assert.equal(typeof prodActions[fnName], 'function', `createTuiActions must expose ${fnName}`);
  }
  await prodActions.refreshActiveDiffPreview();
  const prevDiffText = stripAnsi((bm.diffLines || []).join('\n'));
  assert.match(prevDiffText, /"step":1/, 'vs-prev preview should compare against s1');
  assert.match(prevDiffText, /"step":2/);
  await prodActions.toggleDiffModeAction();
  const liveDiffText = stripAnsi((bm.diffLines || []).join('\n'));
  assert.equal(bm.diffMode, 'vs-live');
  assert.match(liveDiffText, /"step":3/, 'vs-live preview should compare against live disk');

  // 4. `kind: 'absent'` creation receipt: pathHistory labels it `absent-receipt` and TUI `r` refuses file deletion
  const absentSnapId = '20260601T120000Z-abcdef';
  const absentPath = path.join(tmp.homeDir, '.claude', 'CLAUDE.md');
  const absentManifest = {
    schema: 1,
    exactPaths: true,
    id: absentSnapId,
    createdAt: '2026-06-01T12:00:00.000Z',
    trigger: 'auto:doctor-fix',
    note: 'creation receipt',
    platform: process.platform,
    hmVersion: '2.16.0',
    entries: [{
      path: absentPath,
      kind: 'absent',
      physicalParent: path.join(tmp.homeDir, '.claude'),
      createdSha256: 'a'.repeat(64),
    }],
    skipped: [],
  };
  fs.writeFileSync(path.join(tmp.backupDir, 'snapshots', `${absentSnapId}.json`), JSON.stringify(absentManifest, null, 2));
  const absentHist = pathHistory(absentPath, tmp.opts);
  assert.equal(absentHist.ok, true);
  assert.equal(absentHist.revisions[0].status, 'absent-receipt');

  const histBm = createBackupModalState();
  histBm.view = 'history';
  histBm.historyRevisions = absentHist.revisions;
  histBm.selectedHistory = 0;
  let noticeMsg = '';
  const histState = { backupModal: histBm, confirm: null };
  await handleBackupModalKeypress(
    {
      state: histState,
      runtime: { lastHitMap: {} },
      actions: prodActions,
      core: { render: () => {}, setNotice: (_lvl, m) => { noticeMsg = String(m || ''); } },
    },
    'r',
    { name: 'r' }
  );
  assert.equal(histState.confirm, null, 'r on absent-receipt must not open delete confirm');
  assert.match(noticeMsg, /creation receipt/i);

  // 5. Exact restore hardening: relative capturedDirs -> ECORRUPT; originally skipped file preserved; symlinked parent under outermost root -> EACCES
  const exactCtx = {
    opts: { exact: true },
    allowedRoots: [tmp.homeDir, path.join(tmp.homeDir, '.claude')],
    storeDir: tmp.backupDir,
    snapshotEntryKeys: new Set(),
    classifyPathExclusion: () => null,
    exactFsKey: (p) => path.resolve(p),
  };
  const relRes = planExactRestoreRemovals({ entries: [], capturedDirs: ['.'] }, exactCtx);
  assert.equal(relRes.ok, false);
  assert.equal(relRes.code, 'ECORRUPT');

  const hooksDir = path.join(tmp.homeDir, '.claude', 'hooks');
  const keptSkipped = path.join(hooksDir, 'huge.bin');
  const removableExtra = path.join(hooksDir, 'extra.sh');
  writeFileEnsure(keptSkipped, 'skipped-before');
  writeFileEnsure(removableExtra, 'extra-after');
  const skipPlan = planExactRestoreRemovals(
    { entries: [], capturedDirs: [hooksDir], skipped: [{ path: keptSkipped, reason: 'exceeds-size-cap' }] },
    exactCtx
  );
  assert.equal(skipPlan.ok, true);
  assert.ok(!skipPlan.removals.some((r) => r.path === keptSkipped), 'originally skipped path must never be removed');
  assert.ok(skipPlan.removals.some((r) => r.path === removableExtra), 'post-snapshot extra file is planned for removal');

  if (process.platform !== 'win32') {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-646-outside-'));
    t.after(() => rmTemp(outsideDir));
    const linkParent = path.join(tmp.homeDir, 'linked-cfg');
    const nestedDir = path.join(linkParent, 'hooks');
    fs.mkdirSync(path.join(outsideDir, 'hooks'), { recursive: true });
    fs.symlinkSync(outsideDir, linkParent);
    const symRes = planExactRestoreRemovals(
      { entries: [], capturedDirs: [nestedDir] },
      { ...exactCtx, allowedRoots: [tmp.homeDir, nestedDir] }
    );
    assert.equal(symRes.ok, false);
    assert.equal(symRes.code, 'EACCES');
  }

  // 6. Corrupt manifest in snapshots dir propagates incomplete + unreadableSnapshots to catalog, MCP, and CLI stderr
  fs.writeFileSync(path.join(tmp.backupDir, 'snapshots', '20260601T130000Z-corrupt.json'), '{bad json');
  const logWithCorrupt = buildBackupLog(tmp.opts);
  assert.equal(logWithCorrupt.ok, true);
  assert.equal(logWithCorrupt.incomplete, true);
  assert.ok(logWithCorrupt.unreadableSnapshots.length >= 1);

  const handlers = createDefaultToolHandlers({
    loadModule: async (key) =>
      key === 'backup'
        ? { ...backupMod, getBackupStoreDir: () => backupMod.getBackupStoreDir(tmp.opts) }
        : key === 'platform'
          ? { getConfigDir: () => tmp.configDir, getLegacyConfigDir: () => path.join(tmp.root, 'none') }
          : null,
  });
  const mcpLog = await handlers.hm_backup_log({ limit: 5 });
  assert.equal(mcpLog.ok, true);
  assert.equal(mcpLog.incomplete, true);
  assert.ok(Array.isArray(mcpLog.unreadableSnapshots) && mcpLog.unreadableSnapshots.length >= 1);

  const cliCorruptLog = runCli(['backup', 'log'], tmp);
  assert.equal(cliCorruptLog.status, 0);
  assert.match(cliCorruptLog.stderr, /unreadable/i);
});
});

describe('backup-undo-refs-645', () => {
// Comprehensive tests for #645: hm undo, snapshot refs (latest/-N/prefix/before:<local-time>/last-pre-restore),
// local-time labels, distinct [pre-restore] badge, accurate dry-run, diff added files & non-zero exit,
// symlink rollback (dotfiles link / skills sync), activity.jsonl backupId, and CLI/TUI/doc parity.


const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

function createSandbox(t) {
  const sb = createSharedSandbox(t, {
    prefix: 'hm-645-',
    extraEnv: {
      CLAUDE_CONFIG_DIR: '',
      OPENCODE_CONFIG: '',
      OPENCODE_CONFIG_DIR: '',
      HM_NO_PATH_CHECK: '1',
      HM_NO_DEPRECATION: '1',
    },
  });
  sb.env.CODEX_HOME = path.join(sb.homeDir, '.codex');
  return { ...sb, base: sb.root };
}

function runHmSubprocess(args, sb, extraEnv = {}, spawnOpts = {}) {
  return runSharedHm(args, sb, extraEnv, { timeout: process.platform === 'win32' ? 60_000 : 25_000, ...spawnOpts });
}

async function runHm(args, sb, extraEnv = {}, spawnOpts = {}) {
  return runCliInProcess(args, {
    cwd: spawnOpts.cwd,
    env: withNoAutoBackup({ ...sb.env, ...extraEnv }),
  });
}

function writeFile(filePath, content) {
  return writeSharedFileEnsure(filePath, content);
}

// ── 1. Local-time formatting & strict before:<local-time> parsing ────────────

test('#645 time helpers: formatLocalBackupTime includes local time & TZ label; parseBeforeLocalTime validates strictly', () => {
  const sample = new Date(2026, 11, 14, 15, 45, 30, 0);
  const formatted = formatLocalBackupTime(sample.toISOString());
  const tz = formatLocalTimezoneLabel(sample);
  assert.ok(tz.length >= 2, `Expected timezone label, got "${tz}"`);
  assert.ok(formatted.includes('2026-12-14 15:45:30'), formatted);
  assert.ok(formatted.includes(tz), `Expected "${tz}" in "${formatted}"`);

  // Local date+time
  const p1 = parseBeforeLocalTime('2026-12-14 15:45:30');
  assert.equal(p1.ok, true);
  if (p1.ok) assert.equal(p1.cutoffMs, sample.getTime());

  // Local date-only
  const p2 = parseBeforeLocalTime('2026-12-14');
  assert.equal(p2.ok, true);
  if (p2.ok) assert.equal(p2.cutoffMs, new Date(2026, 11, 14, 0, 0, 0, 0).getTime());

  // Explicit UTC
  const p3 = parseBeforeLocalTime('2026-12-14T10:00:00Z');
  assert.equal(p3.ok, true);
  if (p3.ok) assert.equal(p3.cutoffMs, Date.parse('2026-12-14T10:00:00Z'));

  // Time-only today
  const nowMs = new Date(2026, 11, 14, 18, 0, 0, 0).getTime();
  const p4 = parseBeforeLocalTime('09:30', nowMs);
  assert.equal(p4.ok, true);
  if (p4.ok) assert.equal(p4.cutoffMs, new Date(2026, 11, 14, 9, 30, 0, 0).getTime());

  // Relative duration
  const p5 = parseBeforeLocalTime('2h', nowMs);
  assert.equal(p5.ok, true);
  if (p5.ok) assert.equal(p5.cutoffMs, nowMs - 2 * 3_600_000);

  // Invalid calendar dates & garbage rejected with EINVAL
  for (const bad of ['', '2026-02-30', '2026-13-01 10:00', '25:00', 'not-a-date', '0h']) {
    const res = parseBeforeLocalTime(bad, nowMs);
    assert.equal(res.ok, false, `Expected "${bad}" to fail`);
    if (!res.ok) assert.equal(res.code, 'EINVAL');
  }
});

test('#1342 restore refuses a repeated hour before writing and accepts each explicit offset', (t) => {
  const sb = createSandbox(t);
  const env = { TZ: 'America/New_York' };
  const cfg = path.join(sb.homeDir, '.claude', 'settings.json');
  const ids = [];
  for (const hour of ['05', '06']) {
    writeFile(cfg, JSON.stringify({ hour }));
    const nowMs = Date.parse(`2024-11-03T${hour}:15:00Z`);
    const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', nowMs });
    assert.equal(snap.ok, true, snap.error);
    ids.push(snap.snapshot.id);
  }
  writeFile(cfg, '{"live":true}');
  const ref = 'before:2024-11-03T01:30:00';
  const rejected = runHmSubprocess(['backup', 'restore', ref, '--yes'], sb, env);
  assert.equal(rejected.status, 2, rejected.stderr);
  assert.match(rejected.stderr, /ambiguous/i);
  assert.equal(fs.readFileSync(cfg, 'utf8'), '{"live":true}');
  assert.equal(getBackupSnapshot('latest', sb.opts).snapshot.id, ids[1]);

  for (const [index, offset] of ['-04:00', '-05:00'].entries()) {
    const choice = ref + offset;
    assert.ok(rejected.stderr.includes(choice), rejected.stderr);
    const preview = runHmSubprocess(['backup', 'restore', choice, '--dry-run', '--json'], sb, env);
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(JSON.parse(preview.stdout).snapshotId, ids[index]);
  }
});

// ── 2. Snapshot ref resolver across show, diff, restore, pin, unpin, delete, export ──

test('#645 ref resolver: unit checks for latest, unique/ambiguous prefix, -N, before:<local-time>, last-pre-restore', () => {
  const t1 = new Date(2026, 11, 14, 10, 0, 0).toISOString();
  const t2 = new Date(2026, 11, 14, 11, 0, 0).toISOString();
  const t3 = new Date(2026, 11, 14, 12, 0, 0).toISOString();
  const snaps = [
    { id: '20261214T200000Z-cccccc', createdAt: t3, trigger: 'manual' },
    { id: '20261214T190000Z-bbbbbb', createdAt: t2, trigger: 'pre-restore' },
    { id: '20261214T180000Z-aaaaaa', createdAt: t1, trigger: 'auto:config' },
  ];

  assert.equal(resolveSnapshotRefFromList('latest', snaps).id, snaps[0].id);
  assert.equal(resolveSnapshotRefFromList('-1', snaps).id, snaps[1].id);
  assert.equal(resolveSnapshotRefFromList('-2', snaps).id, snaps[2].id);
  assert.equal(resolveSnapshotRefFromList('-3', snaps).code, 'ENOENT');
  assert.equal(resolveSnapshotRefFromList('-0', snaps).code, 'EINVAL');
  assert.equal(resolveSnapshotRefFromList('last-pre-restore', snaps).id, snaps[1].id);
  assert.equal(resolveSnapshotRefFromList('20261214T18', snaps).id, snaps[2].id);
  const amb = resolveSnapshotRefFromList('20261214', snaps);
  assert.equal(amb.ok, false);
  assert.equal(amb.code, 'EAMBIGUOUS');
  assert.equal(amb.matches.length, 3);

  const bef = resolveSnapshotRefFromList('before:2026-12-14 11:30', snaps);
  assert.equal(bef.ok, true);
  assert.equal(bef.id, snaps[1].id);

  // Path traversal rejected strictly
  for (const bad of ['../escape', 'foo/bar', '2026\\bar', 'not-a-ref', '']) {
    assert.equal(parseSnapshotRef(bad).code, 'EINVAL', bad);
  }
});

test('#645 CLI E2E smoke: backup create and undo across real subprocess boundary', (t) => {
  const sb = createSandbox(t);
  const cfg = writeFile(path.join(sb.homeDir, '.claude', 'settings.json'), '{"v":"before"}\n');
  const created = runHmSubprocess(['backup', 'create', '--note', 'e2e-645', '--json'], sb);
  assert.equal(created.status, 0, created.stderr);
  const pre = createPreMutationBackup('config', [cfg], sb.opts);
  assert.equal(pre.ok, true, pre.error);
  writeFile(cfg, '{"v":"after"}\n');
  const undone = runHmSubprocess(['undo', '--harness', 'claude', '--yes', '--json'], sb);
  assert.equal(undone.status, 0, undone.stderr);
  assert.equal(JSON.parse(undone.stdout).snapshotId, pre.snapshot.id);
  assert.equal(fs.readFileSync(cfg, 'utf8'), '{"v":"before"}\n');
});

test('#645 ref resolver end-to-end across show, diff, restore, pin, unpin, delete, export (core & CLI)', async (t) => {
  const sb = createSandbox(t);
  const cfg = writeFile(path.join(sb.homeDir, '.claude', 'settings.json'), '{"v":1}\n');
  const s1 = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'first', nowMs: new Date(2026, 11, 14, 9, 0, 0).getTime() });
  assert.equal(s1.ok, true);

  writeFile(cfg, '{"v":2}\n');
  const s2 = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'second', nowMs: new Date(2026, 11, 14, 11, 0, 0).getTime() });
  assert.equal(s2.ok, true);

  writeFile(cfg, '{"v":3}\n');
  // Core show/diff/restore with refs
  assert.equal(getBackupSnapshot('latest', sb.opts).snapshot.id, s2.snapshot.id);
  assert.equal(getBackupSnapshot('-1', sb.opts).snapshot.id, s1.snapshot.id);
  assert.equal(getBackupSnapshot('before:2026-12-14 10:00', sb.opts).snapshot.id, s1.snapshot.id);
  const uniquePrefix = s1.snapshot.id.slice(0, 14);
  assert.equal(resolveBackupSnapshotRef(uniquePrefix, sb.opts).id, s1.snapshot.id);

  // CLI show with -1, prefix, before:<local-time>
  for (const [ref, expectedId] of [
    ['latest', s2.snapshot.id],
    ['-1', s1.snapshot.id],
    [uniquePrefix, s1.snapshot.id],
    ['before:2026-12-14 10:00', s1.snapshot.id],
  ]) {
    const showRes = await runHm(['backup', 'show', ref, '--json'], sb);
    assert.equal(showRes.status, 0, `${ref}: ${showRes.stderr}`);
    assert.equal(JSON.parse(showRes.stdout).snapshot.id, expectedId);
  }

  // CLI diff with -1 exits 1 when live differs
  const diffCli = await runHm(['backup', 'diff', '-1'], sb);
  assert.equal(diffCli.status, 1);
  assert.match(diffCli.stdout, /"v":1/);
  assert.match(diffCli.stdout, /"v":3/);

  // CLI pin/unpin with refs + [pinned] in list & show
  const pinRes = await runHm(['backup', 'pin', '-1', '--json'], sb);
  assert.equal(pinRes.status, 0, pinRes.stderr);
  assert.deepEqual(
    { ok: JSON.parse(pinRes.stdout).ok, id: JSON.parse(pinRes.stdout).id, pinned: JSON.parse(pinRes.stdout).pinned },
    { ok: true, id: s1.snapshot.id, pinned: true }
  );
  const listPinned = await runHm(['backup', 'list'], sb);
  assert.equal(listPinned.status, 0, listPinned.stderr);
  assert.match(listPinned.stdout, /\[pinned\]/);
  const showPinned = await runHm(['backup', 'show', '-1'], sb);
  assert.equal(showPinned.status, 0);
  assert.match(showPinned.stdout, /Pinned:\s+yes/);

  const unpinRes = await runHm(['backup', 'unpin', s1.snapshot.id.slice(0, 14), '--json'], sb);
  assert.equal(unpinRes.status, 0, unpinRes.stderr);
  assert.equal(JSON.parse(unpinRes.stdout).pinned, false);

  // CLI restore with -1 creates pre-restore snapshot, then last-pre-restore resolves it
  const restRes = await runHm(['backup', 'restore', '-1', '--yes', '--json'], sb);
  assert.equal(restRes.status, 0, restRes.stderr);
  const restJson = JSON.parse(restRes.stdout);
  assert.equal(restJson.snapshotId, s1.snapshot.id);
  assert.ok(restJson.preRestoreSnapshotId);
  assert.equal(fs.readFileSync(cfg, 'utf8'), '{"v":1}\n');

  const showPre = await runHm(['backup', 'show', 'last-pre-restore', '--json'], sb);
  assert.equal(showPre.status, 0, showPre.stderr);
  assert.equal(JSON.parse(showPre.stdout).snapshot.id, restJson.preRestoreSnapshotId);

  // Distinct [pre-restore] badge in CLI list
  const listAfterRestore = await runHm(['backup', 'list'], sb);
  assert.equal(listAfterRestore.status, 0);
  assert.match(listAfterRestore.stdout, /\[pre-restore\]/);

  // CLI export with last-pre-restore
  const expDir = path.join(sb.base, 'export-pre');
  const expRes = await runHm(['backup', 'export', 'last-pre-restore', expDir, '--redact', '--json'], sb);
  assert.equal(expRes.status, 0, expRes.stderr);
  assert.equal(JSON.parse(expRes.stdout).snapshotId, restJson.preRestoreSnapshotId);

  // CLI delete with last-pre-restore
  const delRes = await runHm(['backup', 'delete', 'last-pre-restore', '--yes', '--json'], sb);
  assert.equal(delRes.status, 0, delRes.stderr);
  assert.equal(JSON.parse(delRes.stdout).id, restJson.preRestoreSnapshotId);
});

// ── 3. Accurate dry-run (unchanged vs overwrite vs create) & diff added files ──

test('#645 accurate dry-run distinguishes unchanged vs overwrite vs create, and diff reports added files & exits non-zero', async (t) => {
  const sb = createSandbox(t);
  const unchangedFile = writeFile(path.join(sb.homeDir, '.claude', 'settings.json'), '{"keep":true}\n');
  const modifiedFile = writeFile(path.join(sb.homeDir, '.codex', 'config.toml'), 'model = "v1"\n');
  const missingFile = writeFile(path.join(sb.homeDir, '.gemini', 'settings.json'), '{"theme":"old"}\n');

  // Full discovery snapshot (no explicit targets -> targeted is unset)
  const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', note: 'full baseline' });
  assert.equal(snap.ok, true, snap.error);

  // Identical state -> CLI diff exits 0
  const diffClean = await runHm(['backup', 'diff', 'latest'], sb);
  assert.equal(diffClean.status, 0, diffClean.stderr);
  assert.match(diffClean.stdout, /No differences/);

  // Modify one, remove one, keep one identical, AND add a brand-new config with a secret!
  writeFile(modifiedFile, 'model = "v2"\n');
  fs.unlinkSync(missingFile);
  const addedFile = writeFile(
    path.join(sb.homeDir, '.cursor', 'mcp.json'),
    JSON.stringify({ mcpServers: { demo: { env: { API_TOKEN: 'secret-opaque-token-12345' } } } }, null, 2) + '\n'
  );

  // Dry-run restore (sync + async + CLI)
  for (const fn of [restoreBackupSnapshot, restoreBackupSnapshotAsync]) {
    const dry = await fn(snap.snapshot.id, { ...sb.opts, dryRun: true });
    assert.equal(dry.ok, true, dry.error);
    const byPath = new Map(dry.restored.map((r) => [r.path, r.action]));
    assert.equal(byPath.get(unchangedFile), 'unchanged');
    assert.equal(byPath.get(modifiedFile), 'overwrite');
    assert.equal(byPath.get(missingFile), 'create');
  }
  const dryCli = await runHm(['backup', 'restore', 'latest', '--dry-run'], sb);
  assert.equal(dryCli.status, 0, dryCli.stderr);
  assert.match(dryCli.stdout, /\[unchanged\]/);
  assert.match(dryCli.stdout, /\[overwrite\]/);
  assert.match(dryCli.stdout, /\[create\]/);

  // Diff (sync + async) reports added file & redacts secret inside it
  for (const fn of [diffBackupSnapshot, diffBackupSnapshotAsync]) {
    const diffRes = await fn('latest', undefined, sb.opts);
    assert.equal(diffRes.ok, true, diffRes.error);
    const addedEntry = diffRes.files.find((f) => f.path === addedFile);
    assert.ok(addedEntry, 'Added file must be reported by diff');
    assert.equal(addedEntry.status, 'added');
    assert.equal(addedEntry.identical, false);
    assert.ok(!addedEntry.unifiedLines.join('\n').includes('secret-opaque-token-12345'), 'Secrets in added files must be redacted');
  }

  // CLI diff exits 1 when differences exist (human & json)
  const diffHuman = await runHm(['backup', 'diff', 'latest'], sb);
  assert.equal(diffHuman.status, 1);
  assert.ok(diffHuman.stdout.includes('absent:'), 'Added file header should show absent in backup');
  assert.ok(!diffHuman.stdout.includes('secret-opaque-token-12345'));

  const diffJson = await runHm(['backup', 'diff', 'latest', '--json'], sb);
  assert.equal(diffJson.status, 1);
  const parsed = JSON.parse(diffJson.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.hasErrors, false);
  assert.equal(parsed.hasDifferences, true);
  assert.ok(parsed.files.some((f) => f.path === addedFile && f.status === 'added'));
});

// ── 4. hm undo / hm backup rollback + symlink rollback (dotfiles link & skills sync) ──

test('#645 hm undo & hm backup rollback: filters (--harness, --action, --path), preview, pre-restore, and activity backupId', async (t) => {
  const sb = createSandbox(t);
  const claudeCfg = writeFile(path.join(sb.homeDir, '.claude', 'settings.json'), '{"claude":"before"}\n');
  const codexCfg = writeFile(path.join(sb.homeDir, '.codex', 'config.toml'), 'model = "before"\n');

  const preClaude = createPreMutationBackup('config', [claudeCfg], {
    ...sb.opts,
    nowMs: new Date(2026, 11, 14, 10, 0, 0).getTime(),
  });
  assert.equal(preClaude.ok, true);
  const preCodex = createPreMutationBackup('update', [codexCfg], {
    ...sb.opts,
    nowMs: new Date(2026, 11, 14, 11, 0, 0).getTime(),
  });
  assert.equal(preCodex.ok, true);
  // Newer manual snapshot must be ignored by default `hm undo`
  const manual = createBackupSnapshot({
    ...sb.opts,
    trigger: 'manual',
    note: 'manual checkpoint',
    nowMs: new Date(2026, 11, 14, 12, 0, 0).getTime(),
  });
  assert.equal(manual.ok, true);

  writeFile(claudeCfg, '{"claude":"after"}\n');
  writeFile(codexCfg, 'model = "after"\n');

  // Default undo selects latest pre-op (preCodex, skipping manual)
  const foundDefault = findUndoBackupSnapshot(sb.opts);
  assert.equal(foundDefault.ok, true);
  assert.equal(foundDefault.snapshot.id, preCodex.snapshot.id);

  // Filter by --harness claude selects preClaude
  const undoClaudeDry = await runHm(['undo', '--harness', 'claude', '--dry-run', '--json'], sb);
  assert.equal(undoClaudeDry.status, 0, undoClaudeDry.stderr);
  const dryJson = JSON.parse(undoClaudeDry.stdout);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.snapshotId, preClaude.snapshot.id);
  assert.equal(dryJson.changedFiles.length, 1);

  // Non-interactive without --yes exits 2
  const noYes = await runHm(['undo', '--harness', 'claude'], sb);
  assert.equal(noYes.status, 2);

  // Execute `hm undo --harness claude --yes --json`
  const undoClaude = await runHm(['undo', '--harness', 'claude', '--yes', '--json'], sb);
  assert.equal(undoClaude.status, 0, undoClaude.stderr);
  const undoJson = JSON.parse(undoClaude.stdout);
  assert.equal(undoJson.ok, true);
  assert.equal(undoJson.snapshotId, preClaude.snapshot.id);
  assert.ok(undoJson.preRestoreSnapshotId);
  assert.equal(fs.readFileSync(claudeCfg, 'utf8'), '{"claude":"before"}\n');
  assert.equal(fs.readFileSync(codexCfg, 'utf8'), 'model = "after"\n');

  // Alias `hm backup rollback --action update --path config.toml --yes`
  const rollbackCodex = await runHm(['backup', 'rollback', '--action', 'update', '--path', 'config.toml', '--yes', '--json'], sb);
  assert.equal(rollbackCodex.status, 0, rollbackCodex.stderr);
  assert.equal(JSON.parse(rollbackCodex.stdout).snapshotId, preCodex.snapshot.id);
  assert.equal(fs.readFileSync(codexCfg, 'utf8'), 'model = "before"\n');

  // activity.jsonl recorded backupId for both operations
  const act = readActivityLog({ configDir: sb.configDir });
  assert.equal(act.ok, true);
  const restoreEntries = act.entries.filter((e) => e.action === 'restore');
  assert.ok(restoreEntries.length >= 2);
  assert.ok(restoreEntries.every((e) => typeof e.backupId === 'string' && e.backupId.length > 10));
});

test('#645 hm undo safely reverses hm dotfiles link and hm skills sync managed symlinks', async (t) => {
  const sb = createSandbox(t);

  // 1) hm dotfiles link -> hm undo --action dotfiles-link
  const liveClaude = writeFile(path.join(sb.homeDir, '.claude', 'settings.json'), '{"local":"original"}\n');
  const dotRepo = path.join(sb.base, 'dotfiles');
  const repoClaude = writeFile(path.join(dotRepo, 'configs', 'claude', 'settings.json'), '{"repo":"linked"}\n');

  const linkRes = await runHm(['dotfiles', 'link', '--source', dotRepo, '--yes', '--json'], sb);
  assert.equal(linkRes.status, 0, linkRes.stderr || linkRes.stdout);
  const linkJson = JSON.parse(linkRes.stdout);
  assert.ok(linkJson.backupSnapshotId, 'dotfiles link must record a pre-op backup');
  // Verify activity.jsonl recorded dotfiles action with backupId
  const actAfterLink = readActivityLog({ configDir: sb.configDir });
  assert.ok(
    actAfterLink.entries.some((e) => e.action === 'dotfiles' && e.backupId === linkJson.backupSnapshotId),
    'activity.jsonl must record backupId for hm dotfiles link'
  );

  // Undo dotfiles link
  const undoDotfiles = await runHm(['undo', '--action', 'dotfiles-link', '--yes', '--json'], sb);
  assert.equal(undoDotfiles.status, 0, undoDotfiles.stderr || undoDotfiles.stdout);
  assert.equal(fs.readFileSync(liveClaude, 'utf8'), '{"local":"original"}\n');
  const liveStat = fs.lstatSync(liveClaude);
  assert.equal(liveStat.isFile(), true, 'live file must be restored as a regular file');
  assert.equal(liveStat.isSymbolicLink(), false, 'managed symlink must be detached');
  assert.equal(fs.readFileSync(repoClaude, 'utf8'), '{"repo":"linked"}\n', 'dotfiles repo source must remain untouched');

  // 2) skills sync directory symlink/junction -> hm undo --action skills-sync
  const skillCopyDir = path.join(sb.homeDir, '.claude', 'skills', 'demo-skill');
  const canonicalSkillDir = path.join(sb.homeDir, '.agents', 'skills', 'demo-skill');
  const copySkillMd = writeFile(path.join(skillCopyDir, 'SKILL.md'), '---\nname: demo-skill\nversion: 1.0.0\n---\nlocal body\n');
  const canonSkillMd = writeFile(path.join(canonicalSkillDir, 'SKILL.md'), '---\nname: demo-skill\nversion: 2.0.0\n---\ncanonical body\n');
  const preSkill = createPreMutationBackup('skills-sync', [skillCopyDir], sb.opts);
  assert.equal(preSkill.ok, true, preSkill.error);
  writeFile(
    path.join(sb.backupDir, 'skill-sync-manifest-2026-12-14-demo0001.json'),
    JSON.stringify({
      action: 'skills-sync',
      timestamp: '2026-12-14T12:00:00.000Z',
      backupId: preSkill.snapshot.id,
      skills: [{ name: 'demo-skill', strategy: 'link', canonicalDir: canonicalSkillDir, targets: [skillCopyDir] }],
      backedUpFileCount: 1,
      manifestOnlyFiles: [],
    }, null, 2) + '\n'
  );

  fs.rmSync(skillCopyDir, { recursive: true, force: true });
  fs.symlinkSync(canonicalSkillDir, skillCopyDir, DIR_LINK_TYPE);
  assert.equal(fs.lstatSync(skillCopyDir).isSymbolicLink(), true);

  const undoSkills = await runHm(['undo', '--action', 'skills-sync', '--yes', '--json'], sb);
  assert.equal(undoSkills.status, 0, undoSkills.stderr || undoSkills.stdout);
  assert.equal(fs.lstatSync(skillCopyDir).isDirectory(), true);
  assert.equal(fs.lstatSync(skillCopyDir).isSymbolicLink(), false);
  assert.match(fs.readFileSync(copySkillMd, 'utf8'), /local body/);
  assert.match(fs.readFileSync(canonSkillMd, 'utf8'), /canonical body/);
});

test('#645 activity.jsonl: sanitizeActivityEntry validates backupId strictly and hm config records backupId', async (t) => {
  const valid = sanitizeActivityEntry({
    action: 'config',
    outcome: 'ok',
    summary: 'hm config set',
    backupId: '20261214T164032Z-a1b2c3d4',
  });
  assert.equal(valid.backupId, '20261214T164032Z-a1b2c3d4');

  const rejected = sanitizeActivityEntry({
    action: 'config',
    outcome: 'ok',
    summary: 'hm config set',
    backupId: 'sk-secret-token-not-an-id',
  });
  assert.equal(rejected.backupId, undefined);

  // Real CLI `hm config` mutation records backupId when config.json already exists
  const sb = createSandbox(t);
  writeFile(path.join(sb.configDir, 'config.json'), JSON.stringify({ theme: 'copper-slate' }, null, 2) + '\n');
  const cfgRes = await runHm(['config', 'density', 'compact'], sb);
  assert.equal(cfgRes.status, 0, cfgRes.stderr);
  const log = readActivityLog({ configDir: sb.configDir });
  const cfgEntry = log.entries.find((e) => e.action === 'config');
  assert.ok(cfgEntry?.backupId, 'hm config set must record backupId in activity.jsonl');
});

// ── 5. TUI parity: async pin/delete/prune/export, custom note, local time, [pre-restore], remote gate ──

test('#645 async setBackupSnapshotPinnedAsync waits for lock instead of failing with lockTimeoutMs: 0', async (t) => {
  const sb = createSandbox(t);
  writeFile(path.join(sb.homeDir, '.claude', 'settings.json'), '{"ok":true}\n');
  const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual' });
  assert.equal(snap.ok, true);

  let pinPromise;
  const lockRes = await tryWithBackupStoreLock(sb.opts, async () => {
    // Start async pin while lock is held; release lock after 40ms
    pinPromise = setBackupSnapshotPinnedAsync('latest', true, { ...sb.opts, lockTimeoutMs: 2000 });
    await new Promise((r) => setTimeout(r, 40));
    return { ok: true };
  });
  assert.equal(lockRes.ok, true);
  const pinned = await pinPromise;
  assert.equal(pinned.ok, true, pinned.error);
  assert.equal(pinned.id, snap.snapshot.id);
  assert.equal(pinned.pinned, true);

  // Async export, prune, and delete work cleanly too
  const expDir = path.join(sb.base, 'tui-export');
  const exp = await exportBackupSnapshotAsync('latest', expDir, { ...sb.opts, redact: true });
  assert.equal(exp.ok, true, exp.error);
  const pruned = await pruneBackupStoreAsync({ ...sb.opts, includeManual: false });
  assert.equal(pruned.ok, true, pruned.error);
  const del = await deleteBackupSnapshotAsync('latest', sb.opts);
  assert.equal(del.ok, true, del.error);
});

test('#645 TUI modal renders local time, distinct [pre-restore] badge, and handles custom note, delete, prune, export', async (t) => {
  const sb = createSandbox(t);
  const nowIso = new Date(2026, 11, 14, 15, 30, 0).toISOString();
  const snaps = [
    { id: '20261214T233000Z-aaaaaa', createdAt: nowIso, trigger: 'pre-restore', pinned: false, note: 'safety', entryCount: 2, totalSizeBytes: 512 },
    { id: '20261214T223000Z-bbbbbb', createdAt: nowIso, trigger: 'auto:config', pinned: true, note: 'cfg', entryCount: 1, totalSizeBytes: 256 },
    { id: '20261214T213000Z-cccccc', createdAt: nowIso, trigger: 'manual', pinned: false, note: '', entryCount: 1, totalSizeBytes: 128 },
    { id: '20261214T203000Z-dddddd', createdAt: nowIso, trigger: 'auto:periodic', pinned: false, note: '', entryCount: 1, totalSizeBytes: 128 },
  ];
  const bm = createBackupModalState({ snapshots: snaps, totalBlobBytes: 1024 });

  // Render across multiple widths — never exceeds width and shows distinct [pre-restore] + local time
  for (const w of [60, 80, 110, 140]) {
    const built = renderBackupModal(bm, w, 24);
    for (const line of built.lines) {
      assert.ok(visibleLength(line) <= w, `Line exceeded width ${w}: ${stripAnsi(line)}`);
    }
    const plain = stripAnsi(built.lines.join('\n'));
    assert.ok(plain.includes('[pre-restore]'), `Missing [pre-restore] at width ${w}`);
    assert.ok(plain.includes('[pre-op]'), `Missing [pre-op] at width ${w}`);
    assert.ok(plain.includes('[pinned]'), `Missing [pinned] at width ${w}`);
    if (w >= 80) {
      assert.ok(plain.includes('2026-12-14 15:30'), `Missing local timestamp at width ${w}`);
    }
  }

  // Test TUI actions & keypress controller: custom note (N), delete (d), prune (P), export (e + Tab)
  const calls = [];
  const state = { backupModal: bm, confirm: null, config: { activityLogEnabled: false } };
  const notices = [];
  const core = {
    render: () => {},
    setNotice: (lvl, msg) => notices.push({ lvl, msg }),
    copyTextToClipboard: () => {},
  };
  const services = {
    listBackupSnapshots: async () => ({ ok: true, snapshots: snaps, totalBlobBytes: 1024, scanErrors: [] }),
    createBackupSnapshot: async (o) => {
      calls.push(['create', o]);
      return { ok: true, snapshot: { id: '20261214T234000Z-eeeeee', entries: [] } };
    },
    setBackupSnapshotPinned: async (id, pinned) => {
      calls.push(['pin', id, pinned]);
      return { ok: true, id, pinned };
    },
    deleteBackupSnapshot: async (id) => {
      calls.push(['delete', id]);
      return { ok: true, id, freedBytes: 128, removedBlobs: 1, gcSkipped: false };
    },
    pruneBackupStore: async (o) => {
      calls.push(['prune', o]);
      return { ok: true, prunedSnapshots: ['x'], freedBytes: 256 };
    },
    exportBackupSnapshot: async (id, destDir, o) => {
      calls.push(['export', id, destDir, o]);
      return { ok: true, snapshotId: id, destDir, redacted: Boolean(o.redact), exported: ['a'] };
    },
  };
  const actions = createTuiActions({ state, runtime: { exited: false, lastHitMap: {} }, services, core });
  const kctx = { state, runtime: { exited: false, lastHitMap: {} }, services, core, actions };

  // `N` -> custom note prompt -> type note -> Enter
  await handleBackupModalKeypress(kctx, 'N', { name: 'n', shift: true });
  assert.equal(bm.promptMode, 'note');
  assert.ok(stripAnsi(renderBackupModal(bm, 100, 24).lines.join('\n')).includes('Note:'));
  for (const ch of 'my custom note') await handleBackupModalKeypress(kctx, ch, { name: ch });
  await handleBackupModalKeypress(kctx, '\r', { name: 'return' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bm.promptMode, null);
  assert.deepEqual(calls.find((c) => c[0] === 'create')?.[1], { trigger: 'manual', note: 'my custom note' });

  // `d` -> destructive delete confirmation -> confirm
  await handleBackupModalKeypress(kctx, 'd', { name: 'd' });
  assert.ok(state.confirm?.destructive);
  assert.equal(state.confirm.selected, 1, 'Delete confirm must default to Cancel');
  await state.confirm.onConfirm();
  state.confirm = null;
  assert.equal(calls.find((c) => c[0] === 'delete')?.[1], snaps[0].id);

  // `P` -> prune confirmation with includeManual toggle -> confirm
  await handleBackupModalKeypress(kctx, 'P', { name: 'p', shift: true });
  assert.ok(Array.isArray(state.confirm?.toggles));
  await state.confirm.onConfirm({ toggles: [{ id: 'includeManual', checked: true }] });
  state.confirm = null;
  const pruneCall = calls.find((c) => c[0] === 'prune');
  assert.equal(pruneCall?.[1]?.includeManual, true);
  assert.ok(pruneCall?.[1]?.signal instanceof AbortSignal);

  // `e` -> export prompt -> Tab toggles redacted to plaintext -> long path still keeps [plaintext] visible -> paste & submit
  await handleBackupModalKeypress(kctx, 'e', { name: 'e' });
  assert.equal(bm.promptMode, 'export');
  assert.equal(bm.promptRedact, true);
  await handleBackupModalKeypress(kctx, '\t', { name: 'tab' });
  assert.equal(bm.promptRedact, false);
  bm.promptBuffer = '/very/long/export/destination/path/' + 'segment/'.repeat(12);
  const narrowExportRender = stripAnsi(renderBackupModal(bm, 62, 24).lines.join('\n'));
  assert.ok(narrowExportRender.includes('[plaintext]'), '[plaintext] warning must stay visible even for long paths');
  bm.promptBuffer = path.join(sb.base, 'tui-');
  assert.equal(handleBackupModalPaste(bm, 'exp\n'), true);
  assert.equal(bm.promptBuffer, `${path.join(sb.base, 'tui-')}exp `);
  // Overlong export paste (> 1024 chars) is rejected with a warning instead of silently truncating
  const prevBuf = bm.promptBuffer;
  const pasteNotices = [];
  handleBackupModalPaste(bm, 'x'.repeat(1100), (lvl, msg) => pasteNotices.push([lvl, msg]));
  assert.equal(bm.promptBuffer, prevBuf);
  assert.equal(pasteNotices[0]?.[0], 'warn');
  bm.promptBuffer = path.join(sb.base, 'tui-exp');
  await handleBackupModalKeypress(kctx, '\r', { name: 'return' });
  await new Promise((r) => setTimeout(r, 20));
  const expCall = calls.find((c) => c[0] === 'export');
  assert.equal(expCall?.[1], snaps[0].id);
  assert.equal(expCall?.[2], path.join(sb.base, 'tui-exp'));
  assert.equal(expCall?.[3]?.redact, false);
  assert.ok(expCall?.[3]?.signal instanceof AbortSignal);

  // Remote read-only gate refuses delete, prune, and export
  const gate = createMutationGate({ allowMutations: false });
  const guarded = guardMutationServices({ ...services }, gate);
  const [rDel, rPrune, rExp] = await runWithInputSource('remote', () =>
    Promise.all([
      guarded.deleteBackupSnapshot(snaps[0].id),
      guarded.pruneBackupStore({}),
      guarded.exportBackupSnapshot(snaps[0].id, sb.base),
    ])
  );
  assert.equal(rDel.code, 'MUTATION_FORBIDDEN');
  assert.equal(rPrune.code, 'MUTATION_FORBIDDEN');
  assert.equal(rExp.code, 'MUTATION_FORBIDDEN');
});

// ── 6. Documentation drift checks ────────────────────────────────────────────

test('#645 docs: all 4 backup/TUI documentation drifts are fixed', () => {
  const cfgDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'configuration.md'), 'utf8');
  assert.ok(cfgDoc.includes('snapshots/<id>.json'));
  assert.ok(!cfgDoc.includes('manifests/<id>.json'));
  assert.ok(cfgDoc.includes('hm backup pin'));
  assert.ok(cfgDoc.includes('hm undo'));

  const tuiDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'tui-guide.md'), 'utf8');
  assert.ok(!tuiDoc.includes('Backups and Bug Report open from'), 'Backups must not be conflated with Bug Report shortcuts (! / Ctrl+B)');
  assert.ok(tuiDoc.includes('Backups & Restore opens from'));
  assert.ok(tuiDoc.includes('[pre-restore]'));

  const cliDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'cli-reference.md'), 'utf8');
  assert.match(cliDoc, /hm config <key> <value>[^\n]*auto-backup/);
  assert.ok(cliDoc.includes('hm undo'));
  assert.ok(cliDoc.includes('rollback'));
  assert.ok(cliDoc.includes('pin'));
  assert.ok(cliDoc.includes('unpin'));

  const manDoc = fs.readFileSync(path.join(REPO_ROOT, 'man', 'hm.1'), 'utf8');
  assert.ok(manDoc.includes('hm backup <create|list|show|diff|restore|rollback|pin|unpin'));
  assert.ok(manDoc.includes('.B hm undo'));
});

// ── 7. Pre-commit review hardening regressions ──────────────────────────────

test('#645 review hardening: absolute --path never falls back to suffix, incomplete scan blocks ref resolution, explicit ref honors --action, 6-7 char hex prefixes resolve, and --action periodic is rejected', async (t) => {
  const sb = createSandbox(t);
  // 1) Absolute --path does NOT match a nested archive path with same suffix
  const absPath = path.join(sb.homeDir, '.claude', 'settings.json');
  const nestedPath = path.join(sb.homeDir, 'archive', absPath.replace(/^([A-Za-z]:)?[\\/]/, ''));
  assert.equal(matchesUndoPathFilter(absPath, absPath), true);
  assert.equal(matchesUndoPathFilter(nestedPath, absPath), false, 'Absolute query must not suffix-match nested path');

  // Create pre-op + periodic snapshots
  writeFile(absPath, '{"v":1}\n');
  const preCfg = createPreMutationBackup('config', [absPath], { ...sb.opts, nowMs: new Date(2026, 11, 14, 10, 0, 0).getTime() });
  assert.equal(preCfg.ok, true);
  const periodic = createBackupSnapshot({ ...sb.opts, trigger: 'auto:periodic', targets: [absPath], nowMs: new Date(2026, 11, 14, 11, 0, 0).getTime() });
  assert.equal(periodic.ok, true);

  // 2) 6- or 7-hex-digit prefix of an 8-hex-digit generated ID still resolves via prefix fallback
  const shortHexPrefix = preCfg.snapshot.id.slice(0, -1); // 7 hex chars (also matches exact-ID regex)
  assert.equal(resolveBackupSnapshotRef(shortHexPrefix, sb.opts).id, preCfg.snapshot.id);
  assert.equal((await getBackupSnapshot(shortHexPrefix, sb.opts)).snapshot.id, preCfg.snapshot.id);

  // 3) Implicit undo with --action periodic never selects auto:periodic
  const periodicUndo = findUndoBackupSnapshot({ ...sb.opts, action: 'periodic' });
  assert.equal(periodicUndo.ok, false);
  assert.equal(periodicUndo.code, 'ENOENT');

  // 4) Explicit ref with mismatched --action is rejected
  const mismatchedAction = findUndoBackupSnapshot({ ...sb.opts, ref: 'latest', action: 'dotfiles' });
  assert.equal(mismatchedAction.ok, false);
  assert.equal(mismatchedAction.code, 'ENOENT');

  // 5) Corrupt/unreadable manifest blocks list-based refs (`latest`, undo) while exact existing ID still works
  const corruptPath = path.join(sb.backupDir, 'snapshots', '20261214T235959Z-deadbeef.json');
  fs.writeFileSync(corruptPath, '{corrupt-json', 'utf8');
  const latestCorrupt = resolveBackupSnapshotRef('latest', sb.opts);
  assert.equal(latestCorrupt.ok, false);
  assert.equal(latestCorrupt.code, 'ECORRUPT');
  const delCorrupt = await deleteBackupSnapshotAsync('latest', sb.opts);
  assert.equal(delCorrupt.ok, false);
  assert.equal(delCorrupt.code, 'ECORRUPT');
  const undoCorrupt = findUndoBackupSnapshot(sb.opts);
  assert.equal(undoCorrupt.ok, false);
  assert.equal(undoCorrupt.code, 'ECORRUPT');
  // Exact ID lookup remains independent of unrelated corrupt manifests
  assert.equal(getBackupSnapshot(preCfg.snapshot.id, sb.opts).ok, true);

  // 6) Empty targetPaths: [] must return EINVAL (never expand to all entries)
  const emptyTargetRes = restoreBackupSnapshot(preCfg.snapshot.id, { ...sb.opts, targetPaths: [], dryRun: true });
  assert.equal(emptyTargetRes.ok, false);
  assert.equal(emptyTargetRes.code, 'EINVAL');

  // 7) POSIX literal backslashes are preserved in path matching
  if (process.platform !== 'win32') {
    assert.equal(matchesUndoPathFilter('/tmp/home/a\\b', '/tmp/home/a/b'), false);
    assert.equal(matchesUndoPathFilter('/tmp/home/a\\b', '/tmp/home/a\\b'), true);
  }

  // 8) Permission-only change on POSIX reports 'overwrite' (not 'unchanged') in dry-run
  if (process.platform !== 'win32') {
    fs.chmodSync(absPath, 0o600);
    const modeSnap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [absPath] });
    assert.equal(modeSnap.ok, true);
    fs.chmodSync(absPath, 0o644);
    const modeDry = restoreBackupSnapshot(modeSnap.snapshot.id, { ...sb.opts, dryRun: true });
    assert.equal(modeDry.ok, true);
    assert.equal(modeDry.restored[0].action, 'overwrite');
  }

  // 9) Rollback-only flags rejected on `hm backup verify`
  const badVerify = await runHm(['backup', 'verify', '--harness', 'claude'], sb);
  assert.equal(badVerify.status, 2);
});

test('#645 round-3 review fixes: blank selectors, harness isolation, undo scope, redacted clean dir, cancel-safe delete GC, exact undo ID, relative dir, redo hint, async dry-run, undo JSON contract', async (t) => {
  const sb = createSandbox(t);
  const claudeCfg = writeFile(path.join(sb.homeDir, '.claude', 'settings.json'), '{"claude":1}\n');
  const openCodeAgents = writeFile(path.join(sb.homeDir, '.config', 'opencode', 'AGENTS.md'), '# opencode agents\n');
  const codexAgents = writeFile(path.join(sb.homeDir, '.codex', 'AGENTS.md'), '# codex agents\n');
  const sharedAgents = writeFile(path.join(sb.homeDir, '.agents', 'AGENTS.md'), '# shared agents\n');
  const antigravitySkill = writeFile(path.join(sb.homeDir, '.gemini', 'antigravity', 'skills', 's', 'SKILL.md'), '# agy\n');
  const bigFile = writeFile(path.join(sb.homeDir, '.claude', 'big.txt'), 'A'.repeat(300 * 1024));

  // P1 #4: harness isolation — opencode AGENTS.md does not match codex; antigravity does not match gemini
  assert.equal(matchesHarnessEntryPath(openCodeAgents, 'codex', { homeDir: sb.homeDir }), false);
  assert.equal(matchesHarnessEntryPath(openCodeAgents, 'opencode', { homeDir: sb.homeDir }), true);
  assert.equal(matchesHarnessEntryPath(codexAgents, 'codex', { homeDir: sb.homeDir }), true);
  assert.equal(matchesHarnessEntryPath(codexAgents, 'opencode', { homeDir: sb.homeDir }), false);
  assert.equal(matchesHarnessEntryPath(sharedAgents, 'codex', { homeDir: sb.homeDir }), true);
  assert.equal(matchesHarnessEntryPath(sharedAgents, 'opencode', { homeDir: sb.homeDir }), true);
  assert.equal(matchesHarnessEntryPath(antigravitySkill, 'gemini', { homeDir: sb.homeDir }), false);
  assert.equal(matchesHarnessEntryPath(antigravitySkill, 'antigravity', { homeDir: sb.homeDir }), true);

  // P2 #8: plain relative directory selector `.claude` from homeDir matches `~/.claude/settings.json`
  const origCwd = process.cwd();
  try {
    process.chdir(sb.homeDir);
    assert.equal(matchesUndoPathFilter(claudeCfg, '.claude'), true);
  } finally {
    process.chdir(origCwd);
  }

  // P1 #3: preserve significant whitespace in non-blank POSIX paths
  if (process.platform !== 'win32') {
    assert.equal(matchesUndoPathFilter('/tmp/home/ spaced.json', ' spaced.json'), true);
    assert.equal(matchesUndoPathFilter('/tmp/home/spaced.json', ' spaced.json'), false);
  }

  // Create pre-op snapshot with multiple files
  const snap1 = createPreMutationBackup('config', [claudeCfg, openCodeAgents, bigFile], {
    ...sb.opts,
    nowMs: new Date(2026, 11, 14, 9, 0, 0).getTime(),
  });
  assert.equal(snap1.ok, true);

  // P1 #3: blank undo selectors exit 2 instead of widening the restore
  for (const args of [
    ['undo', '--path', '   ', '--yes'],
    ['undo', '--harness', '   ', '--yes'],
    ['undo', '--action', '   ', '--yes'],
    ['undo', '   ', '--yes'],
    ['backup', 'rollback', '   ', '--yes'],
  ]) {
    const r = await runHm(args, sb);
    assert.equal(r.status, 2, `expected exit 2 for ${args.join(' ')}, got ${r.status}: ${r.stderr}`);
  }
  assert.equal(findUndoBackupSnapshot({ ...sb.opts, targetPath: '   ' }).code, 'EINVAL');

  // P1 #5: when all files already match, undo does not write or create a pre-restore snapshot
  const noopUndo = await runHm(['undo', '--yes', '--json'], sb);
  assert.equal(noopUndo.status, 0, noopUndo.stderr);
  const noopJson = JSON.parse(noopUndo.stdout);
  assert.equal(noopJson.ok, true);
  assert.equal(noopJson.restored.length, 0);
  assert.equal(noopJson.preRestoreSnapshotId, null);
  assert.equal(validateCliJsonPayload('undo', noopJson).ok, true);

  // Modify only claudeCfg (openCodeAgents & bigFile stay unchanged); verify only the 1 changed file is restored & redo hint uses exact ID
  writeFile(claudeCfg, '{"claude":2}\n');
  const liveUndo = await runHm(['undo', '--yes'], sb);
  assert.equal(liveUndo.status, 0, liveUndo.stderr);
  assert.match(liveUndo.stdout, /restoring 1 file\(s\)/);
  assert.match(liveUndo.stdout, /hm backup restore 20\d{6}T\d{6}Z-[0-9a-f]+ --yes/);
  assert.doesNotMatch(liveUndo.stdout, /last-pre-restore --yes/);
  assert.equal(fs.readFileSync(claudeCfg, 'utf8'), '{"claude":1}\n');

  // P2 #11: undo JSON contract rejects unrelated backup payloads (e.g. pin, list, export)
  const pinRejected = validateCliJsonPayload('undo', { schemaVersion: JSON_SCHEMA_VERSION, ok: true, id: snap1.snapshot.id, pinned: true });
  assert.equal(pinRejected.ok, false);
  const listRejected = validateCliJsonPayload('undo', { schemaVersion: JSON_SCHEMA_VERSION, ok: true, snapshots: [], storeDir: sb.backupDir, totalBlobBytes: 0, blobCount: 0, scanErrors: [] });
  assert.equal(listRejected.ok, false);

  // P1 #2: redacted export refuses non-empty destination (e.g. prior plaintext export with 300 KiB file)
  const expDest = path.join(sb.base, 'shared-exp');
  const plainExp = exportBackupSnapshot(snap1.snapshot.id, expDest, { ...sb.opts, redact: false });
  assert.equal(plainExp.ok, true, plainExp.error);
  const redSync = exportBackupSnapshot(snap1.snapshot.id, expDest, { ...sb.opts, redact: true });
  assert.equal(redSync.ok, false);
  assert.equal(redSync.code, 'EEXIST');
  const redAsync = await exportBackupSnapshotAsync(snap1.snapshot.id, expDest, { ...sb.opts, redact: true });
  assert.equal(redAsync.ok, false);
  assert.equal(redAsync.code, 'EEXIST');

  // P1 #6: async export destination recheck rejects directory symlink
  const realTarget = path.join(sb.base, 'outside-dir');
  fs.mkdirSync(realTarget, { recursive: true });
  const symDest = path.join(sb.base, 'symlink-dest');
  fs.symlinkSync(realTarget, symDest, DIR_LINK_TYPE);
  const symCheck = await ensureCleanExportDestinationAsync(symDest, { redact: false });
  assert.equal(symCheck.ok, false);
  assert.equal(symCheck.code, 'EACCES');

  // P2 #10: async restore dry-run honors AbortSignal and classifies accurately
  writeFile(claudeCfg, '{"claude":3}\n');
  const ac = new AbortController();
  ac.abort();
  const abortedDry = await restoreBackupSnapshotAsync(snap1.snapshot.id, { ...sb.opts, dryRun: true, signal: ac.signal });
  assert.equal(abortedDry.ok, false);
  assert.equal(abortedDry.code, 'EABORTED');
  const asyncDry = await restoreBackupSnapshotAsync(snap1.snapshot.id, { ...sb.opts, dryRun: true });
  assert.equal(asyncDry.ok, true);
  assert.equal(asyncDry.restored.find((r) => r.path === claudeCfg)?.action, 'overwrite');
  assert.equal(asyncDry.restored.find((r) => r.path === openCodeAgents)?.action, 'unchanged');

  // P1 #1: deleteSnapshotUnlockedAsync skips GC if signal aborts right after unlink, preserving surviving blobs
  const snap2 = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [claudeCfg], nowMs: new Date(2026, 11, 14, 10, 0, 0).getTime() });
  assert.equal(snap2.ok, true);
  const delAc = new AbortController();
  let gcCalled = false;
  const delRes = await deleteSnapshotUnlockedAsync(
    { exists: true, snapshotsDir: path.join(sb.backupDir, 'snapshots'), blobsDir: path.join(sb.backupDir, 'blobs') },
    snap2.snapshot.id,
    { signal: delAc.signal },
    {
      unlinkFile: async (p) => {
        await fs.promises.unlink(p);
        delAc.abort();
      },
      loadAllSnapshotsDetailedAsync: async () => ({ ok: true, records: [] }),
      gcUnreferencedBlobsAsync: async () => {
        gcCalled = true;
        return { removedBlobs: 0, freedBytes: 0, remainingBytes: 0, errors: [] };
      },
      scanBlobSizesAsync: async () => ({ totalBytes: 0 }),
      joinGcWarning: () => '',
    }
  );
  assert.equal(delRes.ok, true);
  assert.equal(delRes.gcSkipped, true);
  assert.equal(gcCalled, false, 'GC must NOT run when signal aborts after manifest unlink');

  // Verify post-unlink scan runs uncancellably when not aborted
  const snap3 = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [claudeCfg], nowMs: new Date(2026, 11, 14, 10, 5, 0).getTime() });
  assert.equal(snap3.ok, true);
  let scanReceivedSignal = 'unset';
  await deleteSnapshotUnlockedAsync(
    { exists: true, snapshotsDir: path.join(sb.backupDir, 'snapshots'), blobsDir: path.join(sb.backupDir, 'blobs') },
    snap3.snapshot.id,
    { signal: new AbortController().signal },
    {
      loadAllSnapshotsDetailedAsync: async (_dir, o) => {
        scanReceivedSignal = o?.signal;
        return { ok: true, records: [{ snapshot: snap1.snapshot }] };
      },
      gcUnreferencedBlobsAsync: async () => ({ removedBlobs: 0, freedBytes: 0, remainingBytes: 0, errors: [] }),
      scanBlobSizesAsync: async () => ({ totalBytes: 0 }),
      joinGcWarning: () => '',
    }
  );
  assert.equal(scanReceivedSignal, null, 'post-unlink manifest scan must not be cancellable');
  // Surviving store blobs remain intact and healthy after verify
  const verify = verifyBackupStore(sb.opts);
  assert.equal(verify.ok, true);
  assert.equal(verify.healthy, true);

  // P2 #7: exact undo ID resolves directly without scanning unrelated corrupt manifests
  const corruptManifest = path.join(sb.backupDir, 'snapshots', '20261214T235958Z-badcafe0.json');
  fs.writeFileSync(corruptManifest, '{broken-json', 'utf8');
  const exactUndo = findUndoBackupSnapshot({ ...sb.opts, ref: snap1.snapshot.id });
  assert.equal(exactUndo.ok, true, exactUndo.error);
  assert.equal(exactUndo.snapshot.id, snap1.snapshot.id);

  // Clean up corrupt manifest before follow-up checks
  fs.unlinkSync(corruptManifest);

  // Harness root precedence: `~/.codex/skills/claude/SKILL.md` belongs to codex, not claude;
  // `~/.gemini/antigravity-cli/settings.json` belongs to antigravity, not gemini.
  const codexClaudeSkill = path.join(sb.homeDir, '.codex', 'skills', 'claude', 'SKILL.md');
  assert.equal(matchesHarnessEntryPath(codexClaudeSkill, 'claude', { homeDir: sb.homeDir }), false);
  assert.equal(matchesHarnessEntryPath(codexClaudeSkill, 'codex', { homeDir: sb.homeDir }), true);
  const agyCliSettings = path.join(sb.homeDir, '.gemini', 'antigravity-cli', 'settings.json');
  assert.equal(matchesHarnessEntryPath(agyCliSettings, 'gemini', { homeDir: sb.homeDir }), false);
  assert.equal(matchesHarnessEntryPath(agyCliSettings, 'antigravity', { homeDir: sb.homeDir }), true);

  // Oversized added file (>2 MiB -> `exceeds-size-cap`) is skipped by sync & async diff (never an error entry)
  const fullSnap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', nowMs: new Date(2026, 11, 14, 11, 0, 0).getTime() });
  assert.equal(fullSnap.ok, true);
  const hugeAdded = writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), 'X'.repeat(2 * 1024 * 1024 + 1024));
  const diffHugeSync = diffBackupSnapshot(fullSnap.snapshot.id, undefined, sb.opts);
  assert.equal(diffHugeSync.ok, true);
  assert.equal(diffHugeSync.files.some((f) => f.path === hugeAdded && f.status === 'error'), false);
  const diffHugeAsync = await diffBackupSnapshotAsync(fullSnap.snapshot.id, undefined, sb.opts);
  assert.equal(diffHugeAsync.ok, true);
  assert.equal(diffHugeAsync.files.some((f) => f.path === hugeAdded && f.status === 'error'), false);

  // Non-interactive retry message reminds caller to keep selectors when appending --yes
  writeFile(claudeCfg, '{"claude":4}\n');
  const noInputUndo = await runHm(['undo', '--path', claudeCfg, '--no-input'], sb);
  assert.equal(noInputUndo.status, 2);
  assert.match(noInputUndo.stderr, /keeping its snapshot ref and selectors/i);

  // Probe file-symlink support once (Windows without Developer Mode / privileges returns EPERM)
  let supportsFileSymlinks = true;
  if (process.platform === 'win32') {
    const probeTarget = writeFile(path.join(sb.base, 'sym-probe-target.txt'), 'ok');
    const probeLink = path.join(sb.base, 'sym-probe-link.txt');
    try {
      fs.symlinkSync(probeTarget, probeLink, 'file');
      fs.unlinkSync(probeLink);
    } catch {
      supportsFileSymlinks = false;
    }
  }

  // Snapshot with only a skipped ordinary symlink reports skipped reason instead of "all 0 file(s) already match"
  if (supportsFileSymlinks) {
    const symOnlyTarget = writeFile(path.join(sb.homeDir, '.claude', 'sym-target.txt'), 'hello\n');
    const symOnlyLink = path.join(sb.homeDir, '.claude', 'custom-link.json');
    fs.symlinkSync(symOnlyTarget, symOnlyLink);
    const symSnap = createPreMutationBackup('custom-sym', [symOnlyLink], { ...sb.opts, nowMs: new Date(2026, 11, 14, 12, 0, 0).getTime() });
    assert.equal(symSnap.ok, true);
    assert.equal(symSnap.snapshot.entries.some((e) => e.kind === 'symlink'), true);
    const symUndo = await runHm(['undo', symSnap.snapshot.id, '--yes'], sb);
    assert.equal(symUndo.status, 0, symUndo.stderr);
    assert.match(symUndo.stdout, /skipped/i);
    assert.doesNotMatch(symUndo.stdout, /all 0 file\(s\) already match/i);
  }

  // P1 #2: `--path=...` equals form preserves significant whitespace and rejects blank
  const eqSpaced = parseCliArgs(['undo', '--path= spaced.json ', '--yes']);
  assert.equal(eqSpaced.cliPath, ' spaced.json ');
  assert.equal(eqSpaced.cliArgError, null);
  const eqBlank = parseCliArgs(['undo', '--path=   ', '--yes']);
  assert.ok(eqBlank.cliArgError, 'blank --path= must fail CLI arg parsing');

  // P2 #3: configured CODEX_HOME root is matched before path segments
  const customCodexCfg = path.join(sb.homeDir, 'profiles', 'work', 'config.toml');
  assert.equal(
    matchesHarnessEntryPath(customCodexCfg, 'codex', { homeDir: sb.homeDir, env: { CODEX_HOME: '~/profiles/work' } }),
    true
  );
  assert.equal(
    matchesHarnessEntryPath(customCodexCfg, 'claude', { homeDir: sb.homeDir, env: { CODEX_HOME: '~/profiles/work' } }),
    false
  );

  // P1 #1: scoped undo refuses detaching a parent directory symlink outside requested scope
  const multiSkillLive = path.join(sb.homeDir, '.claude', 'skills', 'multi-skill');
  const multiSkillCanon = path.join(sb.homeDir, '.agents', 'skills', 'multi-skill');
  const skillFileA = writeFile(path.join(multiSkillLive, 'SKILL.md'), '# local A\n');
  const skillFileB = writeFile(path.join(multiSkillLive, 'helper.md'), '# local B\n');
  writeFile(path.join(multiSkillCanon, 'SKILL.md'), '# canon A\n');
  writeFile(path.join(multiSkillCanon, 'helper.md'), '# canon B\n');
  const preMultiSkill = createPreMutationBackup('skills-sync', [multiSkillLive], { ...sb.opts, nowMs: new Date(2026, 11, 14, 13, 0, 0).getTime() });
  assert.equal(preMultiSkill.ok, true);
  writeFile(
    path.join(sb.backupDir, 'skill-sync-manifest-2026-12-14-multi001.json'),
    JSON.stringify({
      action: 'skills-sync',
      timestamp: '2026-12-14T13:00:00.000Z',
      backupId: preMultiSkill.snapshot.id,
      skills: [{ name: 'multi-skill', strategy: 'link', canonicalDir: multiSkillCanon, targets: [multiSkillLive] }],
      backedUpFileCount: 2,
      manifestOnlyFiles: [],
    }, null, 2) + '\n'
  );
  fs.rmSync(multiSkillLive, { recursive: true, force: true });
  fs.symlinkSync(multiSkillCanon, multiSkillLive, DIR_LINK_TYPE);

  const refusedScoped = await runHm(['undo', preMultiSkill.snapshot.id, '--path', skillFileA, '--yes'], sb);
  assert.equal(refusedScoped.status, 1);
  assert.match(refusedScoped.stderr, /parent directory symlink/i);
  assert.equal(fs.lstatSync(multiSkillLive).isSymbolicLink(), true, 'directory symlink must remain intact after refusal');

  // Targeting the full linked directory succeeds and restores both files
  const fullDirUndo = await runHm(['undo', preMultiSkill.snapshot.id, '--path', multiSkillLive, '--yes'], sb);
  assert.equal(fullDirUndo.status, 0, fullDirUndo.stderr);
  assert.equal(fs.lstatSync(multiSkillLive).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(skillFileA, 'utf8'), '# local A\n');
  assert.equal(fs.readFileSync(skillFileB, 'utf8'), '# local B\n');
  assert.match(fullDirUndo.stdout, /move restored paths aside/i);

  // P2 #4: dry-run undo preview does not write `.store.lock`
  const lockPath = path.join(sb.backupDir, '.store.lock');
  assert.equal(fs.existsSync(lockPath), false);
  const dryNoLock = await runHm(['undo', snap1.snapshot.id, '--dry-run', '--json'], sb);
  assert.equal(dryNoLock.status, 0, dryNoLock.stderr);
  assert.equal(fs.existsSync(lockPath), false, 'dry-run preview must not create .store.lock');

  // P2 #5: redo hint qualifies recreated files when undo recreates a deleted file alongside an overwrite
  writeFile(claudeCfg, '{"claude":5}\n');
  fs.unlinkSync(openCodeAgents);
  const mixedUndo = await runHm(['undo', snap1.snapshot.id, '--yes'], sb);
  assert.equal(mixedUndo.status, 0, mixedUndo.stderr);
  assert.match(mixedUndo.stdout, /recreated file\(s\) will remain on disk/i);

  // Project folder named `harness-mgr` does not steal `.claude/settings.json` from `claude`
  const repoClaude = path.join(sb.homeDir, 'src', 'harness-mgr', '.claude', 'settings.json');
  assert.equal(matchesHarnessEntryPath(repoClaude, 'claude', { homeDir: sb.homeDir }), true);
  assert.equal(matchesHarnessEntryPath(repoClaude, 'hm', { homeDir: sb.homeDir }), false);
  const realHmCfg = path.join(sb.homeDir, '.config', 'harness-mgr', 'config.json');
  assert.equal(matchesHarnessEntryPath(realHmCfg, 'hm', { homeDir: sb.homeDir }), true);
  assert.equal(matchesHarnessEntryPath(realHmCfg, 'claude', { homeDir: sb.homeDir }), false);

  // `allowedDetachLinks` rejects an unapproved symlink that appeared after preview (ECONFLICT)
  if (supportsFileSymlinks) {
    const conflictTarget = writeFile(path.join(sb.base, 'conflict-target.json'), '{"x":1}\n');
    fs.unlinkSync(claudeCfg);
    fs.symlinkSync(conflictTarget, claudeCfg);
    const conflictRes = restoreBackupSnapshot(snap1.snapshot.id, {
      ...sb.opts,
      targetPaths: [claudeCfg],
      allowedDetachLinks: [],
      dryRun: false,
    });
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.code, 'ECONFLICT');
    assert.equal(fs.lstatSync(claudeCfg).isSymbolicLink(), true, 'unapproved symlink must not be detached');
    fs.unlinkSync(claudeCfg);
    writeFile(claudeCfg, '{"claude":1}\n');

    // Newly discovered symlink pointing outside allowed roots is excluded by `isCapturableLink` in sync & async diff
    const outsideSecret = writeFile(path.join(sb.base, 'outside-secret.txt'), 'secret-outside\n');
    const badLink = path.join(sb.homeDir, '.claude', 'CLAUDE.md');
    if (fs.lstatSync(badLink, { throwIfNoEntry: false })) fs.unlinkSync(badLink);
    fs.symlinkSync(outsideSecret, badLink);
    const diffOutSync = diffBackupSnapshot(fullSnap.snapshot.id, undefined, sb.opts);
    assert.equal(diffOutSync.ok, true);
    assert.equal(diffOutSync.files.some((f) => f.path === badLink), false);
    const diffOutAsync = await diffBackupSnapshotAsync(fullSnap.snapshot.id, undefined, sb.opts);
    assert.equal(diffOutAsync.ok, true);
    assert.equal(diffOutAsync.files.some((f) => f.path === badLink), false);
  }

  // Resolved undo path wins over suffix match, and ambiguous suffixes return EAMBIGUOUS
  const projRoot = path.join(sb.base, 'proj-scope');
  const projClaudeCfg = writeFile(path.join(projRoot, '.claude', 'settings.json'), '{"proj":1}\n');
  const bothEntries = [{ path: claudeCfg, kind: 'file' }, { path: projClaudeCfg, kind: 'file' }];
  const savedCwd = process.cwd();
  try {
    process.chdir(projRoot);
    const resolvedOnly = filterUndoEntriesDetailed(bothEntries, { targetPath: '.claude/settings.json' });
    assert.equal(resolvedOnly.ok, true);
    assert.deepEqual(resolvedOnly.entries.map((e) => e.path), [projClaudeCfg]);
    process.chdir(sb.base);
    const ambigSuffix = filterUndoEntriesDetailed(bothEntries, { targetPath: '.claude/settings.json' });
    assert.equal(ambigSuffix.ok, false);
    assert.equal(ambigSuffix.code, 'EAMBIGUOUS');
  } finally {
    process.chdir(savedCwd);
  }

  // `.opencode` project skill directory matches `opencode`
  const openCodeProjSkill = path.join(sb.homeDir, 'proj', '.opencode', 'skills', 'example', 'SKILL.md');
  assert.equal(matchesHarnessEntryPath(openCodeProjSkill, 'opencode', { homeDir: sb.homeDir }), true);
  assert.equal(matchesHarnessEntryPath(openCodeProjSkill, 'codex', { homeDir: sb.homeDir }), false);

  // Project path with shell metacharacters is never interpolated into executable `--cwd` redo command
  const unsafeProj = path.join(sb.base, 'proj;echo-pwned');
  const unsafeRule = writeFile(path.join(unsafeProj, 'CLAUDE.md'), '# before\n');
  const unsafeSnap = createPreMutationBackup('rules', [unsafeRule], {
    ...sb.opts,
    extraAllowedRoots: [unsafeProj],
    nowMs: new Date(2026, 11, 14, 14, 0, 0).getTime(),
  });
  assert.equal(unsafeSnap.ok, true);
  writeFile(unsafeRule, '# after\n');
  const unsafeUndo = await runHm(['undo', unsafeSnap.snapshot.id, '--cwd', unsafeProj, '--yes'], sb);
  assert.equal(unsafeUndo.status, 0, unsafeUndo.stderr);
  assert.match(unsafeUndo.stdout, /--cwd <project-dir> --yes/);
  assert.doesNotMatch(unsafeUndo.stdout, /`hm backup restore [^`]*;[^`]*`/);

  // Project override filenames match their owning harnesses
  assert.equal(matchesHarnessEntryPath(path.join(sb.base, 'repo', 'AGENTS.override.md'), 'codex', { homeDir: sb.homeDir }), true);
  assert.equal(matchesHarnessEntryPath(path.join(sb.base, 'repo', 'CLAUDE.local.md'), 'claude', { homeDir: sb.homeDir }), true);

  // Cross-snapshot resolved path in project A wins over newer suffix match in project B;
  // `--cwd ../B --path CLAUDE.md` resolves against B instead of process.cwd() (A).
  const projA = path.join(sb.base, 'projA');
  const projB = path.join(sb.base, 'projB');
  const fileA = writeFile(path.join(projA, 'CLAUDE.md'), '# A before\n');
  const fileB = writeFile(path.join(projB, 'CLAUDE.md'), '# B before\n');
  const snapA = createPreMutationBackup('rules', [fileA], { ...sb.opts, extraAllowedRoots: [projA], nowMs: new Date(2026, 11, 14, 15, 0, 0).getTime() });
  const snapB = createPreMutationBackup('rules', [fileB], { ...sb.opts, extraAllowedRoots: [projB], nowMs: new Date(2026, 11, 14, 15, 5, 0).getTime() });
  assert.equal(snapA.ok && snapB.ok, true);
  const foundA = findUndoBackupSnapshot({ ...sb.opts, targetPath: 'CLAUDE.md', cwd: projA });
  assert.equal(foundA.ok, true);
  assert.equal(foundA.snapshot.id, snapA.snapshot.id, 'older exact match in projA must beat newer suffix match in projB');

  const snapAB = createPreMutationBackup('rules', [fileA, fileB], { ...sb.opts, extraAllowedRoots: [projA, projB], nowMs: new Date(2026, 11, 14, 15, 10, 0).getTime() });
  assert.equal(snapAB.ok, true);
  writeFile(fileA, '# A after\n');
  writeFile(fileB, '# B after\n');
  const cwdBUndo = await runHm(['undo', snapAB.snapshot.id, '--cwd', projB, '--path', 'CLAUDE.md', '--yes'], sb, {}, { cwd: projA });
  assert.equal(cwdBUndo.status, 0, cwdBUndo.stderr);
  assert.equal(fs.readFileSync(fileB, 'utf8'), '# B before\n', '--cwd projB must restore projB/CLAUDE.md');
  assert.equal(fs.readFileSync(fileA, 'utf8'), '# A after\n', 'projA/CLAUDE.md must remain untouched');

  // Unmanaged parent directory symlink (`~/.claude` -> custom dir) is refused by `hm undo`
  const customDir = path.join(sb.base, 'user-custom-claude');
  const extraUserFile = writeFile(path.join(customDir, 'notes.txt'), 'keep me\n');
  const savedClaudeDir = path.join(sb.homeDir, '.claude');
  const backupClaudeTmp = path.join(sb.base, 'claude-real-backup');
  fs.renameSync(savedClaudeDir, backupClaudeTmp);
  fs.symlinkSync(customDir, savedClaudeDir, DIR_LINK_TYPE);
  const unmanagedRefused = await runHm(['undo', snap1.snapshot.id, '--yes'], sb);
  assert.equal(unmanagedRefused.status, 1);
  assert.match(unmanagedRefused.stderr, /unmanaged parent directory symlink/i);
  assert.equal(fs.lstatSync(savedClaudeDir).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(extraUserFile, 'utf8'), 'keep me\n');
  fs.unlinkSync(savedClaudeDir);
  fs.renameSync(backupClaudeTmp, savedClaudeDir);

  // `expectedPreviewState` aborts with ECONFLICT if a missing file is created between preview and apply
  fs.unlinkSync(openCodeAgents);
  const dryCreate = restoreBackupSnapshot(snap1.snapshot.id, { ...sb.opts, targetPaths: [openCodeAgents], dryRun: true });
  assert.equal(dryCreate.ok, true);
  assert.equal(dryCreate.restored[0].action, 'create');
  // Another process creates the file while prompt is open:
  writeFile(openCodeAgents, '# created concurrently\n');
  const conflictCreate = restoreBackupSnapshot(snap1.snapshot.id, {
    ...sb.opts,
    targetPaths: [openCodeAgents],
    expectedPreviewState: dryCreate.restored,
    dryRun: false,
  });
  assert.equal(conflictCreate.ok, false);
  assert.equal(conflictCreate.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(openCodeAgents, 'utf8'), '# created concurrently\n');

  // Unknown harness selectors are rejected with EINVAL instead of widening to a first-segment match
  assert.equal(normalizeUndoHarnessId('claude-test'), '');
  assert.equal(normalizeUndoHarnessId('claude-code'), 'claude');
  assert.equal(normalizeUndoHarnessId('codex-cli'), 'codex');
  assert.equal(normalizeUndoHarnessId('agy'), 'antigravity');
  assert.equal(matchesHarnessEntryPath(claudeCfg, 'claude-test', { homeDir: sb.homeDir }), false);
  writeFile(claudeCfg, '{"claude":99}\n');
  const badHarness = await runHm(['undo', '--harness', 'claude-test', '--yes'], sb);
  assert.equal(badHarness.status, 2);
  assert.match(badHarness.stderr, /unknown --harness/i);
  assert.equal(fs.readFileSync(claudeCfg, 'utf8'), '{"claude":99}\n', 'unknown --harness must never restore Claude files');

  // Preserve exact path casing on case-sensitive POSIX filesystems while honoring case-insensitive Windows semantics
  const upperClaudeDirFile = path.join(sb.homeDir, '.CLAUDE', 'settings.json');
  const lowerClaudeMd = path.join(sb.base, 'repo', 'claude.md');
  const canonicalClaudeMd = path.join(sb.base, 'repo', 'CLAUDE.md');
  const macClaudeDesktop = path.join(sb.homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  const xdgClaudeDesktop = path.join(sb.homeDir, '.config', 'Claude', 'claude_desktop_config.json');
  assert.equal(matchesHarnessEntryPath(upperClaudeDirFile, 'claude', { homeDir: sb.homeDir, caseInsensitive: false }), false);
  assert.equal(matchesHarnessEntryPath(lowerClaudeMd, 'claude', { homeDir: sb.homeDir, caseInsensitive: false }), false);
  assert.equal(matchesHarnessEntryPath(canonicalClaudeMd, 'claude', { homeDir: sb.homeDir, caseInsensitive: false }), true);
  assert.equal(matchesHarnessEntryPath(macClaudeDesktop, 'claude', { homeDir: sb.homeDir, caseInsensitive: false }), true);
  assert.equal(matchesHarnessEntryPath(xdgClaudeDesktop, 'claude', { homeDir: sb.homeDir, caseInsensitive: false }), true);
  assert.equal(matchesHarnessEntryPath(upperClaudeDirFile, 'claude', { homeDir: sb.homeDir, caseInsensitive: true }), true);
  assert.equal(matchesHarnessEntryPath(lowerClaudeMd, 'claude', { homeDir: sb.homeDir, caseInsensitive: true }), true);

  // Most specific (longest) configured harness root wins when CLAUDE_CONFIG_DIR is nested inside CODEX_HOME
  const nestedRoot = path.join(sb.homeDir, 'profiles', 'shared');
  const nestedClaudeDir = path.join(nestedRoot, 'claude-sub');
  const nestedClaudeFile = path.join(nestedClaudeDir, 'settings.json');
  const nestedCodexFile = path.join(nestedRoot, 'config.toml');
  const nestedEnv = { CODEX_HOME: nestedRoot, CLAUDE_CONFIG_DIR: nestedClaudeDir };
  assert.equal(matchesHarnessEntryPath(nestedClaudeFile, 'claude', { homeDir: sb.homeDir, env: nestedEnv }), true);
  assert.equal(matchesHarnessEntryPath(nestedClaudeFile, 'codex', { homeDir: sb.homeDir, env: nestedEnv }), false);
  assert.equal(matchesHarnessEntryPath(nestedCodexFile, 'codex', { homeDir: sb.homeDir, env: nestedEnv }), true);
  assert.equal(matchesHarnessEntryPath(nestedCodexFile, 'claude', { homeDir: sb.homeDir, env: nestedEnv }), false);

  // Permission change between preview and apply aborts both sync & async restore with ECONFLICT (POSIX)
  if (process.platform !== 'win32') {
    writeFile(claudeCfg, '{"claude":77}\n');
    fs.chmodSync(claudeCfg, 0o644);
    const modeDry = restoreBackupSnapshot(snap1.snapshot.id, { ...sb.opts, targetPaths: [claudeCfg], dryRun: true });
    assert.equal(modeDry.ok, true);
    assert.equal(modeDry.restored[0].previewState.liveMode, 0o644);
    fs.chmodSync(claudeCfg, 0o600);
    const modeConflictSync = restoreBackupSnapshot(snap1.snapshot.id, {
      ...sb.opts,
      targetPaths: [claudeCfg],
      expectedPreviewState: modeDry.restored,
      dryRun: false,
    });
    assert.equal(modeConflictSync.ok, false);
    assert.equal(modeConflictSync.code, 'ECONFLICT');
    assert.match(modeConflictSync.error, /permissions changed/i);
    assert.equal(fs.statSync(claudeCfg).mode & 0o777, 0o600, 'chmod 0600 must be preserved after sync ECONFLICT');

    const modeConflictAsync = await restoreBackupSnapshotAsync(snap1.snapshot.id, {
      ...sb.opts,
      targetPaths: [claudeCfg],
      expectedPreviewState: modeDry.restored,
      dryRun: false,
    });
    assert.equal(modeConflictAsync.ok, false);
    assert.equal(modeConflictAsync.code, 'ECONFLICT');
    assert.match(modeConflictAsync.error, /permissions changed/i);
    assert.equal(fs.statSync(claudeCfg).mode & 0o777, 0o600, 'chmod 0600 must be preserved after async ECONFLICT');
  }

  // Round-2 review fixes:
  // 1) `auto:dotfiles-link` must verify live ancestor directory link against dotfiles-state.json
  const preDotfiles = createPreMutationBackup('dotfiles-link', [claudeCfg], {
    ...sb.opts,
    nowMs: new Date(2026, 11, 14, 16, 0, 0).getTime(),
  });
  assert.equal(preDotfiles.ok, true);
  const customDotDir = path.join(sb.base, 'user-moved-claude');
  const keepNote = writeFile(path.join(customDotDir, 'user-only.txt'), 'keep\n');
  const savedClaudeDir2 = path.join(sb.homeDir, '.claude');
  const savedClaudeBak2 = path.join(sb.base, 'claude-real-bak-2');
  fs.renameSync(savedClaudeDir2, savedClaudeBak2);
  fs.symlinkSync(customDotDir, savedClaudeDir2, DIR_LINK_TYPE);
  const dotRefused = await runHm(['undo', preDotfiles.snapshot.id, '--yes'], sb);
  assert.equal(dotRefused.status, 1);
  assert.match(dotRefused.stderr, /unmanaged parent directory symlink/i);
  assert.equal(fs.lstatSync(savedClaudeDir2).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(keepNote, 'utf8'), 'keep\n');
  fs.unlinkSync(savedClaudeDir2);
  fs.renameSync(savedClaudeBak2, savedClaudeDir2);

  // 2) `verifyPreRestoreAgainstPreview` catches hash/mode drift between preview check and Pass 2 pre-restore capture
  const driftPath = claudeCfg;
  const planStub = [{ path: driftPath, liveExists: true }];
  const previewStub = [{ path: driftPath, previewState: { liveExists: true, liveSha256: 'a'.repeat(64), liveMode: 0o644 } }];
  const hashDrift = verifyPreRestoreAgainstPreview(
    planStub,
    [{ kind: 'file', path: driftPath, sha256: 'b'.repeat(64), mode: 0o644 }],
    { expectedPreviewState: previewStub },
    (p) => p,
    '20261214T160500Z-abcdef12'
  );
  assert.equal(hashDrift.ok, false);
  assert.equal(hashDrift.code, 'ECONFLICT');
  const modeDrift = verifyPreRestoreAgainstPreview(
    planStub,
    [{ kind: 'file', path: driftPath, sha256: 'a'.repeat(64), mode: 0o444 }],
    { expectedPreviewState: previewStub },
    (p) => p,
    '20261214T160500Z-abcdef12'
  );
  assert.equal(modeDrift.ok, false);
  assert.equal(modeDrift.code, 'ECONFLICT');
  if (process.platform !== 'win32') {
    const posixModeDrift = verifyPreRestoreAgainstPreview(
      planStub,
      [{ kind: 'file', path: driftPath, sha256: 'a'.repeat(64), mode: 0o600 }],
      { expectedPreviewState: previewStub },
      (p) => p,
      '20261214T160500Z-abcdef12'
    );
    assert.equal(posixModeDrift.ok, false);
    assert.equal(posixModeDrift.code, 'ECONFLICT');
  }
  const cleanPre = verifyPreRestoreAgainstPreview(
    planStub,
    [{ kind: 'file', path: driftPath, sha256: 'a'.repeat(64), mode: 0o644 }],
    { expectedPreviewState: previewStub },
    (p) => p,
    '20261214T160500Z-abcdef12'
  );
  assert.equal(cleanPre.ok, true);
  assert.equal(cleanPre.expectedHashes.get(driftPath), 'a'.repeat(64));
  assert.equal(cleanPre.expectedModes.get(driftPath), process.platform === 'win32' ? 0o200 : 0o644);

  // 3) Descendants of skipped directories are treated as unknown rather than post-snapshot additions
  const skippedDir = path.join(sb.homeDir, '.claude', 'hooks');
  const hookChild = writeFile(path.join(skippedDir, 'pre-tool.sh'), '#!/bin/sh\necho ok\n');
  const syncAddedFiltered = buildAddedDiffEntriesFromTargets(
    [{ path: hookChild }],
    new Set(),
    (p) => p,
    {
      id: snap1.snapshot.id,
      opts: sb.opts,
      refusedDiffEntry: () => null,
      readFileSingleFd: () => ({ status: 'file', buffer: Buffer.from('#!/bin/sh\n') }),
      maxFileBytes: 1024 * 1024,
      isBinaryBuffer: () => false,
      redactForBackupDiff: (t) => t,
      skippedPrefixes: [skippedDir],
    }
  );
  assert.deepEqual(syncAddedFiltered, [], 'sync diff must exclude descendants of skipped directories');
  const asyncAddedFiltered = await buildAddedDiffEntriesFromTargetsAsync(
    [{ path: hookChild }],
    new Set(),
    (p) => p,
    {
      id: snap1.snapshot.id,
      opts: sb.opts,
      refusedDiffEntry: () => null,
      readFileSingleFdAsync: async () => ({ status: 'file', buffer: Buffer.from('#!/bin/sh\n') }),
      maxFileBytes: 1024 * 1024,
      isBinaryBuffer: () => false,
      redactForBackupDiff: (t) => t,
      skippedPrefixes: [skippedDir],
    }
  );
  assert.equal(asyncAddedFiltered.aborted, false);
  assert.deepEqual(asyncAddedFiltered.entries, [], 'async diff must exclude descendants of skipped directories');

  // 4) Standalone `pruneBackupStoreAsync` honors cancellation before removing manifests
  const prePruneSnapshots = fs.readdirSync(path.join(sb.backupDir, 'snapshots')).filter((f) => f.endsWith('.json'));
  const pruneAc = new AbortController();
  let prunePromise;
  await tryWithBackupStoreLock(sb.opts, async () => {
    prunePromise = pruneBackupStoreAsync({ ...sb.opts, maxSnapshots: 1, includeManual: true, lockTimeoutMs: 2000, signal: pruneAc.signal });
    await new Promise((r) => setTimeout(r, 25));
    pruneAc.abort();
    return { ok: true };
  });
  const pruneAborted = await prunePromise;
  assert.equal(pruneAborted.ok, false);
  assert.equal(pruneAborted.code, 'EABORTED');
  const postPruneSnapshots = fs.readdirSync(path.join(sb.backupDir, 'snapshots')).filter((f) => f.endsWith('.json'));
  assert.equal(postPruneSnapshots.length, prePruneSnapshots.length, 'aborted standalone prune must not delete manifests');

  // 5) Creation-only undo prompt does not promise a pre-restore safety snapshot
  const missingOnlyFile = writeFile(path.join(sb.homeDir, '.claude', 'recreate-only.json'), '{"recreate":1}\n');
  const createOnlySnap = createPreMutationBackup('config', [missingOnlyFile], {
    ...sb.opts,
    nowMs: new Date(2026, 11, 14, 16, 15, 0).getTime(),
  });
  assert.equal(createOnlySnap.ok, true);
  fs.unlinkSync(missingOnlyFile);
  const { PassThrough } = await import('node:stream');
  const savedHomeEnv = process.env.HOME;
  const savedUserProfileEnv = process.env.USERPROFILE;
  const savedHmBackupDir = process.env.HM_BACKUP_DIR;
  const savedHmConfigDir = process.env.HM_CONFIG_DIR;
  let promptBuf = '';
  const reportedErrors = [];
  try {
    process.env.HOME = sb.homeDir;
    process.env.USERPROFILE = sb.homeDir;
    process.env.HM_BACKUP_DIR = sb.backupDir;
    process.env.HM_CONFIG_DIR = sb.configDir;
    const fakeIn = Object.assign(new PassThrough(), { isTTY: true });
    const fakeOut = Object.assign(new PassThrough(), { isTTY: true });
    fakeOut.on('data', (chunk) => { promptBuf += String(chunk); });
    fakeIn.end('n\n');
    await runBackupRollback(
      { flags: new Set(), positional: [], stdin: fakeIn, stdout: fakeOut, stderr: fakeOut, env: {}, noInput: false, activity: { set() {} } },
      { aliasCommand: 'hm undo', hasExplicitRef: true, ref: createOnlySnap.snapshot.id, reportError: (_ctx, res) => { reportedErrors.push(res); } }
    );
  } finally {
    if (savedHomeEnv === undefined) delete process.env.HOME; else process.env.HOME = savedHomeEnv;
    if (savedUserProfileEnv === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfileEnv;
    if (savedHmBackupDir === undefined) delete process.env.HM_BACKUP_DIR; else process.env.HM_BACKUP_DIR = savedHmBackupDir;
    if (savedHmConfigDir === undefined) delete process.env.HM_CONFIG_DIR; else process.env.HM_CONFIG_DIR = savedHmConfigDir;
  }
  assert.deepEqual(reportedErrors, []);
  assert.match(promptBuf, /No pre-restore snapshot will be created/i);
  assert.doesNotMatch(promptBuf, /A pre-restore safety snapshot will be created first/i);
});

test('#645 round-3 high-effort review fixes: volume casing, diff scope/errors/backslashes, leaf/skill ownership, binary assets, oversized preview, TUI busy/partial-prune/CJK', async (t) => {
  const sb = createSandbox(t);
  const claudeCfg = writeFile(path.join(sb.homeDir, '.claude', 'settings.json'), '{"ok":1}\n');

  // 1) Volume-aware path resolution on case-insensitive macOS/Windows beats suffix match in another project
  const ciProjA = path.join(sb.base, 'ci-proj-a');
  const ciProjB = path.join(sb.base, 'ci-proj-b');
  const upperA = writeFile(path.join(ciProjA, 'README.md'), '# A\n');
  const lowerB = writeFile(path.join(ciProjB, 'readme.md'), '# B\n');
  const sameInode = (() => {
    try {
      const a = fs.lstatSync(upperA);
      const probe = fs.lstatSync(path.join(ciProjA, 'readme.md'));
      return a.dev === probe.dev && a.ino === probe.ino;
    } catch {
      return false;
    }
  })();
  const ciFilter = filterUndoEntriesDetailed(
    [{ path: upperA, kind: 'file' }, { path: lowerB, kind: 'file' }],
    { targetPath: 'readme.md', cwd: ciProjA }
  );
  if (sameInode) {
    assert.equal(ciFilter.ok, true);
    assert.deepEqual(ciFilter.entries.map((e) => e.path), [upperA], 'case-insensitive volume must prefer local README.md over /other/readme.md');
  } else {
    assert.equal(ciFilter.ok, true);
    assert.deepEqual(ciFilter.entries.map((e) => e.path), [lowerB], 'case-sensitive volume must preserve exact casing');
  }

  // 2) Full-snapshot diff stays inside capture scope: omitted configDir never leaks host config, switched CODEX_HOME never appears as added
  const codexProfA = path.join(sb.base, 'codex-a');
  const codexProfB = path.join(sb.base, 'codex-b');
  writeFile(path.join(codexProfA, 'config.toml'), 'model = "a"\n');
  writeFile(path.join(codexProfB, 'config.toml'), 'model = "b"\n');
  const scopedSnap = createBackupSnapshot({ ...sb.opts, codexHome: codexProfA, trigger: 'manual' });
  assert.equal(scopedSnap.ok, true, scopedSnap.error);
  const diffNoConfigDir = diffBackupSnapshot(scopedSnap.snapshot.id, undefined, { homeDir: sb.homeDir, backupDir: sb.backupDir });
  assert.equal(diffNoConfigDir.ok, true);
  assert.equal(diffNoConfigDir.files.some((f) => f.status === 'added'), false, 'omitted configDir must not leak host config as added');
  const diffSwitchedCodexSync = diffBackupSnapshot(scopedSnap.snapshot.id, undefined, { ...sb.opts, codexHome: codexProfB });
  assert.equal(diffSwitchedCodexSync.ok, true);
  assert.equal(
    diffSwitchedCodexSync.files.some((f) => f.path.includes('codex-b')),
    false,
    'switched CODEX_HOME must not appear as post-snapshot added file in sync diff'
  );
  const diffSwitchedCodexAsync = await diffBackupSnapshotAsync(scopedSnap.snapshot.id, undefined, { ...sb.opts, codexHome: codexProfB });
  assert.equal(diffSwitchedCodexAsync.ok, true);
  assert.equal(
    diffSwitchedCodexAsync.files.some((f) => f.path.includes('codex-b')),
    false,
    'switched CODEX_HOME must not appear as post-snapshot added file in async diff'
  );

  // 3) Leaf symlink ownership check refuses unmanaged leaf symlink replacement during `hm undo`
  const preCfg = createPreMutationBackup('config', [claudeCfg], { ...sb.opts, nowMs: new Date(2026, 11, 14, 17, 0, 0).getTime() });
  assert.equal(preCfg.ok, true);
  if (process.platform !== 'win32') {
    const userLinkTarget = writeFile(path.join(sb.base, 'user-custom.json'), '{"mine":true}\n');
    fs.unlinkSync(claudeCfg);
    fs.symlinkSync(userLinkTarget, claudeCfg);
    const leafRefused = await runHm(['undo', preCfg.snapshot.id, '--yes'], sb);
    assert.equal(leafRefused.status, 1);
    assert.match(leafRefused.stderr, /unmanaged symlink/i);
    assert.equal(fs.lstatSync(claudeCfg).isSymbolicLink(), true, 'unmanaged leaf symlink must remain intact');
    fs.unlinkSync(claudeCfg);
    writeFile(claudeCfg, '{"ok":1}\n');
  }

  // 4) Skill-sync ownership accepts `--source claude --strategy link` recorded pair and rejects unrelated snapshots into ~/.agents/skills
  const claudeSrcSkill = path.join(sb.homeDir, '.claude', 'skills', 'src-skill');
  const codexDestSkill = path.join(sb.homeDir, '.codex', 'skills', 'src-skill');
  writeFile(path.join(claudeSrcSkill, 'SKILL.md'), '# claude source\n');
  const codexSkillMd = writeFile(path.join(codexDestSkill, 'SKILL.md'), '# codex original\n');
  const preSrcSync = createPreMutationBackup('skills-sync', [codexDestSkill], { ...sb.opts, nowMs: new Date(2026, 11, 14, 17, 5, 0).getTime() });
  assert.equal(preSrcSync.ok, true);
  writeFile(
    path.join(sb.backupDir, 'skill-sync-manifest-2026-12-14-src0001.json'),
    JSON.stringify({
      action: 'skills-sync',
      timestamp: '2026-12-14T17:05:00.000Z',
      backupId: preSrcSync.snapshot.id,
      skills: [{ name: 'src-skill', strategy: 'link', canonicalDir: claudeSrcSkill, targets: [codexDestSkill] }],
      backedUpFileCount: 1,
      manifestOnlyFiles: [],
    }, null, 2) + '\n'
  );
  fs.rmSync(codexDestSkill, { recursive: true, force: true });
  fs.symlinkSync(claudeSrcSkill, codexDestSkill, DIR_LINK_TYPE);
  const undoClaudeSource = await runHm(['undo', preSrcSync.snapshot.id, '--yes'], sb);
  assert.equal(undoClaudeSource.status, 0, undoClaudeSource.stderr);
  assert.equal(fs.lstatSync(codexDestSkill).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(codexSkillMd, 'utf8'), '# codex original\n');

  // Unrelated snapshot (`auto:config`) must NOT detach a manual link into `~/.agents/skills`
  const agentsCanon = path.join(sb.homeDir, '.agents', 'skills', 'manual-skill');
  const claudeManualSkill = path.join(sb.homeDir, '.claude', 'skills', 'manual-skill');
  writeFile(path.join(agentsCanon, 'SKILL.md'), '# canon\n');
  writeFile(path.join(claudeManualSkill, 'SKILL.md'), '# local\n');
  const preUnrelated = createPreMutationBackup('config', [claudeManualSkill], { ...sb.opts, nowMs: new Date(2026, 11, 14, 17, 6, 0).getTime() });
  assert.equal(preUnrelated.ok, true);
  fs.rmSync(claudeManualSkill, { recursive: true, force: true });
  fs.symlinkSync(agentsCanon, claudeManualSkill, DIR_LINK_TYPE);
  const unrelatedRefused = await runHm(['undo', preUnrelated.snapshot.id, '--yes'], sb);
  assert.equal(unrelatedRefused.status, 1);
  assert.match(unrelatedRefused.stderr, /unmanaged parent directory symlink/i);
  assert.equal(fs.lstatSync(claudeManualSkill).isSymbolicLink(), true);

  // 5) Skill-sync manifest with binary/manifest-only asset refuses undo detach so the asset is never dropped
  const binSkillTarget = path.join(sb.homeDir, '.codex', 'skills', 'bin-skill');
  const binSkillCanon = path.join(sb.homeDir, '.agents', 'skills', 'bin-skill');
  writeFile(path.join(binSkillTarget, 'SKILL.md'), '# bin local\n');
  writeFile(path.join(binSkillCanon, 'SKILL.md'), '# bin canon\n');
  const preBinSync = createPreMutationBackup('skills-sync', [binSkillTarget], { ...sb.opts, nowMs: new Date(2026, 11, 14, 17, 10, 0).getTime() });
  assert.equal(preBinSync.ok, true);
  writeFile(
    path.join(sb.backupDir, 'skill-sync-manifest-2026-12-14-bin0001.json'),
    JSON.stringify({
      action: 'skills-sync',
      timestamp: '2026-12-14T17:10:00.000Z',
      backupId: preBinSync.snapshot.id,
      skills: [{ name: 'bin-skill', strategy: 'link', canonicalDir: binSkillCanon, targets: [binSkillTarget] }],
      backedUpFileCount: 1,
      manifestOnlyFiles: [{ path: path.join(binSkillTarget, 'assets', 'icon.png'), relPath: 'assets/icon.png', reason: 'binary' }],
    }, null, 2) + '\n'
  );
  fs.rmSync(binSkillTarget, { recursive: true, force: true });
  fs.symlinkSync(binSkillCanon, binSkillTarget, DIR_LINK_TYPE);
  const binRefused = await runHm(['undo', preBinSync.snapshot.id, '--yes'], sb);
  assert.equal(binRefused.status, 1);
  assert.match(binRefused.stderr, /manifest-only asset/i);
  assert.equal(fs.lstatSync(binSkillTarget).isSymbolicLink(), true);

  // 6) Oversized (> 2 MiB) live file cannot be hashed during preview -> undo & expectedPreviewState abort with ECONFLICT
  fs.writeFileSync(claudeCfg, 'x'.repeat(2 * 1024 * 1024 + 64));
  const oversizedDry = restoreBackupSnapshot(preCfg.snapshot.id, { ...sb.opts, targetPaths: [claudeCfg], dryRun: true });
  assert.equal(oversizedDry.ok, true);
  assert.ok(oversizedDry.restored[0].previewState.liveReadError, 'oversized preview must record liveReadError');
  const oversizedUndo = await runHm(['undo', preCfg.snapshot.id, '--yes'], sb);
  assert.equal(oversizedUndo.status, 1);
  assert.match(oversizedUndo.stderr, /could not read existing file/i);
  // Even if replaced with a smaller file during confirmation, applying the stale unhashed preview must still fail with ECONFLICT
  writeFile(claudeCfg, '{"replaced-smaller":true}\n');
  const staleOversizedSync = restoreBackupSnapshot(preCfg.snapshot.id, {
    ...sb.opts,
    targetPaths: [claudeCfg],
    expectedPreviewState: oversizedDry.restored,
    dryRun: false,
  });
  assert.equal(staleOversizedSync.ok, false);
  assert.equal(staleOversizedSync.code, 'ECONFLICT');
  const staleOversizedAsync = await restoreBackupSnapshotAsync(preCfg.snapshot.id, {
    ...sb.opts,
    targetPaths: [claudeCfg],
    expectedPreviewState: oversizedDry.restored,
    dryRun: false,
  });
  assert.equal(staleOversizedAsync.ok, false);
  assert.equal(staleOversizedAsync.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(claudeCfg, 'utf8'), '{"replaced-smaller":true}\n');

  // 7) Live discovery read-error is propagated as status:'error' while intentional exclusions stay ignored
  const discErrs = buildLiveDiscoveryErrorEntries(
    [
      { path: path.join(sb.homeDir, '.claude', 'hooks'), reason: 'read-error' },
      { path: path.join(sb.homeDir, '.claude', 'node_modules'), reason: 'excluded-dir' },
      { path: path.join(sb.homeDir, '.claude', '.credentials.json'), reason: 'protected-auth' },
    ],
    new Set(),
    [],
    (p) => p
  );
  assert.equal(discErrs.length, 1);
  assert.equal(discErrs[0].status, 'error');
  assert.equal(discErrs[0].error, 'read-error');

  // 8) POSIX literal backslash in skipped path must not hide slash-separated added path
  if (process.platform !== 'win32') {
    const slashAdded = writeFile(path.join(sb.base, 'bs-test', 'a', 'b'), 'hello\n');
    const literalBackslashSkipped = path.join(sb.base, 'bs-test', 'a\\b');
    const resBs = buildAddedDiffEntriesFromTargets(
      [{ path: slashAdded }],
      new Set(),
      (p) => p,
      {
        id: preCfg.snapshot.id,
        opts: sb.opts,
        refusedDiffEntry: () => null,
        readFileSingleFd: () => ({ status: 'file', buffer: Buffer.from('hello\n') }),
        maxFileBytes: 1024 * 1024,
        isBinaryBuffer: () => false,
        redactForBackupDiff: (s) => s,
        skippedPrefixes: [literalBackslashSkipped],
      }
    );
    assert.equal(resBs.length, 1, 'skipped POSIX `a\\b` must not hide added `a/b`');
  }

  // 9) TUI registers pending backup ops before setImmediate yield, and refreshes modal on partial prune error
  let trackedCtrl = null;
  let exportStarted = false;
  const notices = [];
  const tuiState = { config: {}, backupModal: null, confirm: null };
  const tuiRuntime = { exited: false };
  const tuiCore = {
    beginBusy: () => {},
    endBusy: () => {},
    render: () => {},
    setNotice: (kind, msg) => notices.push({ kind, msg }),
    trackActiveBackupRestore: (p, ctrl) => { trackedCtrl = ctrl; return p; },
  };
  const actions = createTuiActions({
    state: tuiState,
    runtime: tuiRuntime,
    services: {
      listBackupSnapshots: async () => ({ ok: true, snapshots: [{ id: preCfg.snapshot.id, createdAt: preCfg.snapshot.createdAt, trigger: 'manual', entryCount: 1, totalBytes: 10 }] }),
      exportBackupSnapshot: async () => { exportStarted = true; return { ok: true, exported: [] }; },
      pruneBackupStore: async () => ({ ok: false, code: 'EIO', error: 'Failed to delete 1 manifest', prunedSnapshots: ['20261214T100000Z-11111111'] }),
    },
    core: tuiCore,
  });
  const bm = createBackupModalState({ snapshots: [{ id: '20261214T100000Z-11111111', createdAt: preCfg.snapshot.createdAt, trigger: 'manual', entryCount: 1, totalBytes: 10 }] });
  tuiState.backupModal = bm;
  bm.promptMode = 'export';
  bm.promptSnapshotId = preCfg.snapshot.id;
  // Abort synchronously right after calling submitBackupExportAction (before setImmediate runs!)
  const exportCall = actions.submitBackupExportAction(bm, './out-cancel', true);
  assert.ok(trackedCtrl, 'trackActiveBackupRestore must be registered synchronously before setImmediate');
  trackedCtrl.abort();
  await exportCall;
  assert.equal(exportStarted, false, 'aborted op must not start after setImmediate');

  // Partial prune error refreshes snapshot list and reports removed count
  actions.confirmPruneBackups(bm);
  await tuiState.confirm.onConfirm({ toggles: [] });
  assert.equal(bm.snapshots[0].id, preCfg.snapshot.id, 'modal snapshots must refresh after partial prune error');
  assert.ok(notices.some((n) => n.kind === 'error' && /Pruned 1 snapshot\(s\) before error/i.test(n.msg)), `expected partial prune notice, got ${JSON.stringify(notices)}`);

  // 10) CJK export path clipping at 60 cols keeps `/END` and cursor `_` visible
  const cjkBm = createBackupModalState({ snapshots: bm.snapshots });
  cjkBm.promptMode = 'export';
  cjkBm.promptRedact = true;
  cjkBm.promptBuffer = '/Users/测试目录/日本語パス/한글경로/很长的目录名/END';
  const rendered60 = stripAnsi(renderBackupModal(cjkBm, 60, 20, { nowMs: Date.now() }).lines.join('\n'));
  assert.match(rendered60, /\/END_/, '60-column CJK export prompt must keep /END and cursor _ visible');
});

test('#645 Copilot review fixes: mcp-backup exclusion, lexical skill scope, diff policy/roots/path/errors, dotfiles creation & repo-switch undo, sidecar GC, CLI/TUI parity', async (t) => {
  const sb = createSandbox(t);

  // 1) `auto:mcp-backup` is excluded from default undo candidates
  assert.equal(isPreOpTrigger('auto:mcp-backup'), false);
  assert.equal(isPreOpTrigger('auto:periodic'), false);
  assert.equal(isPreOpTrigger('auto:dotfiles-link'), true);
  const cfgFile = writeFile(path.join(sb.homeDir, '.claude', 'settings.json'), '{"v":1}\n');
  const opSnap = createPreMutationBackup('config', [cfgFile], { ...sb.opts, nowMs: new Date(2026, 11, 14, 10, 0, 0).getTime() });
  assert.equal(opSnap.ok, true);
  const mcpSnap = createBackupSnapshot({ ...sb.opts, trigger: 'auto:mcp-backup', targets: [cfgFile], nowMs: new Date(2026, 11, 14, 11, 0, 0).getTime() });
  assert.equal(mcpSnap.ok, true);
  const defaultFound = findUndoBackupSnapshot(sb.opts);
  assert.equal(defaultFound.ok, true);
  assert.equal(defaultFound.snapshot.id, opSnap.snapshot.id, 'default undo must skip auto:mcp-backup');

  // 2) Shared canonical skill dir: lexical --path for Claude selects ONLY Claude and keeps Codex outside detach scope
  const canonicalSkill = path.join(sb.homeDir, '.agents', 'skills', 'shared-sk');
  writeFile(path.join(canonicalSkill, 'SKILL.md'), '# canonical\n');
  const claudeSkillLink = path.join(sb.homeDir, '.claude', 'skills', 'shared-sk');
  const codexSkillLink = path.join(sb.homeDir, '.codex', 'skills', 'shared-sk');
  fs.mkdirSync(path.dirname(claudeSkillLink), { recursive: true });
  fs.mkdirSync(path.dirname(codexSkillLink), { recursive: true });
  fs.symlinkSync(canonicalSkill, claudeSkillLink, DIR_LINK_TYPE);
  fs.symlinkSync(canonicalSkill, codexSkillLink, DIR_LINK_TYPE);
  const skillEntries = [
    { path: path.join(claudeSkillLink, 'SKILL.md'), kind: 'file' },
    { path: path.join(codexSkillLink, 'SKILL.md'), kind: 'file' },
  ];
  const claudeFiltered = filterUndoEntriesDetailed(skillEntries, { targetPath: claudeSkillLink });
  assert.equal(claudeFiltered.ok, true);
  assert.deepEqual(claudeFiltered.entries.map((e) => e.path), [path.join(claudeSkillLink, 'SKILL.md')]);
  const claudeChildFiltered = filterUndoEntriesDetailed(skillEntries, { targetPath: path.join(claudeSkillLink, 'SKILL.md') });
  assert.equal(claudeChildFiltered.ok, true);
  assert.deepEqual(claudeChildFiltered.entries.map((e) => e.path), [path.join(claudeSkillLink, 'SKILL.md')]);
  assert.equal(matchesUndoPathFilter(claudeSkillLink, claudeSkillLink, { followTargetLink: false }), true);
  assert.equal(matchesUndoPathFilter(codexSkillLink, claudeSkillLink, { followTargetLink: false }), false);

  // 3) Diff: skipSkills policy persisted & reapplied; targeted dir captureRoots; [path] added-file diff; legacy unknown scope; outside-root error; lstat error
  const preSkillFile = writeFile(path.join(sb.homeDir, '.claude', 'skills', 'existing-sk', 'SKILL.md'), '# pre-existing skill\n');
  const noSkillsSnap = createBackupSnapshot({ ...sb.opts, skipSkills: true, nowMs: new Date(2026, 11, 14, 12, 0, 0).getTime() });
  assert.equal(noSkillsSnap.ok, true);
  const noSkillsDiff = diffBackupSnapshot(noSkillsSnap.snapshot.id, undefined, sb.opts);
  assert.equal(noSkillsDiff.ok, true);
  assert.equal(noSkillsDiff.files.some((f) => f.path === preSkillFile), false, 'skipSkills snapshot diff must not label pre-existing skills as added');
  const noSkillsDiffAsync = await diffBackupSnapshotAsync(noSkillsSnap.snapshot.id, undefined, sb.opts);
  assert.equal(noSkillsDiffAsync.ok, true);
  assert.equal(noSkillsDiffAsync.files.some((f) => f.path === preSkillFile), false);

  // Targeted directory snapshot persists captureRoots & detects post-capture additions (sync + async)
  const hooksDir = path.join(sb.homeDir, '.claude', 'hooks');
  writeFile(path.join(hooksDir, 'h1.sh'), '#!/bin/sh\necho 1\n');
  const dirSnap = createBackupSnapshot({ ...sb.opts, targets: [hooksDir], nowMs: new Date(2026, 11, 14, 12, 5, 0).getTime() });
  assert.equal(dirSnap.ok, true);
  assert.ok(Array.isArray(dirSnap.snapshot.captureRoots) && dirSnap.snapshot.captureRoots.includes(hooksDir));
  const newHook = writeFile(path.join(hooksDir, 'h2.sh'), '#!/bin/sh\necho 2\n');
  const dirDiffSync = diffBackupSnapshot(dirSnap.snapshot.id, undefined, sb.opts);
  assert.equal(dirDiffSync.ok, true);
  assert.ok(dirDiffSync.files.some((f) => f.path === newHook && f.status === 'added'));
  const dirDiffScoped = diffBackupSnapshot(dirSnap.snapshot.id, hooksDir, sb.opts);
  assert.equal(dirDiffScoped.ok, true);
  assert.ok(dirDiffScoped.files.some((f) => f.path === newHook && f.status === 'added'), 'directory-scoped diff [path] must include new children');
  const dirDiffNewFile = diffBackupSnapshot(dirSnap.snapshot.id, newHook, sb.opts);
  assert.equal(dirDiffNewFile.ok, true);
  assert.ok(dirDiffNewFile.files.some((f) => f.path === newHook && f.status === 'added'), 'naming a newly added file in diff [path] must report it as added');
  const dirDiffNewFileAsync = await diffBackupSnapshotAsync(dirSnap.snapshot.id, newHook, sb.opts);
  assert.equal(dirDiffNewFileAsync.ok, true);
  assert.ok(dirDiffNewFileAsync.files.some((f) => f.path === newHook && f.status === 'added'));

  // Capture root outside current allowlist is refused at root level without exposing descendant names
  const extraRoot = path.join(sb.base, 'extra-captured-root');
  writeFile(path.join(extraRoot, 'a.json'), '{"a":1}\n');
  const extraSnap = createBackupSnapshot({ ...sb.opts, targets: [extraRoot], extraAllowedRoots: [extraRoot], nowMs: new Date(2026, 11, 14, 12, 8, 0).getTime() });
  assert.equal(extraSnap.ok, true);
  writeFile(path.join(extraRoot, 'secret-descendant-name.json'), '{"b":2}\n');
  const extraDiffNoOverride = diffBackupSnapshot(extraSnap.snapshot.id, undefined, sb.opts);
  assert.equal(extraDiffNoOverride.ok, true);
  assert.ok(extraDiffNoOverride.files.some((f) => f.path === extraRoot && f.status === 'error' && /outside-root/.test(f.error || '')));
  assert.equal(extraDiffNoOverride.files.some((f) => String(f.path || '').includes('secret-descendant-name')), false, 'outside-root captureRoot must not be traversed');

  // Legacy snapshot (no discovered/targeted fields) explicitly reports unknown scope
  const legacyId = '20261214T121000Z-11223344';
  const legacySnap = { ...dirSnap.snapshot, id: legacyId };
  delete legacySnap.targeted;
  delete legacySnap.captureRoots;
  delete legacySnap.discovered;
  fs.writeFileSync(path.join(sb.backupDir, 'snapshots', `${legacyId}.json`), JSON.stringify(legacySnap, null, 2));
  const legacyDiff = diffBackupSnapshot(legacyId, undefined, sb.opts);
  assert.equal(legacyDiff.ok, true);
  assert.equal(legacyDiff.addedFilesScope, 'unknown');
  assert.match(legacyDiff.scopeWarning || '', /discovery-scope/i);

  // Outside-root saved scope mismatch surfaces status:'error' instead of silently dropping
  const outsideRefusalEntries = buildAddedDiffEntriesFromTargets(
    [{ path: newHook }],
    new Set(),
    (p) => p,
    {
      id: dirSnap.snapshot.id,
      opts: sb.opts,
      refusedDiffEntry: (p, kind) => ({ path: p, kind, status: 'error', identical: false, error: 'Refused live diff for excluded target (outside-root)', unifiedLines: [], stats: { added: 0, removed: 0, modified: 0, unchanged: 0 } }),
      readFileSingleFd: () => ({ status: 'file', buffer: Buffer.from('x') }),
      maxFileBytes: 1024,
      isBinaryBuffer: () => false,
      redactForBackupDiff: (s) => s,
    }
  );
  assert.equal(outsideRefusalEntries.length, 1);
  assert.equal(outsideRefusalEntries[0].status, 'error');
  assert.match(outsideRefusalEntries[0].error, /outside-root/);

  // Non-ENOENT lstat failure (e.g. NUL byte triggers EINVAL) surfaces status:'error' in sync + async
  const badStatSync = buildAddedDiffEntriesFromTargets(
    [{ path: `${newHook}\0bad` }],
    new Set(),
    (p) => p,
    { id: dirSnap.snapshot.id, opts: sb.opts, refusedDiffEntry: () => null, readFileSingleFd: () => ({ status: 'skip', reason: 'not-found' }), maxFileBytes: 1024, isBinaryBuffer: () => false, redactForBackupDiff: (s) => s }
  );
  assert.equal(badStatSync.length, 1);
  assert.equal(badStatSync[0].status, 'error');
  const badStatAsync = await buildAddedDiffEntriesFromTargetsAsync(
    [{ path: `${newHook}\0bad` }],
    new Set(),
    (p) => p,
    { id: dirSnap.snapshot.id, opts: sb.opts, refusedDiffEntry: () => null, readFileSingleFdAsync: async () => ({ status: 'skip', reason: 'not-found' }), maxFileBytes: 1024, isBinaryBuffer: () => false, redactForBackupDiff: (s) => s }
  );
  assert.equal(badStatAsync.entries.length, 1);
  assert.equal(badStatAsync.entries[0].status, 'error');

  // 4) Dotfiles link creation receipts (all targets previously absent) + repo A -> repo B switch undo
  const repoA = path.join(sb.base, 'dotfiles-repo-a');
  writeFile(path.join(repoA, 'rules', 'gemini', 'GEMINI.md'), '# Repo A rules\n');
  const hostGeminiRule = path.join(sb.homeDir, '.gemini', 'GEMINI.md');
  // 4a) Fresh link where every target was previously absent -> creates snapshot with creation receipt -> hm undo removes it
  const linkFresh = linkDotfiles(repoA, { ...sb.opts, preferCopy: false });
  assert.equal(linkFresh.ok, true);
  assert.ok(linkFresh.backupSnapshotId, 'linking previously absent targets must still create a dotfiles-link snapshot with creation receipts');
  assert.equal(fs.existsSync(hostGeminiRule), true);
  const undoFresh = await runHm(['undo', linkFresh.backupSnapshotId, '--yes'], sb);
  assert.equal(undoFresh.status, 0, `undo initial creation failed: ${undoFresh.stderr}`);
  assert.equal(fs.lstatSync(hostGeminiRule, { throwIfNoEntry: false }), undefined, 'initial creation undo must remove created dotfile');

  // 4b) Link repo A, then switch to repo B -> hm undo restores prior repo A managed link
  const switchRepoA = path.join(sb.base, 'dotfiles-switch-a');
  const switchRepoB = path.join(sb.base, 'dotfiles-switch-b');
  const switchRuleA = writeFile(path.join(switchRepoA, 'rules', 'codex', 'AGENTS.md'), '# Repo A agents\n');
  writeFile(path.join(switchRepoB, 'rules', 'codex', 'AGENTS.md'), '# Repo B agents\n');
  const hostCodexRule = path.join(sb.homeDir, '.codex', 'AGENTS.md');
  const linkA = linkDotfiles(switchRepoA, { ...sb.opts, preferCopy: false });
  assert.equal(linkA.ok, true);
  assert.ok(linkA.backupSnapshotId);
  const linkB = linkDotfiles(switchRepoB, { ...sb.opts, preferCopy: false });
  assert.equal(linkB.ok, true);
  assert.ok(linkB.backupSnapshotId);
  assert.equal(fs.readFileSync(hostCodexRule, 'utf8'), '# Repo B agents\n');
  const undoB = await runHm(['undo', linkB.backupSnapshotId, '--yes'], sb);
  assert.equal(undoB.status, 0, `undo repo B failed: ${undoB.stderr}`);
  assert.equal(fs.readFileSync(hostCodexRule, 'utf8'), '# Repo A agents\n');
  if (linkA.linked[0]?.method === 'symlink') {
    assert.equal(fs.lstatSync(hostCodexRule).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(hostCodexRule), fs.realpathSync(switchRuleA));
    const syncedState = loadDotfilesState(sb.opts);
    const codexStateEntry = Object.values(syncedState.entries || {}).find((e) => e?.targetPath === hostCodexRule);
    assert.ok(codexStateEntry && fs.realpathSync(codexStateEntry.sourcePath) === fs.realpathSync(switchRuleA), 'undo must restore dotfiles-state ownership back to repo A');
  }

  // 5) Expected undo ENOENT does NOT journal a defect in the real error journal (`errors.jsonl`)
  const journalPath = path.join(sb.configDir, ERROR_JOURNAL_FILENAME);
  const beforeJournal = fs.existsSync(journalPath) ? fs.readFileSync(journalPath, 'utf8') : '';
  const noMatchUndo = await runHm(['undo', '--action', 'nonexistent-action', '--yes'], sb);
  assert.equal(noMatchUndo.status, 1);
  const afterJournal = fs.existsSync(journalPath) ? fs.readFileSync(journalPath, 'utf8') : '';
  assert.equal(afterJournal, beforeJournal, 'expected undo ENOENT must not write to defect error journal');

  // 6) Skill-sync sidecar GC removes orphaned sidecars on delete/prune while preserving retained ones
  const sidecarKeepSnap = createPreMutationBackup('skills-sync', [cfgFile], { ...sb.opts, nowMs: new Date(2026, 11, 14, 13, 0, 0).getTime() });
  const sidecarDelSnap = createPreMutationBackup('skills-sync', [cfgFile], { ...sb.opts, nowMs: new Date(2026, 11, 14, 13, 5, 0).getTime() });
  const keepSidecar = writeFile(path.join(sb.backupDir, 'skill-sync-manifest-keep.json'), JSON.stringify({ backupId: sidecarKeepSnap.snapshot.id, skills: [] }));
  const delSidecar = writeFile(path.join(sb.backupDir, 'skill-sync-manifest-del.json'), JSON.stringify({ backupId: sidecarDelSnap.snapshot.id, skills: [] }));
  const delRes = deleteBackupSnapshot(sidecarDelSnap.snapshot.id, sb.opts);
  assert.equal(delRes.ok, true);
  assert.equal(fs.existsSync(delSidecar), false, 'deleted snapshot sidecar must be garbage-collected');
  assert.equal(fs.existsSync(keepSidecar), true, 'retained snapshot sidecar must be preserved');
  const pruneCheck = pruneBackupStore(sb.opts);
  assert.equal(pruneCheck.ok, true);
  assert.equal(fs.existsSync(keepSidecar), true);

  // 7) CLI `hm backup list` preserves [pinned] outside trigger column even for long trigger `[auto:dotfiles-link]`
  assert.equal(setBackupSnapshotPinned(linkA.backupSnapshotId, true, sb.opts).ok, true);
  const listOut = await runHm(['backup', 'list'], sb);
  assert.equal(listOut.status, 0);
  const pinnedLine = listOut.stdout.split(/\r?\n/).find((l) => l.includes(linkA.backupSnapshotId));
  assert.ok(pinnedLine && pinnedLine.includes('[auto:dotfiles-link]') && pinnedLine.includes('[pinned]'), `expected full trigger + [pinned] on list line, got: ${pinnedLine}`);

  // 8) `hm dotfiles export` records CLI activity with recovery backupId
  const exportDest = path.join(sb.base, 'dotfiles-export-dest');
  writeFile(path.join(exportDest, 'rules', 'claude', 'CLAUDE.md'), '# old exported rule\n');
  writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# live host rule\n');
  const expRun = await runHm(['dotfiles', 'export', '--source', exportDest, '--yes'], sb);
  assert.equal(expRun.status, 0, `dotfiles export failed: ${expRun.stderr}`);
  const actEntries = readActivityLog({ configDir: sb.configDir }).entries || [];
  const exportAct = actEntries.find((e) => e.action === 'dotfiles' && /hm dotfiles export/i.test(e.summary || ''));
  assert.ok(exportAct && exportAct.backupId, `dotfiles export must record activity with backupId, got: ${JSON.stringify(exportAct)}`);

  // 9) TUI fixes: 80-col & 60-col rows keep distinguishing ID suffix + local time; long note prompt shows suffix + cursor;
  // mouse handler ignores navigation during promptMode; redacted export notice reports skipped; Config/RunModal forward backupId
  const sameDaySnaps = [
    { id: '20261214T153000Z-aaaa1111', createdAt: new Date(2026, 11, 14, 15, 30, 0).toISOString(), trigger: 'manual', pinned: true, entryCount: 2, totalSizeBytes: 512, note: 'first' },
    { id: '20261214T153100Z-bbbb2222', createdAt: new Date(2026, 11, 14, 15, 31, 0).toISOString(), trigger: 'pre-restore', pinned: false, entryCount: 1, totalSizeBytes: 256, note: 'second' },
  ];
  const modalBm = createBackupModalState({ snapshots: sameDaySnaps });
  for (const w of [60, 80, 110]) {
    const plain = stripAnsi(renderBackupModal(modalBm, w, 24).lines.join('\n'));
    assert.ok(plain.includes('aaaa1111') && plain.includes('bbbb2222'), `width ${w} must retain distinguishing ID suffixes`);
    assert.ok(plain.includes('2026-12-14 15:30'), `width ${w} must retain local time label`);
  }
  modalBm.promptMode = 'note';
  modalBm.promptBuffer = 'prefix-'.repeat(20) + 'TAIL_VISIBLE';
  const noteRendered = stripAnsi(renderBackupModal(modalBm, 70, 24).lines.join('\n'));
  assert.ok(noteRendered.includes('TAIL_VISIBLE_'), 'long note prompt must keep typed suffix and cursor visible');

  // Mouse handler ignores real wheel (`btn: 65`) and left-click (`btn: 0`) events while promptMode is active,
  // and navigates normally once promptMode is cleared.
  let openedFiles = false;
  const mouseState = { backupModal: modalBm, mouseEnabled: true };
  const mouseHandler = createMouseHandler({
    state: mouseState,
    runtime: { lastHitMap: { backupMaxScroll: 5, modalItems: [{ idx: 1, rowStart: 1, rowEnd: 5, startCol: 1, endCol: 40 }], backupBounds: { startCol: 1, endCol: 70, startRow: 1, endRow: 24 } } },
    services: {},
    io: {},
    actionMenu: {},
    core: { render: () => {}, isSmallTerminal: () => false },
    actions: { openBackupSnapshotFiles: () => { openedFiles = true; } },
  });
  await mouseHandler({ btn: 65, col: 10, row: 3, release: false });
  await mouseHandler({ btn: 0, col: 10, row: 3, release: false });
  assert.equal(modalBm.selectedSnap, 0, 'mouse must not change selectedSnap while promptMode is active');
  assert.equal(openedFiles, false, 'mouse must not open files while promptMode is active');
  modalBm.promptMode = null;
  await mouseHandler({ btn: 0, col: 10, row: 3, release: false });
  assert.equal(modalBm.selectedSnap, 1, 'mouse click must select row once promptMode is closed');
  await mouseHandler({ btn: 0, col: 10, row: 3, release: false });
  assert.equal(openedFiles, true, 'second click on selected row must open files once promptMode is closed');

  // Redacted TUI export warns when files are skipped, and ConfigController/RunModalController persist backupId in activity.jsonl
  const tuiNotices = [];
  const prevHmConfigDir = process.env.HM_CONFIG_DIR;
  process.env.HM_CONFIG_DIR = sb.configDir;
  try {
    const actState = { config: { activityLogEnabled: true }, backupModal: modalBm, confirm: null };
    const tuiActs = createTuiActions({
      state: actState,
      runtime: { exited: false },
      services: {
        exportBackupSnapshot: async () => ({ ok: true, redacted: true, destDir: '/tmp/out', exported: [], skipped: [{ path: '/a', reason: 'redaction-failed' }] }),
        restoreBackupSnapshot: async () => ({ ok: false, error: 'disk error', preRestoreSnapshotId: '20261214T160000Z-feedface', restored: [{ path: '/a' }] }),
      },
      core: { render: () => {}, setNotice: (lvl, msg) => tuiNotices.push({ lvl, msg }), invalidateInventory: () => {} },
    });
    modalBm.promptMode = 'export';
    modalBm.promptSnapshotId = sameDaySnaps[0].id;
    await tuiActs.submitBackupExportAction(modalBm, '/tmp/out', true);
    assert.ok(tuiNotices.some((n) => n.lvl === 'warn' && /1 skipped.*redaction-failed/i.test(n.msg)), `expected skipped export warning, got ${JSON.stringify(tuiNotices)}`);

    // Failed restore records preRestoreSnapshotId in activity.jsonl
    modalBm.activeSnapshot = { id: sameDaySnaps[0].id, entries: [{ path: cfgFile, kind: 'file' }] };
    tuiActs.confirmRestoreBackup(modalBm, cfgFile);
    await actState.confirm.onConfirm();

    // ConfigController & RunModalController persist backupId in activity.jsonl
    const cfgCtrl = new ConfigController({
      state: { config: { activityLogEnabled: true } },
      remoteRequested: false,
      remote: { stopRemoteControl: () => {} },
      notices: { setNotice: () => {} },
      screen: { render: () => {} },
      refresh: { refreshAfterMutation: () => {} },
      services: { replaceConfigSafe: () => ({ ok: true, config: { activityLogEnabled: true } }), loadConfig: () => ({}) },
    });
    assert.equal(cfgCtrl.replacePersistedConfig({}, undefined, '20261214T161000Z-deadbeef').ok, true);
    const runCtrl = new RunModalController({
      state: { config: { activityLogEnabled: true }, modal: null },
      inventory: { invalidateInventory: () => {} },
      screen: { render: () => {}, streamRepaint: { request: () => {}, cancel: () => {} }, updateSpinnerLifecycle: () => {} },
      lifecycle: { exited: false },
      services: {},
    });
    await runCtrl.runInModal('Update claude', async () => ({ ok: true, backupId: '20261214T161500Z-cafebabe' }), {
      activity: { action: 'update', targets: ['claude'] },
    });

    const tuiActsLogged = readActivityLog({ configDir: sb.configDir }).entries || [];
    assert.ok(tuiActsLogged.some((e) => e.action === 'restore' && e.outcome === 'failed' && e.backupId === '20261214T160000Z-feedface'), 'failed restore must persist preRestoreSnapshotId');
    assert.ok(tuiActsLogged.some((e) => e.action === 'config' && e.backupId === '20261214T161000Z-deadbeef'), 'config reset must persist resetBackupId');
    assert.ok(tuiActsLogged.some((e) => e.action === 'update' && e.backupId === '20261214T161500Z-cafebabe'), 'command modal update must persist backupId');
  } finally {
    if (prevHmConfigDir === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = prevHmConfigDir;
  }
});

test('#645 pre-commit review fixes: symlink-to-copy undo, unchanged-copy ownership undo, unmanaged ownership clear, bounded sidecar read, compact footer', async (t) => {
  const sb = createSandbox(t);
  const dotEnv = { homeDir: sb.homeDir, configDir: sb.configDir, backupDir: sb.backupDir };

  // 1) Repo A symlink -> Repo B preferCopy -> undo restores Repo A symlink & captures pre-restore copy (and refuses if B's copy drifted)
  if (process.platform !== 'win32') {
    const isSym = (p) => fs.lstatSync(p).isSymbolicLink();
    const repoA = path.join(sb.base, 'repo-sym-a');
    const repoB = path.join(sb.base, 'repo-copy-b');
    const srcA = writeFile(path.join(repoA, '.claude', 'CLAUDE.md'), '# from repo A symlink\n');
    writeFile(path.join(repoB, '.claude', 'CLAUDE.md'), '# from repo B copy\n');
    const liveClaude = path.join(sb.homeDir, '.claude', 'CLAUDE.md');

    const linkA = linkDotfiles(repoA, { ...dotEnv, preferCopy: false });
    assert.equal(linkA.ok, true, `linkA failed: ${linkA.error}`);
    assert.equal(isSym(liveClaude), true);
    const origSymRec = Object.values(loadDotfilesState(dotEnv).entries || {}).find((e) => e?.targetPath === liveClaude);
    assert.ok(origSymRec?.sourceHash && origSymRec?.targetHash, 'symlink record must capture initial hashes');

    const linkB = linkDotfiles(repoB, { ...dotEnv, preferCopy: true });
    assert.equal(linkB.ok, true, `linkB failed: ${linkB.error}`);
    assert.equal(isSym(liveClaude), false);
    assert.equal(fs.readFileSync(liveClaude, 'utf8'), '# from repo B copy\n');

    // If user modifies B's managed copy, undo must refuse replacement rather than clobbering user edits
    fs.writeFileSync(liveClaude, '# user local edit\n', 'utf8');
    const driftedUndo = await runHm(['undo', linkB.backupSnapshotId, '--yes'], sb);
    assert.equal(driftedUndo.status, 1, 'undo must refuse replacing modified managed copy with prior symlink');
    assert.equal(fs.readFileSync(liveClaude, 'utf8'), '# user local edit\n');

    // Restore exact managed copy bytes -> undo succeeds, recreates Repo A symlink, and saves B's copy in pre-restore snapshot
    fs.writeFileSync(liveClaude, '# from repo B copy\n', 'utf8');
    const okUndo = await runHm(['undo', linkB.backupSnapshotId, '--yes', '--json'], sb);
    assert.equal(okUndo.status, 0, `symlink-to-copy undo failed: ${okUndo.stderr}`);
    const okPayload = JSON.parse(okUndo.stdout);
    assert.ok(okPayload.preRestoreSnapshotId, 'must capture replaced managed copy in pre-restore snapshot');
    assert.equal(isSym(liveClaude), true, 'must recreate Repo A symlink');
    assert.equal(fs.realpathSync(liveClaude), fs.realpathSync(srcA));
    const stAfterSym = loadDotfilesState(dotEnv);
    const symRec = Object.values(stAfterSym.entries || {}).find((e) => e?.targetPath === liveClaude);
    assert.equal(symRec?.method, 'symlink');
    assert.equal(symRec?.sourceHash, origSymRec.sourceHash, 'symlink record must preserve original sourceHash');
    assert.equal(symRec?.targetHash, origSymRec.targetHash, 'symlink record must preserve original targetHash, not Repo B copy hash');
    assert.equal(stAfterSym.sourceDir, repoA);
  }

  // 2) Repo switch with 1 identical copy + 1 changed copy: full undo restores BOTH ownership records AND sourceDir
  const sb2 = createSandbox(t);
  const dotEnv2 = { homeDir: sb2.homeDir, configDir: sb2.configDir, backupDir: sb2.backupDir };
  const copyRepoA = path.join(sb2.base, 'copy-repo-a');
  const copyRepoB = path.join(sb2.base, 'copy-repo-b');
  writeFile(path.join(copyRepoA, '.claude', 'CLAUDE.md'), '# same across repos\n');
  writeFile(path.join(copyRepoA, '.codex', 'AGENTS.md'), '# codex from A\n');
  writeFile(path.join(copyRepoB, '.claude', 'CLAUDE.md'), '# same across repos\n');
  writeFile(path.join(copyRepoB, '.codex', 'AGENTS.md'), '# codex from B\n');

  assert.equal(linkDotfiles(copyRepoA, { ...dotEnv2, preferCopy: true }).ok, true);
  const switchB = linkDotfiles(copyRepoB, { ...dotEnv2, preferCopy: true });
  assert.equal(switchB.ok, true);
  assert.equal(loadDotfilesState(dotEnv2).sourceDir, copyRepoB);

  const undoSwitch = await runHm(['undo', switchB.backupSnapshotId, '--yes'], sb2);
  assert.equal(undoSwitch.status, 0, `switch undo failed: ${undoSwitch.stderr}`);
  const stAfterSwitch = loadDotfilesState(dotEnv2);
  const claudeRec = Object.values(stAfterSwitch.entries || {}).find((e) => e?.targetPath === path.join(sb2.homeDir, '.claude', 'CLAUDE.md'));
  const codexRec = Object.values(stAfterSwitch.entries || {}).find((e) => e?.targetPath === path.join(sb2.homeDir, '.codex', 'AGENTS.md'));
  assert.equal(stAfterSwitch.sourceDir, copyRepoA, 'sourceDir must revert to Repo A when identical copy ownership is also restored');
  assert.equal(claudeRec?.sourcePath, path.join(copyRepoA, '.claude', 'CLAUDE.md'));
  assert.equal(codexRec?.sourcePath, path.join(copyRepoA, '.codex', 'AGENTS.md'));

  // 3) Unmanaged regular file replaced by dotfiles link (copy mode): undo restores bytes AND removes ownership record
  const sb3 = createSandbox(t);
  const dotEnv3 = { homeDir: sb3.homeDir, configDir: sb3.configDir, backupDir: sb3.backupDir };
  const personalFile = writeFile(path.join(sb3.homeDir, '.claude', 'CLAUDE.md'), '# my personal unmanaged rules\n');
  const repoC = path.join(sb3.base, 'repo-c');
  writeFile(path.join(repoC, '.claude', 'CLAUDE.md'), '# repo C rules\n');
  const linkC = linkDotfiles(repoC, { ...dotEnv3, preferCopy: true });
  assert.equal(linkC.ok, true);
  assert.ok(Object.values(loadDotfilesState(dotEnv3).entries || {}).some((e) => e?.targetPath === personalFile), 'repo C should own target after link');

  const undoUnmanaged = await runHm(['undo', linkC.backupSnapshotId, '--yes'], sb3);
  assert.equal(undoUnmanaged.status, 0, `unmanaged undo failed: ${undoUnmanaged.stderr}`);
  assert.equal(fs.readFileSync(personalFile, 'utf8'), '# my personal unmanaged rules\n');
  const stAfterUnmanaged = loadDotfilesState(dotEnv3);
  assert.equal(
    Object.values(stAfterUnmanaged.entries || {}).some((e) => e?.targetPath === personalFile),
    false,
    'restored unmanaged file must not keep dotfiles ownership'
  );

  // 4) Bounded sidecar manifest reader rejects oversized sidecar (> 2 MiB) in both sync and async scanners
  const oversizedSidecar = path.join(sb3.backupDir, 'skill-sync-manifest-oversized.json');
  fs.writeFileSync(oversizedSidecar, 'x'.repeat(2 * 1024 * 1024 + 64), 'utf8');
  const syncScan = scanSkillSyncManifestSizes(sb3.backupDir);
  assert.ok(syncScan.errors.some((e) => e.error === 'sidecar-exceeds-size-cap'), 'sync sidecar scan must reject oversized manifest');
  const asyncScan = await scanSkillSyncManifestSizesAsync(sb3.backupDir);
  assert.ok(asyncScan.errors.some((e) => e.error === 'sidecar-exceeds-size-cap'), 'async sidecar scan must reject oversized manifest');

  // 5) Compact backup modal footer at narrow width does not label `e` as `del`
  const narrowModal = renderBackupModal({ view: 'snapshots', snapshots: [], selectedSnap: 0 }, 56, 18);
  const narrowFooter = stripAnsi(narrowModal.lines.join('\n'));
  assert.doesNotMatch(narrowFooter, /d\/e\s+del\b/, 'compact footer must not label e as del');
});

test('#645 round-2 pre-commit review fixes: dir copy ownership, partial dir undo, adopted symlink, already-absent cleanup, sourceHash, XDG diff with refused home', async (t) => {
  // 1) Copied skill directory switched from Repo A -> Repo B: full undo restores dir ownership, sourceHash, and sourceDir
  const sb1 = createSandbox(t);
  const dotEnv1 = { homeDir: sb1.homeDir, configDir: sb1.configDir, backupDir: sb1.backupDir };
  const dirRepoA = path.join(sb1.base, 'dir-repo-a');
  const dirRepoB = path.join(sb1.base, 'dir-repo-b');
  writeFile(path.join(dirRepoA, '.claude', 'skills', 'alpha', 'SKILL.md'), '# alpha from A\n');
  writeFile(path.join(dirRepoA, '.claude', 'CLAUDE.md'), '# rule from A\n');
  writeFile(path.join(dirRepoB, '.claude', 'skills', 'alpha', 'SKILL.md'), '# alpha from B\n');
  writeFile(path.join(dirRepoB, '.claude', 'CLAUDE.md'), '# rule from B\n');

  assert.equal(linkDotfiles(dirRepoA, { ...dotEnv1, preferCopy: true }).ok, true);
  const stBeforeSwitch = loadDotfilesState(dotEnv1);
  const origFileSourceHash = Object.values(stBeforeSwitch.entries || {}).find((e) => e?.kind === 'file')?.sourceHash;
  const origDirSourceHash = Object.values(stBeforeSwitch.entries || {}).find((e) => e?.kind === 'dir')?.sourceHash;
  assert.ok(origFileSourceHash, 'expected sourceHash for copied file');

  const dirSwitchB = linkDotfiles(dirRepoB, { ...dotEnv1, preferCopy: true });
  assert.equal(dirSwitchB.ok, true);
  const undoDirSwitch = await runHm(['undo', dirSwitchB.backupSnapshotId, '--yes'], sb1);
  assert.equal(undoDirSwitch.status, 0, `dir copy switch undo failed: ${undoDirSwitch.stderr}`);
  const stAfterDirUndo = loadDotfilesState(dotEnv1);
  const dirRec = Object.values(stAfterDirUndo.entries || {}).find((e) => e?.kind === 'dir');
  const fileRec = Object.values(stAfterDirUndo.entries || {}).find((e) => e?.kind === 'file');
  assert.equal(dirRec?.sourcePath, path.join(dirRepoA, '.claude', 'skills', 'alpha'), 'dir copy ownership must revert to Repo A');
  assert.equal(dirRec?.targetPath, path.join(sb1.homeDir, '.claude', 'skills', 'alpha'));
  assert.equal(dirRec?.sourceHash, origDirSourceHash);
  assert.equal(fileRec?.sourceHash, origFileSourceHash, 'managed copy sourceHash must be restored');
  assert.equal(stAfterDirUndo.sourceDir, dirRepoA);

  // 2) Partial child undo on replaced unmanaged skill dir keeps parent dir ownership intact
  const sb2 = createSandbox(t);
  const dotEnv2 = { homeDir: sb2.homeDir, configDir: sb2.configDir, backupDir: sb2.backupDir };
  const liveSkillA = writeFile(path.join(sb2.homeDir, '.claude', 'skills', 'beta', 'SKILL.md'), '# personal beta\n');
  writeFile(path.join(sb2.homeDir, '.claude', 'skills', 'beta', 'extra.txt'), 'personal extra\n');
  const betaRepo = path.join(sb2.base, 'beta-repo');
  writeFile(path.join(betaRepo, '.claude', 'skills', 'beta', 'SKILL.md'), '# repo beta\n');
  writeFile(path.join(betaRepo, '.claude', 'skills', 'beta', 'extra.txt'), 'repo extra\n');
  const linkBeta = linkDotfiles(betaRepo, { ...dotEnv2, preferCopy: true });
  assert.equal(linkBeta.ok, true);
  const partialUndo = await runHm(['undo', linkBeta.backupSnapshotId, '--path', liveSkillA, '--yes'], sb2);
  assert.equal(partialUndo.status, 0, `partial child undo failed: ${partialUndo.stderr}`);
  assert.equal(fs.readFileSync(liveSkillA, 'utf8'), '# personal beta\n');
  assert.ok(
    Object.values(loadDotfilesState(dotEnv2).entries || {}).some((e) => e?.kind === 'dir'),
    'partial child undo must preserve parent dir ownership record'
  );

  // 3) Adopted unmanaged symlink: undo removes ownership while leaving user symlink intact
  if (process.platform !== 'win32') {
    const sb3 = createSandbox(t);
    const dotEnv3 = { homeDir: sb3.homeDir, configDir: sb3.configDir, backupDir: sb3.backupDir };
    const adoptRepo = path.join(sb3.base, 'adopt-repo');
    const adoptSrc = writeFile(path.join(adoptRepo, '.claude', 'CLAUDE.md'), '# user already linked\n');
    const liveAdopted = path.join(sb3.homeDir, '.claude', 'CLAUDE.md');
    fs.mkdirSync(path.dirname(liveAdopted), { recursive: true });
    fs.symlinkSync(adoptSrc, liveAdopted);
    const linkAdopt = linkDotfiles(adoptRepo, { ...dotEnv3, preferCopy: false });
    assert.equal(linkAdopt.ok, true);
    assert.ok(linkAdopt.backupSnapshotId, 'adoption must create an undoable snapshot');
    assert.ok(Object.values(loadDotfilesState(dotEnv3).entries || {}).some((e) => e?.targetPath === liveAdopted));
    const undoAdopt = await runHm(['undo', linkAdopt.backupSnapshotId, '--yes'], sb3);
    assert.equal(undoAdopt.status, 0, `adopted symlink undo failed: ${undoAdopt.stderr}`);
    assert.equal(fs.lstatSync(liveAdopted).isSymbolicLink(), true, 'user symlink must stay intact');
    assert.equal(
      Object.values(loadDotfilesState(dotEnv3).entries || {}).some((e) => e?.targetPath === liveAdopted),
      false,
      'undo must clear adopted ownership record'
    );
  }

  // 4) Already-absent created target: undo clears stale ownership record
  const sb4 = createSandbox(t);
  const dotEnv4 = { homeDir: sb4.homeDir, configDir: sb4.configDir, backupDir: sb4.backupDir };
  const newRepo = path.join(sb4.base, 'new-only-repo');
  writeFile(path.join(newRepo, '.claude', 'CLAUDE.md'), '# fresh link\n');
  const liveFresh = path.join(sb4.homeDir, '.claude', 'CLAUDE.md');
  const linkFresh = linkDotfiles(newRepo, { ...dotEnv4, preferCopy: true });
  assert.equal(linkFresh.ok, true);
  assert.ok(Object.values(loadDotfilesState(dotEnv4).entries || {}).some((e) => e?.targetPath === liveFresh));
  fs.unlinkSync(liveFresh);
  const undoAbsent = await runHm(['undo', linkFresh.backupSnapshotId, '--yes'], sb4);
  assert.equal(undoAbsent.status, 0, `already-absent undo failed: ${undoAbsent.stderr}`);
  assert.equal(
    Object.values(loadDotfilesState(dotEnv4).entries || {}).some((e) => e?.targetPath === liveFresh),
    false,
    'undo must clear stale ownership when created target was already deleted'
  );

  // 5) Diff with refused old homeDir still scans allowed xdgConfigHome for post-snapshot additions
  const sb5 = createSandbox(t);
  const sharedXdg = path.join(sb5.base, 'shared-xdg');
  const oldHome = path.join(sb5.base, 'old-home');
  const newHome = path.join(sb5.base, 'new-home');
  fs.mkdirSync(oldHome, { recursive: true });
  fs.mkdirSync(newHome, { recursive: true });
  writeFile(path.join(sharedXdg, 'opencode', 'opencode.json'), '{"a":1}\n');
  const snapXdg = createBackupSnapshot({
    backupDir: sb5.backupDir,
    homeDir: oldHome,
    configDir: sb5.configDir,
    xdgConfigHome: sharedXdg,
  });
  assert.equal(snapXdg.ok, true);
  const addedInXdg = writeFile(path.join(sharedXdg, 'opencode', 'tui.json'), '{"theme":"dark"}\n');
  const diffXdg = diffBackupSnapshot(snapXdg.snapshot.id, undefined, {
    backupDir: sb5.backupDir,
    homeDir: newHome,
    configDir: sb5.configDir,
    xdgConfigHome: sharedXdg,
  });
  assert.equal(diffXdg.ok, true);
  assert.ok(
    diffXdg.files.some((e) => e.path === addedInXdg && e.status === 'added'),
    `expected added file under allowed XDG root despite refused old home, got ${JSON.stringify(diffXdg.files.map((e) => ({ p: e.path, s: e.status })))}`
  );
});

test('#645 round-3 pre-commit review fixes: allowlist ownership target, locked changed-file hash check, extra dir file conflict, configDir receipt, homeDir null, legacy skipSkills, JSON ownershipSyncPaths, hash drift, guarded session backupId, blob-only totalBlobBytes', async (t) => {
  const sb = createSandbox(t);
  const dotEnv = { homeDir: sb.homeDir, configDir: sb.configDir, backupDir: sb.backupDir };

  // 1) Malformed manifest managedOwner.targetPath pointing to an unrelated file is rejected
  const prevCfg = process.env.HM_CONFIG_DIR;
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HM_CONFIG_DIR = sb.configDir;
  process.env.HOME = sb.homeDir;
  process.env.USERPROFILE = sb.homeDir;
  try {
    const fakeSnap = {
      id: '20261215T100000Z-11112222',
      trigger: 'auto:dotfiles-link',
      entries: [
        {
          path: path.join(sb.homeDir, '.claude', 'CLAUDE.md'),
          kind: 'file',
          sha256: 'a'.repeat(64),
          managedOwner: {
            repoKey: 'rules/claude/CLAUDE.md',
            sourcePath: path.join(sb.base, 'repo', 'CLAUDE.md'),
            targetPath: path.join(sb.homeDir, '.ssh', 'authorized_keys'),
            kind: 'file',
            method: 'copy',
          },
        },
      ],
    };
    const warn = syncDotfilesStateAfterUndo(fakeSnap, [{ path: path.join(sb.homeDir, '.claude', 'CLAUDE.md') }]);
    assert.match(String(warn || ''), /unverified ownership metadata/i);
    assert.equal(Object.keys(loadDotfilesState(dotEnv).entries || {}).length, 0, 'malformed targetPath must never be written to dotfiles-state');

    // 2) verifyPendingOwnershipUnderLock rejects state hash drift even when pending paths is empty
    const pendingCheck = findPendingDotfilesOwnershipSync(
      { trigger: 'auto:dotfiles-link', entries: [] },
      { restored: [], skipped: [] },
      null
    );
    assert.equal(pendingCheck.checkStateHash, true);
    const mismatch = verifyPendingOwnershipUnderLock({ ...pendingCheck, expectedStateHash: 'f'.repeat(64) });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, 'ECONFLICT');
  } finally {
    if (prevCfg === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = prevCfg;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
  }

  // 3) Copied skill dir with an extra file added by Repo B: undo warns and does not stamp A's hash on mixed directory
  const sbDir = createSandbox(t);
  const dotEnvDir = { homeDir: sbDir.homeDir, configDir: sbDir.configDir, backupDir: sbDir.backupDir };
  const dA = path.join(sbDir.base, 'extra-a');
  const dB = path.join(sbDir.base, 'extra-b');
  writeFile(path.join(dA, '.claude', 'skills', 'gamma', 'SKILL.md'), '# gamma A\n');
  writeFile(path.join(dB, '.claude', 'skills', 'gamma', 'SKILL.md'), '# gamma B\n');
  writeFile(path.join(dB, '.claude', 'skills', 'gamma', 'b-only.txt'), 'extra from B\n');
  assert.equal(linkDotfiles(dA, { ...dotEnvDir, preferCopy: true }).ok, true);
  const swB = linkDotfiles(dB, { ...dotEnvDir, preferCopy: true });
  assert.equal(swB.ok, true);
  const undoMixedDir = await runHm(['undo', swB.backupSnapshotId, '--yes', '--json'], sbDir);
  assert.equal(undoMixedDir.status, 0);
  const mixedPayload = JSON.parse(undoMixedDir.stdout);
  assert.match(String(mixedPayload.warning || ''), /extra file/i, 'mixed directory with leftover B file must report warning');
  const mixedDirRec = Object.values(loadDotfilesState(dotEnvDir).entries || {}).find((e) => e?.kind === 'dir');
  assert.equal(mixedDirRec?.sourcePath, path.join(dB, '.claude', 'skills', 'gamma'), 'must not overwrite dir ownership when extra files remain');

  // 4) validCreationPath accepts HM_CONFIG_DIR/config.json even when HM_BACKUP_DIR ends in /backups outside HM_CONFIG_DIR
  const separateCfg = path.join(sb.base, 'custom-cfg');
  const separateBackup = path.join(sb.base, 'other-dir', 'backups');
  assert.equal(
    validCreationPath(
      'auto:dotfiles-link',
      path.join(separateCfg, 'config.json'),
      { receiptKind: 'dotfiles-link' },
      { configDir: separateCfg, storeDir: separateBackup, homeDir: sb.homeDir }
    ),
    true
  );

  // 5) buildDiffDiscoveryOpts preserves homeDir: null AND caller skipSkills: true on legacy discoveryScope without skipSkills
  const optsNullHome = buildDiffDiscoveryOpts(
    { discoveryScope: { homeDir: null, configDir: separateCfg } },
    { homeDir: sb.homeDir, skipSkills: true }
  );
  assert.equal(optsNullHome.homeDir, null, 'homeDir: null must be preserved');
  assert.equal(optsNullHome.skipSkills, true, 'legacy scope without skipSkills must not clobber caller skipSkills: true');

  // 6) --dry-run --json includes ownershipSyncPaths for ownership-only undo, and hash drift is detected
  const sbOwn = createSandbox(t);
  const dotEnvOwn = { homeDir: sbOwn.homeDir, configDir: sbOwn.configDir, backupDir: sbOwn.backupDir };
  const ownA = path.join(sbOwn.base, 'own-a');
  const ownB = path.join(sbOwn.base, 'own-b');
  writeFile(path.join(ownA, '.claude', 'CLAUDE.md'), '# identical copy\n');
  writeFile(path.join(ownB, '.claude', 'CLAUDE.md'), '# identical copy\n');
  assert.equal(linkDotfiles(ownA, { ...dotEnvOwn, preferCopy: true }).ok, true);
  const swOwn = linkDotfiles(ownB, { ...dotEnvOwn, preferCopy: true });
  assert.equal(swOwn.ok, true);
  const dryOwn = await runHm(['undo', swOwn.backupSnapshotId, '--dry-run', '--json'], sbOwn);
  assert.equal(dryOwn.status, 0);
  const dryOwnPayload = JSON.parse(dryOwn.stdout);
  assert.deepEqual(dryOwnPayload.ownershipSyncPaths, [path.join(sbOwn.homeDir, '.claude', 'CLAUDE.md')]);

  // 7) ConfigController reads getSettingsSessionBackupId even when snapshotSettingsSession is wrapped
  const savedActs = [];
  const wrappedSnap = () => null;
  const cfgCtrl2 = new ConfigController({
    state: { config: { activityLogEnabled: false } },
    remoteRequested: false,
    remote: { stopRemoteControl: () => {} },
    notices: { setNotice: () => {} },
    screen: { render: () => {} },
    refresh: { refreshAfterMutation: () => {} },
    services: {
      snapshotSettingsSession: wrappedSnap,
      getSettingsSessionBackupId: () => '20261215T101500Z-abcdef01',
      saveConfig: () => ({ ok: true, config: { activityLogEnabled: false } }),
      loadConfig: () => ({ activityLogEnabled: false }),
    },
  });
  cfgCtrl2.recordConfigActivity = (_keys, _res, _summary, bid) => savedActs.push(bid);
  cfgCtrl2.persistConfig({ density: 'compact' });
  assert.equal(savedActs[0], '20261215T101500Z-abcdef01', 'must retrieve session backup ID via getSettingsSessionBackupId');

  // 8) pruneBackupStore keeps totalBlobBytes blob-only and reports sidecarBytes separately
  const sbStore = createSandbox(t);
  writeFile(path.join(sbStore.homeDir, '.claude', 'CLAUDE.md'), '# keep me\n');
  const keepSnap = createBackupSnapshot({ ...sbStore.opts, targets: [path.join(sbStore.homeDir, '.claude', 'CLAUDE.md')] });
  assert.equal(keepSnap.ok, true);
  writeFile(
    path.join(sbStore.backupDir, 'skill-sync-manifest-kept.json'),
    JSON.stringify({ backupId: keepSnap.snapshot.id, skills: [] })
  );
  const pruned = pruneBackupStore({ ...sbStore.opts, maxSnapshots: 10, maxStoreBytes: 10 * 1024 * 1024 });
  assert.equal(pruned.ok, true);
  assert.ok(pruned.sidecarBytes > 0, 'retained sidecar bytes must be reported in sidecarBytes');
  assert.equal(pruned.totalStoreBytes, pruned.totalBlobBytes + pruned.sidecarBytes, 'totalBlobBytes must stay blob-only');

  // 9) Unreadable dotfiles-state.json fails undo instead of silently reporting no-op
  const sbCorruptState = createSandbox(t);
  const dotEnvCorrupt = { homeDir: sbCorruptState.homeDir, configDir: sbCorruptState.configDir, backupDir: sbCorruptState.backupDir };
  const cRepoA = path.join(sbCorruptState.base, 'corrupt-a');
  const cRepoB = path.join(sbCorruptState.base, 'corrupt-b');
  writeFile(path.join(cRepoA, '.claude', 'CLAUDE.md'), '# same bytes\n');
  writeFile(path.join(cRepoB, '.claude', 'CLAUDE.md'), '# same bytes\n');
  assert.equal(linkDotfiles(cRepoA, { ...dotEnvCorrupt, preferCopy: true }).ok, true);
  const swCorrupt = linkDotfiles(cRepoB, { ...dotEnvCorrupt, preferCopy: true });
  assert.equal(swCorrupt.ok, true);
  fs.writeFileSync(path.join(sbCorruptState.configDir, 'dotfiles-state.json'), '{not-valid-json', 'utf8');
  const undoCorrupt = await runHm(['undo', swCorrupt.backupSnapshotId, '--yes'], sbCorruptState);
  assert.equal(undoCorrupt.status, 1, 'corrupt dotfiles-state.json must fail undo instead of reporting no-op');
  assert.match(undoCorrupt.stderr, /dotfiles ownership state/i);

  // 10) Protected symlink target on absent destination is refused by restoreBackupSnapshot
  const sbProt = createSandbox(t);
  const protTarget = path.join(sbProt.homeDir, '.claude', 'CLAUDE.md');
  const protSnapId = '20261215T110000Z-dead0001';
  fs.mkdirSync(path.join(sbProt.backupDir, 'snapshots'), { recursive: true });
  fs.writeFileSync(
    path.join(sbProt.backupDir, 'snapshots', `${protSnapId}.json`),
    JSON.stringify({
      schema: 1,
      id: protSnapId,
      createdAt: '2026-12-15T11:00:00.000Z',
      trigger: 'auto:dotfiles-link',
      note: 'test',
      exactPaths: true,
      entries: [
        {
          path: protTarget,
          kind: 'symlink',
          sha256: null,
          sizeBytes: 0,
          mode: 0o777,
          mtimeMs: Date.now(),
          symlinkTarget: path.join(sbProt.homeDir, '.ssh', 'id_rsa'),
          managedLink: true,
          recoveryType: 'file',
        },
      ],
    }),
    'utf8'
  );
  const protRes = restoreBackupSnapshot(protSnapId, { ...sbProt.opts, dryRun: true });
  assert.equal(protRes.ok, false);
  assert.equal(protRes.code, 'EACCES');
  assert.match(String(protRes.error || ''), /protected-auth/i);

  // 11) Chained symlink from repo file -> protected credential is also refused before link publication
  if (process.platform !== 'win32') {
    const chainSrc = path.join(sbProt.base, 'repo-chain', 'CLAUDE.md');
    const fakeCred = writeFile(path.join(sbProt.homeDir, '.ssh', 'id_ed25519'), 'secret\n');
    fs.mkdirSync(path.dirname(chainSrc), { recursive: true });
    fs.symlinkSync(fakeCred, chainSrc);
    const chainSnapId = '20261215T110500Z-dead0002';
    fs.writeFileSync(
      path.join(sbProt.backupDir, 'snapshots', `${chainSnapId}.json`),
      JSON.stringify({
        schema: 1,
        id: chainSnapId,
        createdAt: '2026-12-15T11:05:00.000Z',
        trigger: 'auto:dotfiles-link',
        note: 'test',
        exactPaths: true,
        entries: [
          {
            path: protTarget,
            kind: 'symlink',
            sha256: null,
            sizeBytes: 0,
            mode: 0o777,
            mtimeMs: Date.now(),
            symlinkTarget: chainSrc,
            managedLink: true,
            recoveryType: 'file',
          },
        ],
      }),
      'utf8'
    );
    const chainRes = restoreBackupSnapshot(chainSnapId, { ...sbProt.opts, dryRun: true });
    assert.equal(chainRes.ok, false);
    assert.equal(chainRes.code, 'EACCES');
    assert.match(String(chainRes.error || ''), /protected-auth/i);
  }
});
});

describe('restore-lock-recovery-801', () => {
const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';

function probeNativeMove(dir) {
  const probe = (cmd, args, opts = {}) => childProcess.spawnSync(cmd, args, {
    cwd: dir, env: {}, shell: false, stdio: 'ignore', timeout: 15_000, ...opts,
  }).status === 0;
  if (process.platform === 'linux') {
    return probe('/usr/bin/python3', ['-I', '-S', '-c',
      "import ctypes, sys; sys.exit(ctypes.CDLL(None).renameat2(-100, b'source', -100, b'target', 1) != 0)"]);
  }
  if (process.platform === 'darwin') {
    return probe('/usr/bin/ruby', ['--disable=gems', '-rfiddle/import', '-e',
      `module Lib
  extend Fiddle::Importer
  dlload Fiddle::Handle::DEFAULT
  extern 'int renamex_np(char*, char*, int)'
end
exit(Lib.renamex_np('source', 'target', 4).zero?)`]);
  }
  if (process.platform === 'win32') {
    const root = resolveAuthoritativeWindowsSystemRoot();
    if (!root) return false;
    const exe = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return probe(exe, ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference = 'Stop'; [IO.File]::Move($env:HM_PROBE_SOURCE, $env:HM_PROBE_TARGET)"],
    { cwd: path.dirname(exe), env: { SystemRoot: root, windir: root,
      HM_PROBE_SOURCE: path.join(dir, 'source'), HM_PROBE_TARGET: path.join(dir, 'target') } });
  }
  return false;
}

function supportsNativeMove() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-probe-801-'));
  try {
    fs.writeFileSync(path.join(dir, 'source'), 'probe', { mode: 0o600, flag: 'wx' });
    return probeNativeMove(dir) && !fs.existsSync(path.join(dir, 'source')) &&
      fs.readFileSync(path.join(dir, 'target'), 'utf8') === 'probe';
  } finally {
    rmTemp(dir);
  }
}

const nativeMove = supportsNativeMove();
const needsNativeMove = nativeMove ? false : 'the system helper or its no-replace operation is unavailable';

function restoreFixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-restore-801-')));
  t.after(() => rmTemp(base));
  const homeDir = path.join(base, 'home');
  const copy = path.join(homeDir, '.claude', 'skills', 'example');
  const canonical = path.join(homeDir, '.agents', 'skills', 'example');
  for (const dir of [copy, canonical]) fs.mkdirSync(dir, { recursive: true });
  return { base, homeDir, copy, canonical };
}

function lockFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-lock-801-'));
  t.after(() => rmTemp(dir));
  return { dir, lock: path.join(dir, 'writer.lock') };
}

function deadPid() {
  const res = childProcess.spawnSync(process.execPath, ['-e', '']);
  assert.ok(Number.isInteger(res.pid) && res.pid > 0);
  return res.pid;
}

function unsupportedLink() {
  throw Object.assign(new Error('Hard links unavailable'), { code: 'ENOTSUP' });
}

test('#801: raced link putback restores the writer file via no-replace move when hard links are unavailable', {
  skip: needsNativeMove,
}, t => {
  const { homeDir, copy, canonical } = restoreFixture(t);
  const file = path.join(copy, 'SKILL.md');
  fs.symlinkSync(canonical, file, directoryLink);
  const request = { ...inspectRestorePath(homeDir, file), mode: 0o600 };
  const savedCwd = process.cwd();
  process.chdir(request.anchor.path);
  try {
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(to) === 'original') {
        fs.unlinkSync(from);
        fs.writeFileSync(from, 'writer-no-hardlinks', { mode: 0o600 });
      }
      return rename(from, to);
    });
    t.mock.method(fs, 'linkSync', unsupportedLink);
    assert.throws(
      () => applyRestore(request, Buffer.from('snapshot')),
      err => err.code === 'ECONFLICT' && !/Original entry preserved/.test(err.message),
    );
    assert.equal(fs.readFileSync(file, 'utf8'), 'writer-no-hardlinks');
    assert.ok(fs.lstatSync(file).isFile());
    assert.deepEqual(fs.readdirSync(copy).filter(name => !name.startsWith('.hm-write')), ['SKILL.md']);
  } finally {
    process.chdir(savedCwd);
  }
});

test('#801: raced link putback without hard links never overwrites a newer entry at destination', {
  skip: needsNativeMove,
}, t => {
  const { homeDir, copy, canonical } = restoreFixture(t);
  const file = path.join(copy, 'SKILL.md');
  fs.symlinkSync(canonical, file, directoryLink);
  const request = { ...inspectRestorePath(homeDir, file), mode: 0o600 };
  const savedCwd = process.cwd();
  process.chdir(request.anchor.path);
  try {
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(to) === 'original') {
        fs.unlinkSync(from);
        fs.writeFileSync(from, 'first-writer', { mode: 0o600 });
        rename(from, to);
        fs.writeFileSync(from, 'newer-writer', { mode: 0o600 });
        return;
      }
      return rename(from, to);
    });
    t.mock.method(fs, 'linkSync', unsupportedLink);
    assert.throws(
      () => applyRestore(request, Buffer.from('snapshot')),
      err => err.code === 'ECONFLICT' && /Original entry preserved at /.test(err.message),
    );
    assert.equal(fs.readFileSync(file, 'utf8'), 'newer-writer');
    const stageDirs = fs.readdirSync(copy).filter(name => name.startsWith('.hm-restore-'));
    assert.equal(stageDirs.length, 1);
    assert.equal(fs.readFileSync(path.join(copy, stageDirs[0], 'original'), 'utf8'), 'first-writer');
  } finally {
    process.chdir(savedCwd);
  }
});

test('#801: raced link putback preserves moved file when both hard links and native move are unavailable', t => {
  const { homeDir, copy, canonical } = restoreFixture(t);
  // Use a non-8.3 name so Windows/non-POSIX alias checks do not require a strict directory lock
  // (which itself requires hard links or native move) before reaching moveLink's putback path.
  const file = path.join(copy, 'skill-notes.md');
  fs.symlinkSync(canonical, file, directoryLink);
  const request = { ...inspectRestorePath(homeDir, file), mode: 0o600 };
  const savedCwd = process.cwd();
  process.chdir(request.anchor.path);
  try {
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(to) === 'original') {
        fs.unlinkSync(from);
        fs.writeFileSync(from, 'writer-preserved', { mode: 0o600 });
      }
      return rename(from, to);
    });
    t.mock.method(fs, 'linkSync', unsupportedLink);
    const spawnMock = t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: 'ENOTSUP\n' }));
    assert.throws(
      () => applyRestore(request, Buffer.from('snapshot')),
      err => err.code === 'ECONFLICT' && /Original entry preserved at /.test(err.message),
    );
    assert.equal(spawnMock.mock.callCount(), 1);
    assert.equal(fs.existsSync(file), false);
    const stageDirs = fs.readdirSync(copy).filter(name => name.startsWith('.hm-restore-'));
    assert.equal(stageDirs.length, 1);
    assert.equal(fs.readFileSync(path.join(copy, stageDirs[0], 'original'), 'utf8'), 'writer-preserved');
  } finally {
    process.chdir(savedCwd);
  }
});

test('#801: publishNoReplace allowChildDir moves from a direct child dir and rejects unsafe paths', {
  skip: needsNativeMove,
}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-child-move-801-'));
  t.after(() => rmTemp(dir));
  const stage = path.join(dir, '.hm-restore-stage');
  const nested = path.join(stage, 'deep');
  fs.mkdirSync(nested, { recursive: true });
  const src = path.join(stage, 'original');
  const deepSrc = path.join(nested, 'original');
  const dest = path.join(dir, 'target.txt');
  fs.writeFileSync(src, 'from-child', { mode: 0o600 });
  fs.writeFileSync(deepSrc, 'from-grandchild', { mode: 0o600 });

  // Default sibling-only mode still rejects a child subdirectory.
  assert.throws(() => publishNoReplace(src, dest), { code: 'EINVAL' });
  // Grandchild directory is rejected even with allowChildDir.
  assert.throws(() => publishNoReplace(deepSrc, dest, { allowChildDir: true }), { code: 'EINVAL' });

  // Symlinked / junction child directory is rejected even with allowChildDir.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-child-outside-801-'));
  t.after(() => rmTemp(outside));
  fs.writeFileSync(path.join(outside, 'original'), 'outside', { mode: 0o600 });
  const linkStage = path.join(dir, '.hm-restore-link');
  fs.symlinkSync(outside, linkStage, directoryLink);
  assert.throws(() => publishNoReplace(path.join(linkStage, 'original'), dest, { allowChildDir: true }), { code: 'EINVAL' });

  // Direct child staging dir succeeds and consumes source without replacing an existing target.
  publishNoReplace(src, dest, { allowChildDir: true });
  assert.deepEqual(fs.readdirSync(stage), ['deep']);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'from-child');

  fs.writeFileSync(src, 'second', { flag: 'wx', mode: 0o600 });
  assert.throws(() => publishNoReplace(src, dest, { allowChildDir: true }), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(dest, 'utf8'), 'from-child');
  assert.equal(fs.readFileSync(src, 'utf8'), 'second');

  // Works through a symlinked parent alias (like /var -> /private/var on macOS).
  const alias = path.join(outside, 'parent-alias');
  fs.symlinkSync(dir, alias, directoryLink);
  const dest2 = path.join(alias, 'target2.txt');
  publishNoReplace(path.join(alias, '.hm-restore-stage', 'original'), dest2, { allowChildDir: true });
  assert.equal(fs.readFileSync(path.join(dir, 'target2.txt'), 'utf8'), 'second');
});

test('#801: leftover guard draft does not block sync recovery of a subsequent stale lock', t => {
  const { dir, lock } = lockFixture(t);
  const dead = deadPid();
  const openedGuardDrafts = [];
  const realOpen = fs.openSync;
  const realUnlink = fs.unlinkSync;
  let blockFirstDraftUnlink = true;
  let capturing = false;

  t.mock.method(fs, 'openSync', (filePath, ...rest) => {
    if (capturing && typeof filePath === 'string' && filePath.startsWith(`${lock}.recover.`) && filePath.endsWith('.tmp')) {
      openedGuardDrafts.push(filePath);
    }
    return realOpen(filePath, ...rest);
  });
  t.mock.method(fs, 'unlinkSync', filePath => {
    if (blockFirstDraftUnlink && typeof filePath === 'string' && filePath.startsWith(`${lock}.recover.`) && filePath.endsWith('.tmp')) {
      blockFirstDraftUnlink = false;
      throw Object.assign(new Error('Simulated cleanup failure'), { code: 'EPERM' });
    }
    return realUnlink(filePath);
  });

  // First stale lock recovery leaves its guard draft behind on disk.
  fs.writeFileSync(lock, `${dead}.crashed1.${OWNER_SCOPE}`, { flag: 'wx', mode: 0o600 });
  capturing = true;
  const release1 = acquireWriterLock(lock, { waitMs: 0, requireDeadOwner: true });
  capturing = false;
  assert.equal(typeof release1, 'function');
  release1();

  assert.equal(openedGuardDrafts.length, 1);
  const firstDraft = openedGuardDrafts[0];
  assert.match(path.basename(firstDraft), new RegExp(`\\.recover\\.${process.pid}\\.guard-[0-9a-f]{16}\\.${OWNER_SCOPE}\\.tmp$`));
  // On filesystems without hard links native move consumes the draft; recreate it to assert non-collision.
  try {
    fs.writeFileSync(firstDraft, 'leftover', { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }

  // Second stale lock recovery in the same process must use a fresh guard draft name and succeed.
  fs.writeFileSync(lock, `${dead}.crashed2.${OWNER_SCOPE}`, { flag: 'wx', mode: 0o600 });
  capturing = true;
  const release2 = acquireWriterLock(lock, { waitMs: 0, requireDeadOwner: true });
  capturing = false;
  assert.equal(typeof release2, 'function');
  release2();

  assert.equal(openedGuardDrafts.length, 2);
  assert.notEqual(openedGuardDrafts[1], firstDraft);
  assert.equal(fs.existsSync(firstDraft), true, 'the leftover draft from the first recovery is preserved');
  assert.deepEqual(fs.readdirSync(dir), [path.basename(firstDraft)]);
});

test('#801: leftover guard draft does not block async recovery of a subsequent stale lock', async t => {
  const { dir, lock } = lockFixture(t);
  const dead = deadPid();
  const openedGuardDrafts = [];
  const realOpen = fs.promises.open;
  const realUnlink = fs.promises.unlink;
  let blockFirstDraftUnlink = true;
  let capturing = false;

  t.mock.method(fs.promises, 'open', async (filePath, ...rest) => {
    if (capturing && typeof filePath === 'string' && filePath.startsWith(`${lock}.recover.`) && filePath.endsWith('.tmp')) {
      openedGuardDrafts.push(filePath);
    }
    return realOpen(filePath, ...rest);
  });
  t.mock.method(fs.promises, 'unlink', async filePath => {
    if (blockFirstDraftUnlink && typeof filePath === 'string' && filePath.startsWith(`${lock}.recover.`) && filePath.endsWith('.tmp')) {
      blockFirstDraftUnlink = false;
      throw Object.assign(new Error('Simulated cleanup failure'), { code: 'EPERM' });
    }
    return realUnlink(filePath);
  });

  // First stale lock recovery leaves its guard draft behind on disk.
  fs.writeFileSync(lock, `${dead}.crashed1.${OWNER_SCOPE}`, { flag: 'wx', mode: 0o600 });
  let release1;
  try {
    capturing = true;
    release1 = await tryStrictWriterLockAsync(lock);
  } catch (err) {
    if (err.code !== 'ENOTSUP') throw err;
    t.skip('this volume cannot publish a strict lock');
    return;
  } finally {
    capturing = false;
  }
  assert.equal(typeof release1, 'function');
  await release1();

  assert.equal(openedGuardDrafts.length, 1);
  const firstDraft = openedGuardDrafts[0];
  assert.match(path.basename(firstDraft), new RegExp(`\\.recover\\.${process.pid}\\.guard-[0-9a-f]{16}\\.${OWNER_SCOPE}\\.tmp$`));
  try {
    fs.writeFileSync(firstDraft, 'leftover', { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }

  // Second stale lock recovery in the same process must use a fresh guard draft name and succeed.
  fs.writeFileSync(lock, `${dead}.crashed2.${OWNER_SCOPE}`, { flag: 'wx', mode: 0o600 });
  capturing = true;
  const release2 = await tryStrictWriterLockAsync(lock).finally(() => { capturing = false; });
  assert.equal(typeof release2, 'function');
  await release2();

  assert.equal(openedGuardDrafts.length, 2);
  assert.notEqual(openedGuardDrafts[1], firstDraft);
  assert.equal(fs.existsSync(firstDraft), true, 'the leftover draft from the first recovery is preserved');
  assert.deepEqual(fs.readdirSync(dir), [path.basename(firstDraft)]);
});

for (const asyncLock of [false, true]) {
  const label = asyncLock ? 'async' : 'sync';
  test(`#801: legacy fixed guard draft and dead unique-token guard do not block ${label} recovery`, async t => {
    const { dir, lock } = lockFixture(t);
    const dead = deadPid();
    const legacyDraft = `${lock}.recover.${process.pid}.guard.${OWNER_SCOPE}.tmp`;
    fs.writeFileSync(legacyDraft, 'legacy-leftover', { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(lock, `${dead}.crashed.${OWNER_SCOPE}`, { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(`${lock}.recover`, `${dead}.guard-0123456789abcdef.${OWNER_SCOPE}`, { flag: 'wx', mode: 0o600 });

    let release;
    try {
      release = asyncLock
        ? await tryStrictWriterLockAsync(lock)
        : acquireWriterLock(lock, { waitMs: 0, requireDeadOwner: true });
    } catch (err) {
      if (err.code !== 'ENOTSUP') throw err;
      t.skip('this volume cannot publish a strict lock');
      return;
    }
    assert.equal(typeof release, 'function');
    await release();
    assert.equal(fs.readFileSync(legacyDraft, 'utf8'), 'legacy-leftover');
    assert.deepEqual(fs.readdirSync(dir), [path.basename(legacyDraft)]);
  });
}

test('#801: atomic write lock reservation recognizes unique recovery guard draft names', t => {
  const { dir } = lockFixture(t);
  const writeLock = writeTargetLockPath(path.join(dir, 'target.json'));
  assert.equal(isWriteLockPath(`${writeLock}.recover.${process.pid}.guard.${OWNER_SCOPE}.tmp`), true);
  assert.equal(isWriteLockPath(`${writeLock}.recover.${process.pid}.guard-0123456789abcdef.${OWNER_SCOPE}.tmp`), true);
  assert.equal(isWriteLockPath(`${writeLock}.recover7.${process.pid}.guard-fedcba9876543210.${OWNER_SCOPE}.tmp`), true);
  assert.equal(isWriteLockPath(`${writeLock}.recover.${process.pid}.guard-short.${OWNER_SCOPE}.tmp`), false);
});
});

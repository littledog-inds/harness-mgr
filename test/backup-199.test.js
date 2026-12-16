import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
} from '../src/backup.js';
import {
  setColorEnabled,
  isColorEnabled,
  setIconMode,
  getIconMode,
  visibleLength,
  stripAnsi,
} from '../src/ansi.js';
import {
  createBackupModalState,
  renderBackupModal,
} from '../src/tui/backup.js';
import { buildCommandPaletteItems, filterPaletteItems } from '../src/tui/palette.js';
import { createInitialTuiState, dismissActiveModal, renderFrame, runTui } from '../src/tui.js';
import { rmTemp } from './helpers/rm-temp.js';
import { runCliInProcess, withNoAutoBackup } from './helpers/in-process-cli.js';
import { waitForCondition } from './helpers/wait-for.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';

function createSandbox(prefix = 'hm-backup-199-') {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(rawRoot) : fs.realpathSync(rawRoot);
  const homeDir = path.join(root, 'home');
  const appDataDir = path.join(homeDir, 'AppData', 'Roaming');
  const localAppDataDir = path.join(homeDir, 'AppData', 'Local');
  const configDir = IS_WIN
    ? path.join(localAppDataDir, 'harness-mgr')
    : path.join(root, 'config', 'harness-mgr');
  const cacheDir = IS_WIN
    ? path.join(localAppDataDir, 'harness-mgr')
    : path.join(root, 'cache', 'harness-mgr');
  const outsideDir = path.join(root, 'outside');
  const exportDir = path.join(root, 'export-out');

  for (const d of [homeDir, configDir, cacheDir, appDataDir, localAppDataDir, outsideDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const env = withNoAutoBackup({
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: appDataDir,
    LOCALAPPDATA: localAppDataDir,
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
    HM_CONFIG_DIR: configDir,
    HM_NO_WELCOME: '1',
    NO_COLOR: '1',
    TERM: 'xterm-256color',
    CI: '1',
  });
  // Isolate subprocesses from any ambient developer HM_BACKUP_DIR (Round 3 H1)
  delete env.HM_BACKUP_DIR;

  return {
    root,
    homeDir,
    configDir,
    cacheDir,
    appDataDir,
    localAppDataDir,
    outsideDir,
    exportDir,
    env,
    opts: {
      homeDir,
      configDir,
      appData: appDataDir,
      localAppData: localAppDataDir,
    },
    cleanup() {
      rmTemp(root);
    },
  };
}

function runHmSubprocess(args, sb, extraEnv = {}) {
  const result = spawnSync(process.execPath, [HM_BIN, ...args], {
    cwd: sb.root,
    env: withNoAutoBackup({ ...sb.env, ...extraEnv }),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    // Match the Windows CLI matrix budget for slow disk operations on loaded runners.
    timeout: IS_WIN ? 45_000 : 20_000,
  });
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
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, opts);
  return filePath;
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
    const { createTuiActions } = await import('../src/tui/actions.js');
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
    const { createTuiActions } = await import('../src/tui/actions.js');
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

// Issue #646: Time Machine Backup Explorer tests
// Covers: read-only catalog layer, O(N) SHA-256 diffSnapshots, pathHistory, readSnapshotFile,
// shell startup profiles & secret masking, CLI parity (diff/log/show --changed/restore --exact),
// MCP parity (hm_backup_log + hm_backup_diff against), and 3-pane Time Machine TUI render & keypresses.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  createBackupSnapshot,
  getBackupSnapshot,
  getBackupStoreDir,
  listBackupSnapshots,
  restoreBackupSnapshot,
  setBackupSnapshotPinned,
} from '../../src/backup.js';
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
import {
  commitExactRestoreRemovals,
  computeCompleteCapturedDirs,
  planExactRestoreRemovals,
} from '../../src/backup-exact-restore.js';
import { createDefaultToolHandlers, createMcpServer } from '../../src/mcp-server.js';
import * as backupMod from '../../src/backup.js';
import { createBackupModalState, renderBackupModal, scrollBackupModal } from '../../src/tui/backup.js';
import { createBackupActions } from '../../src/tui/actions/backup.js';
import { createTuiActions } from '../../src/tui/actions.js';
import { ActionBindings } from '../../src/tui/action-bindings.js';
import { handleBackupModalKeypress } from '../../src/tui/keypress/backup-modal.js';
import {
  getIconMode,
  isColorEnabled,
  setColorEnabled,
  setIconMode,
  setTheme,
  stripAnsi,
  visibleLength,
} from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

// Synthetic test secrets assembled at runtime so gitleaks never flags static fixtures.
const FAKE_OPENAI_KEY = ['sk', 'proj', 'tm646' + 'A'.repeat(24)].join('-');
const FAKE_GH_TOKEN = ['ghp', 'tm646' + 'b'.repeat(24)].join('_');
const FAKE_OPAQUE_SECRET = ['opaque', 'shell', 'cred', '9876543210'].join('_');

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function createSandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-646-')));
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'cfg');
  const backupDir = path.join(configDir, 'backups');
  const xdgConfigHome = path.join(root, 'xdg');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(xdgConfigHome, { recursive: true });
  t.after(() => rmTemp(root));
  const opts = { homeDir, configDir, backupDir, xdgConfigHome };
  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    HM_CONFIG_DIR: configDir,
    HM_BACKUP_DIR: backupDir,
    XDG_CONFIG_HOME: xdgConfigHome,
    NO_COLOR: '1',
  };
  return { root, homeDir, configDir, backupDir, xdgConfigHome, opts, env };
}

function runCli(args, sb) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: REPO_ROOT,
    env: sb.env,
    encoding: 'utf8',
  });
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
  prodActions.toggleDiffModeAction();
  await new Promise((r) => setTimeout(r, 30));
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

// Comprehensive tests for #645: hm undo, snapshot refs (latest/-N/prefix/before:<local-time>/last-pre-restore),
// local-time labels, distinct [pre-restore] badge, accurate dry-run, diff added files & non-zero exit,
// symlink rollback (dotfiles link / skills sync), activity.jsonl backupId, and CLI/TUI/doc parity.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { stripAnsi, visibleLength } from '../src/ansi.js';
import {
  createBackupSnapshot,
  createPreMutationBackup,
  deleteBackupSnapshot,
  deleteBackupSnapshotAsync,
  diffBackupSnapshot,
  diffBackupSnapshotAsync,
  exportBackupSnapshot,
  exportBackupSnapshotAsync,
  findUndoBackupSnapshot,
  getBackupSnapshot,
  pruneBackupStore,
  pruneBackupStoreAsync,
  resolveBackupSnapshotRef,
  restoreBackupSnapshot,
  restoreBackupSnapshotAsync,
  setBackupSnapshotPinned,
  setBackupSnapshotPinnedAsync,
  tryWithBackupStoreLock,
} from '../src/backup.js';
import { verifyBackupStore } from '../src/backup-verify.js';
import { deleteSnapshotUnlockedAsync, verifyPreRestoreAgainstPreview } from '../src/backup-ops.js';
import { buildAddedDiffEntriesFromTargets, buildAddedDiffEntriesFromTargetsAsync, buildDiffDiscoveryOpts, buildLiveDiscoveryErrorEntries } from '../src/backup-diff-added.js';
import { validCreationPath } from '../src/backup-created-file.js';
import { ensureCleanExportDestinationAsync } from '../src/backup-export-helpers.js';
import { scanSkillSyncManifestSizes, scanSkillSyncManifestSizesAsync } from '../src/backup-sidecars.js';
import { runBackupRollback } from '../src/cli/backup-undo.js';
import { findPendingDotfilesOwnershipSync, syncDotfilesStateAfterUndo, verifyPendingOwnershipUnderLock } from '../src/backup-undo-dotfiles.js';
import { formatLocalBackupTime, formatLocalTimezoneLabel, parseBeforeLocalTime } from '../src/backup-time.js';
import { filterUndoEntriesDetailed, isPreOpTrigger, matchesHarnessEntryPath, matchesUndoPathFilter, normalizeUndoHarnessId, parseSnapshotRef, resolveSnapshotRefFromList } from '../src/backup-refs.js';
import { linkDotfiles, loadDotfilesState } from '../src/dotfiles.js';
import { createMouseHandler } from '../src/tui/mouse.js';
import { ConfigController } from '../src/tui/config-controller.js';
import { RunModalController } from '../src/tui/run-modal-controller.js';
import { JSON_SCHEMA_VERSION, validateCliJsonPayload } from '../src/json-contracts.js';
import { parseCliArgs } from '../src/cli/shared.js';
import { readActivityLog, sanitizeActivityEntry } from '../src/activity-log.js';
import { ERROR_JOURNAL_FILENAME } from '../src/error-journal.js';
import { createBackupModalState, renderBackupModal } from '../src/tui/backup.js';
import { createTuiActions } from '../src/tui/actions.js';
import { handleBackupModalKeypress, handleBackupModalPaste } from '../src/tui/keypress/backup-modal.js';
import { createMutationGate, guardMutationServices, runWithInputSource } from '../src/remote/capability.js';
import { rmTemp } from './helpers/rm-temp.js';
import { runCliInProcess, withNoAutoBackup } from './helpers/in-process-cli.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

function createSandbox(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-645-')));
  t.after(() => rmTemp(base));
  const homeDir = path.join(base, 'home');
  const configDir = path.join(base, 'config');
  const cacheDir = path.join(base, 'cache');
  const backupDir = path.join(configDir, 'backups');
  for (const d of [homeDir, configDir, cacheDir]) fs.mkdirSync(d, { recursive: true });
  const opts = { homeDir, configDir, cacheDir, backupDir };
  const env = withNoAutoBackup({
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CODEX_HOME: path.join(homeDir, '.codex'),
    CLAUDE_CONFIG_DIR: '',
    OPENCODE_CONFIG: '',
    OPENCODE_CONFIG_DIR: '',
    XDG_CONFIG_HOME: path.join(base, 'xdg-config'),
    XDG_CACHE_HOME: path.join(base, 'xdg-cache'),
    HM_CONFIG_DIR: configDir,
    HM_CACHE_DIR: cacheDir,
    HM_BACKUP_DIR: backupDir,
    HM_NO_WELCOME: '1',
    HM_NO_PATH_CHECK: '1',
    HM_NO_DEPRECATION: '1',
    NO_COLOR: '1',
  });
  return { base, homeDir, configDir, cacheDir, backupDir, opts, env };
}

function runHmSubprocess(args, sb, extraEnv = {}, spawnOpts = {}) {
  return spawnSync(process.execPath, [HM_BIN, ...args], {
    shell: false,
    encoding: 'utf8',
    timeout: process.platform === 'win32' ? 60_000 : 25_000,
    ...spawnOpts,
    env: withNoAutoBackup({ ...sb.env, ...extraEnv }),
  });
}

async function runHm(args, sb, extraEnv = {}, spawnOpts = {}) {
  return runCliInProcess(args, {
    cwd: spawnOpts.cwd,
    env: withNoAutoBackup({ ...sb.env, ...extraEnv }),
  });
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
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

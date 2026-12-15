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
  deleteBackupSnapshotAsync,
  diffBackupSnapshot,
  diffBackupSnapshotAsync,
  exportBackupSnapshot,
  exportBackupSnapshotAsync,
  findUndoBackupSnapshot,
  getBackupSnapshot,
  pruneBackupStoreAsync,
  resolveBackupSnapshotRef,
  restoreBackupSnapshot,
  restoreBackupSnapshotAsync,
  setBackupSnapshotPinnedAsync,
  tryWithBackupStoreLock,
} from '../src/backup.js';
import { verifyBackupStore } from '../src/backup-verify.js';
import { deleteSnapshotUnlockedAsync, verifyPreRestoreAgainstPreview } from '../src/backup-ops.js';
import { buildAddedDiffEntriesFromTargets, buildAddedDiffEntriesFromTargetsAsync, buildLiveDiscoveryErrorEntries } from '../src/backup-diff-added.js';
import { ensureCleanExportDestinationAsync } from '../src/backup-export-helpers.js';
import { runBackupRollback } from '../src/cli/backup-undo.js';
import { formatLocalBackupTime, formatLocalTimezoneLabel, parseBeforeLocalTime } from '../src/backup-time.js';
import { filterUndoEntriesDetailed, matchesHarnessEntryPath, matchesUndoPathFilter, normalizeUndoHarnessId, parseSnapshotRef, resolveSnapshotRefFromList } from '../src/backup-refs.js';
import { JSON_SCHEMA_VERSION, validateCliJsonPayload } from '../src/json-contracts.js';
import { parseCliArgs } from '../src/cli/shared.js';
import { readActivityLog, sanitizeActivityEntry } from '../src/activity-log.js';
import { createBackupModalState, renderBackupModal } from '../src/tui/backup.js';
import { createTuiActions } from '../src/tui/actions.js';
import { handleBackupModalKeypress, handleBackupModalPaste } from '../src/tui/keypress/backup-modal.js';
import { createMutationGate, guardMutationServices, runWithInputSource } from '../src/remote/capability.js';
import { rmTemp } from './helpers/rm-temp.js';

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
  const env = {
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
  };
  return { base, homeDir, configDir, cacheDir, backupDir, opts, env };
}

function runHm(args, sb, extraEnv = {}, spawnOpts = {}) {
  return spawnSync(process.execPath, [HM_BIN, ...args], {
    shell: false,
    encoding: 'utf8',
    timeout: 25_000,
    ...spawnOpts,
    env: { ...sb.env, ...extraEnv },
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

test('#645 ref resolver end-to-end across show, diff, restore, pin, unpin, delete, export (core & CLI)', (t) => {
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
    const showRes = runHm(['backup', 'show', ref, '--json'], sb);
    assert.equal(showRes.status, 0, `${ref}: ${showRes.stderr}`);
    assert.equal(JSON.parse(showRes.stdout).snapshot.id, expectedId);
  }

  // CLI diff with -1 exits 1 when live differs
  const diffCli = runHm(['backup', 'diff', '-1'], sb);
  assert.equal(diffCli.status, 1);
  assert.match(diffCli.stdout, /"v":1/);
  assert.match(diffCli.stdout, /"v":3/);

  // CLI pin/unpin with refs + [pinned] in list & show
  const pinRes = runHm(['backup', 'pin', '-1', '--json'], sb);
  assert.equal(pinRes.status, 0, pinRes.stderr);
  assert.deepEqual(
    { ok: JSON.parse(pinRes.stdout).ok, id: JSON.parse(pinRes.stdout).id, pinned: JSON.parse(pinRes.stdout).pinned },
    { ok: true, id: s1.snapshot.id, pinned: true }
  );
  const listPinned = runHm(['backup', 'list'], sb);
  assert.equal(listPinned.status, 0, listPinned.stderr);
  assert.match(listPinned.stdout, /\[pinned\]/);
  const showPinned = runHm(['backup', 'show', '-1'], sb);
  assert.equal(showPinned.status, 0);
  assert.match(showPinned.stdout, /Pinned:\s+yes/);

  const unpinRes = runHm(['backup', 'unpin', s1.snapshot.id.slice(0, 14), '--json'], sb);
  assert.equal(unpinRes.status, 0, unpinRes.stderr);
  assert.equal(JSON.parse(unpinRes.stdout).pinned, false);

  // CLI restore with -1 creates pre-restore snapshot, then last-pre-restore resolves it
  const restRes = runHm(['backup', 'restore', '-1', '--yes', '--json'], sb);
  assert.equal(restRes.status, 0, restRes.stderr);
  const restJson = JSON.parse(restRes.stdout);
  assert.equal(restJson.snapshotId, s1.snapshot.id);
  assert.ok(restJson.preRestoreSnapshotId);
  assert.equal(fs.readFileSync(cfg, 'utf8'), '{"v":1}\n');

  const showPre = runHm(['backup', 'show', 'last-pre-restore', '--json'], sb);
  assert.equal(showPre.status, 0, showPre.stderr);
  assert.equal(JSON.parse(showPre.stdout).snapshot.id, restJson.preRestoreSnapshotId);

  // Distinct [pre-restore] badge in CLI list
  const listAfterRestore = runHm(['backup', 'list'], sb);
  assert.equal(listAfterRestore.status, 0);
  assert.match(listAfterRestore.stdout, /\[pre-restore\]/);

  // CLI export with last-pre-restore
  const expDir = path.join(sb.base, 'export-pre');
  const expRes = runHm(['backup', 'export', 'last-pre-restore', expDir, '--redact', '--json'], sb);
  assert.equal(expRes.status, 0, expRes.stderr);
  assert.equal(JSON.parse(expRes.stdout).snapshotId, restJson.preRestoreSnapshotId);

  // CLI delete with last-pre-restore
  const delRes = runHm(['backup', 'delete', 'last-pre-restore', '--yes', '--json'], sb);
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
  const diffClean = runHm(['backup', 'diff', 'latest'], sb);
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
  const dryCli = runHm(['backup', 'restore', 'latest', '--dry-run'], sb);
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
  const diffHuman = runHm(['backup', 'diff', 'latest'], sb);
  assert.equal(diffHuman.status, 1);
  assert.ok(diffHuman.stdout.includes('absent:'), 'Added file header should show absent in backup');
  assert.ok(!diffHuman.stdout.includes('secret-opaque-token-12345'));

  const diffJson = runHm(['backup', 'diff', 'latest', '--json'], sb);
  assert.equal(diffJson.status, 1);
  const parsed = JSON.parse(diffJson.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.hasErrors, false);
  assert.equal(parsed.hasDifferences, true);
  assert.ok(parsed.files.some((f) => f.path === addedFile && f.status === 'added'));
});

// ── 4. hm undo / hm backup rollback + symlink rollback (dotfiles link & skills sync) ──

test('#645 hm undo & hm backup rollback: filters (--harness, --action, --path), preview, pre-restore, and activity backupId', (t) => {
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
  const undoClaudeDry = runHm(['undo', '--harness', 'claude', '--dry-run', '--json'], sb);
  assert.equal(undoClaudeDry.status, 0, undoClaudeDry.stderr);
  const dryJson = JSON.parse(undoClaudeDry.stdout);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.snapshotId, preClaude.snapshot.id);
  assert.equal(dryJson.changedFiles.length, 1);

  // Non-interactive without --yes exits 2
  const noYes = runHm(['undo', '--harness', 'claude'], sb);
  assert.equal(noYes.status, 2);

  // Execute `hm undo --harness claude --yes --json`
  const undoClaude = runHm(['undo', '--harness', 'claude', '--yes', '--json'], sb);
  assert.equal(undoClaude.status, 0, undoClaude.stderr);
  const undoJson = JSON.parse(undoClaude.stdout);
  assert.equal(undoJson.ok, true);
  assert.equal(undoJson.snapshotId, preClaude.snapshot.id);
  assert.ok(undoJson.preRestoreSnapshotId);
  assert.equal(fs.readFileSync(claudeCfg, 'utf8'), '{"claude":"before"}\n');
  assert.equal(fs.readFileSync(codexCfg, 'utf8'), 'model = "after"\n');

  // Alias `hm backup rollback --action update --path config.toml --yes`
  const rollbackCodex = runHm(['backup', 'rollback', '--action', 'update', '--path', 'config.toml', '--yes', '--json'], sb);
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

test('#645 hm undo safely reverses hm dotfiles link and hm skills sync managed symlinks', (t) => {
  const sb = createSandbox(t);

  // 1) hm dotfiles link -> hm undo --action dotfiles-link
  const liveClaude = writeFile(path.join(sb.homeDir, '.claude', 'settings.json'), '{"local":"original"}\n');
  const dotRepo = path.join(sb.base, 'dotfiles');
  const repoClaude = writeFile(path.join(dotRepo, 'configs', 'claude', 'settings.json'), '{"repo":"linked"}\n');

  const linkRes = runHm(['dotfiles', 'link', '--source', dotRepo, '--yes', '--json'], sb);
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
  const undoDotfiles = runHm(['undo', '--action', 'dotfiles-link', '--yes', '--json'], sb);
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

  const undoSkills = runHm(['undo', '--action', 'skills-sync', '--yes', '--json'], sb);
  assert.equal(undoSkills.status, 0, undoSkills.stderr || undoSkills.stdout);
  assert.equal(fs.lstatSync(skillCopyDir).isDirectory(), true);
  assert.equal(fs.lstatSync(skillCopyDir).isSymbolicLink(), false);
  assert.match(fs.readFileSync(copySkillMd, 'utf8'), /local body/);
  assert.match(fs.readFileSync(canonSkillMd, 'utf8'), /canonical body/);
});

test('#645 activity.jsonl: sanitizeActivityEntry validates backupId strictly and hm config records backupId', (t) => {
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
  const cfgRes = runHm(['config', 'density', 'compact'], sb);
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
  const badVerify = runHm(['backup', 'verify', '--harness', 'claude'], sb);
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
    const r = runHm(args, sb);
    assert.equal(r.status, 2, `expected exit 2 for ${args.join(' ')}, got ${r.status}: ${r.stderr}`);
  }
  assert.equal(findUndoBackupSnapshot({ ...sb.opts, targetPath: '   ' }).code, 'EINVAL');

  // P1 #5: when all files already match, undo does not write or create a pre-restore snapshot
  const noopUndo = runHm(['undo', '--yes', '--json'], sb);
  assert.equal(noopUndo.status, 0, noopUndo.stderr);
  const noopJson = JSON.parse(noopUndo.stdout);
  assert.equal(noopJson.ok, true);
  assert.equal(noopJson.restored.length, 0);
  assert.equal(noopJson.preRestoreSnapshotId, null);
  assert.equal(validateCliJsonPayload('undo', noopJson).ok, true);

  // Modify only claudeCfg (openCodeAgents & bigFile stay unchanged); verify only the 1 changed file is restored & redo hint uses exact ID
  writeFile(claudeCfg, '{"claude":2}\n');
  const liveUndo = runHm(['undo', '--yes'], sb);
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
  const noInputUndo = runHm(['undo', '--path', claudeCfg, '--no-input'], sb);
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
    const symUndo = runHm(['undo', symSnap.snapshot.id, '--yes'], sb);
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

  const refusedScoped = runHm(['undo', preMultiSkill.snapshot.id, '--path', skillFileA, '--yes'], sb);
  assert.equal(refusedScoped.status, 1);
  assert.match(refusedScoped.stderr, /parent directory symlink/i);
  assert.equal(fs.lstatSync(multiSkillLive).isSymbolicLink(), true, 'directory symlink must remain intact after refusal');

  // Targeting the full linked directory succeeds and restores both files
  const fullDirUndo = runHm(['undo', preMultiSkill.snapshot.id, '--path', multiSkillLive, '--yes'], sb);
  assert.equal(fullDirUndo.status, 0, fullDirUndo.stderr);
  assert.equal(fs.lstatSync(multiSkillLive).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(skillFileA, 'utf8'), '# local A\n');
  assert.equal(fs.readFileSync(skillFileB, 'utf8'), '# local B\n');
  assert.match(fullDirUndo.stdout, /move restored paths aside/i);

  // P2 #4: dry-run undo preview does not write `.store.lock`
  const lockPath = path.join(sb.backupDir, '.store.lock');
  assert.equal(fs.existsSync(lockPath), false);
  const dryNoLock = runHm(['undo', snap1.snapshot.id, '--dry-run', '--json'], sb);
  assert.equal(dryNoLock.status, 0, dryNoLock.stderr);
  assert.equal(fs.existsSync(lockPath), false, 'dry-run preview must not create .store.lock');

  // P2 #5: redo hint qualifies recreated files when undo recreates a deleted file alongside an overwrite
  writeFile(claudeCfg, '{"claude":5}\n');
  fs.unlinkSync(openCodeAgents);
  const mixedUndo = runHm(['undo', snap1.snapshot.id, '--yes'], sb);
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
  const unsafeUndo = runHm(['undo', unsafeSnap.snapshot.id, '--cwd', unsafeProj, '--yes'], sb);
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
  const cwdBUndo = runHm(['undo', snapAB.snapshot.id, '--cwd', projB, '--path', 'CLAUDE.md', '--yes'], sb, {}, { cwd: projA });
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
  const unmanagedRefused = runHm(['undo', snap1.snapshot.id, '--yes'], sb);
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
  const badHarness = runHm(['undo', '--harness', 'claude-test', '--yes'], sb);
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
  const dotRefused = runHm(['undo', preDotfiles.snapshot.id, '--yes'], sb);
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
    [{ kind: 'file', path: driftPath, sha256: 'a'.repeat(64), mode: 0o600 }],
    { expectedPreviewState: previewStub },
    (p) => p,
    '20261214T160500Z-abcdef12'
  );
  assert.equal(modeDrift.ok, false);
  assert.equal(modeDrift.code, 'ECONFLICT');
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
  const savedHmBackupDir = process.env.HM_BACKUP_DIR;
  const savedHmConfigDir = process.env.HM_CONFIG_DIR;
  let promptBuf = '';
  try {
    process.env.HOME = sb.homeDir;
    process.env.HM_BACKUP_DIR = sb.backupDir;
    process.env.HM_CONFIG_DIR = sb.configDir;
    const fakeIn = Object.assign(new PassThrough(), { isTTY: true });
    const fakeOut = Object.assign(new PassThrough(), { isTTY: true });
    fakeOut.on('data', (chunk) => { promptBuf += String(chunk); });
    fakeIn.end('n\n');
    await runBackupRollback(
      { flags: new Set(), positional: [], stdin: fakeIn, stdout: fakeOut, stderr: fakeOut, env: {}, noInput: false, activity: { set() {} } },
      { aliasCommand: 'hm undo', hasExplicitRef: true, ref: createOnlySnap.snapshot.id, reportError: () => {} }
    );
  } finally {
    if (savedHomeEnv === undefined) delete process.env.HOME; else process.env.HOME = savedHomeEnv;
    if (savedHmBackupDir === undefined) delete process.env.HM_BACKUP_DIR; else process.env.HM_BACKUP_DIR = savedHmBackupDir;
    if (savedHmConfigDir === undefined) delete process.env.HM_CONFIG_DIR; else process.env.HM_CONFIG_DIR = savedHmConfigDir;
  }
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
    const leafRefused = runHm(['undo', preCfg.snapshot.id, '--yes'], sb);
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
  const undoClaudeSource = runHm(['undo', preSrcSync.snapshot.id, '--yes'], sb);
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
  const unrelatedRefused = runHm(['undo', preUnrelated.snapshot.id, '--yes'], sb);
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
  const binRefused = runHm(['undo', preBinSync.snapshot.id, '--yes'], sb);
  assert.equal(binRefused.status, 1);
  assert.match(binRefused.stderr, /manifest-only asset/i);
  assert.equal(fs.lstatSync(binSkillTarget).isSymbolicLink(), true);

  // 6) Oversized (> 2 MiB) live file cannot be hashed during preview -> undo & expectedPreviewState abort with ECONFLICT
  fs.writeFileSync(claudeCfg, 'x'.repeat(2 * 1024 * 1024 + 64));
  const oversizedDry = restoreBackupSnapshot(preCfg.snapshot.id, { ...sb.opts, targetPaths: [claudeCfg], dryRun: true });
  assert.equal(oversizedDry.ok, true);
  assert.ok(oversizedDry.restored[0].previewState.liveReadError, 'oversized preview must record liveReadError');
  const oversizedUndo = runHm(['undo', preCfg.snapshot.id, '--yes'], sb);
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

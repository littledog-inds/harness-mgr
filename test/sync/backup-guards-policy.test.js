import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isolateCoordProfile } from '../helpers/coord-ancestors.js';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSandbox as createSharedSandbox, writeFileEnsure as writeSharedFileEnsure } from '../helpers/sandbox.js';
import { runHm as runSharedHm } from '../helpers/run-hm.js';
import { maskStructuredSecrets, redactStructuredConfigText } from '../../src/structured-redaction.js';
import * as backupMod from '../../src/backup.js';
import {
  listBackupSnapshots,
  getBackupSnapshot,
  createBackupSnapshot,
  diffBackupSnapshot,
  diffBackupSnapshotAsync,
  pruneBackupStore,
  restoreBackupSnapshot,
  restoreBackupSnapshotAsync,
  readBackupEntryBytes,
  tryWithBackupStoreLock,
  BACKUP_SCHEMA_VERSION,
  MAX_MANIFEST_BYTES,
  classifyBackupTargetEligibility,
  computeBackupScope,
  computeCompatibleBackupScopes,
  createBackupSnapshotAsync,
  createPreMutationBackup,
  deleteBackupSnapshot,
  discoverBackupTargetsDetailed,
  discoverBackupTargetsDetailedAsync,
  exportBackupSnapshot,
  exportBackupSnapshotAsync,
  getBackupStoreDir,
  importBackupSnapshot,
  pruneBackupStoreAsync,
  setBackupSnapshotPinned,
} from '../../src/backup.js';
import {
  getDotfilesStatus,
  linkDotfiles,
  protectDotfilesSource,
  exportDotfiles,
  buildWslDotfilesProbeScript,
  classifyDotfilePathExclusion,
  discoverHostDotfiles,
} from '../../src/dotfiles.js';
import { createDefaultToolHandlers, createMcpServer } from '../../src/mcp-server.js';
import { createBackupModalState, renderBackupModal } from '../../src/tui/backup.js';
import { stripAnsi } from '../../src/ansi.js';
import { buildRedactedUnifiedDiff, applyDoctorFix, createDoctorFixBatches } from '../../src/doctor-fixers.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { runCliInProcess, withNoAutoBackup } from '../helpers/in-process-cli.js';
import { waitForCondition } from '../helpers/wait-for.js';
import {
  createGuardedMutators,
  createMutationBatch,
  harnessBackupTargets,
  harnessBackupTargetsAsync,
  snapshotBeforeMutation,
  snapshotForBatch,
  watchKeptInstall,
  withPreMutationSnapshot,
  createDestructiveGate,
  createSessionSnapshot,
  snapshotBeforeMutationSync,
  isAutoBackupDue,
  runAutoBackup,
} from '../../src/auto-backup.js';
import { runSelfUpdate } from '../../src/self-update.js';
import { skillCaptureProblem, createCleanupActions } from '../../src/tui/actions/cleanup.js';
import { QUARANTINE_DIR_NAME, verifyBackupStore } from '../../src/backup-verify.js';
import { createDestructiveGate as gateFromModule } from '../../src/destructive-gate.js';
import { guardPreMutation, guardReinstall } from '../../src/cli/pre-mutation.js';
import { validateCliJsonPayload } from '../../src/json-contracts.js';
import { MCP_BACKUP_TRIGGER } from '../../src/mcp-server-tools.js';
import { saveConfig } from '../../src/api.js';
import { realpathPhysical, canonicalizeNonLinkPrefix } from '../../src/physical-dir.js';
import crypto from 'node:crypto';
import { activityLogFingerprint, pinActivityLog } from '../../src/activity-log.js';
import { exportWithBackup } from '../../src/cli/dotfiles.js';
import { runTrustedPowerShell } from '../../src/remote/win-security.js';
import { isSerialMatrixCase } from '../../scripts/cli-matrix.mjs';
import {
  DEFAULT_BACKUP_CONFIG,
  DEFAULT_BACKUP_RETENTION,
  DEFAULT_MAX_STORE_BYTES,
  buildShellProfileTargetPaths,
  classifyPolicyPathExclusion,
  computeProtectedStoreFloor,
  isBundledSyncedSkillsPath,
  isProtectedBackupAuthPath,
  mergeBackupConfig,
  normalizeBackupConfig,
  parseBackupMaxStoreBytes,
} from '../../src/backup-policy.js';
import { validCreationPath } from '../../src/backup-created-file.js';
import { diffShellProfile, showShellProfile } from '../../src/shell-profiles/index.js';
import { decodeBackupTextBuffer } from '../../src/backup-catalog-helpers.js';
import { diffSnapshots, readSnapshotFile, redactBackupDiffText } from '../../src/backup-catalog.js';
import { reconcileDiffDiscoveryScope } from '../../src/backup-diff-added.js';
import { maskShellSecrets, parseShellProfile } from '../../src/shell-profiles/mask.js';
import { safeDanglingTarget } from '../../src/doctor/dangling-links.js';
import { isEligibleForCliAutoBackup, maybeRunCliAutoBackup, runBackupAutoCommand } from '../../src/cli/backup-auto.js';
import { loadConfigReadOnly, normalizeConfig, saveConfigSafe } from '../../src/config.js';
import { checkConfigSurfaceParity } from '../../scripts/check-release.mjs';

describe('backup-dotfiles-secrets-643', () => {
// #643: structural secret masking in backup diffs (CLI/TUI/MCP), redacted backup export + import,
// and dotfiles status/link/protect against secret content in the dotfiles source tree.


const {
  createBackupSnapshot,
  diffBackupSnapshot,
  diffBackupSnapshotAsync,
  exportBackupSnapshot,
  importBackupSnapshot,
  getBackupSnapshot,
  restoreBackupSnapshot,
} = backupMod;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';
const POSIX_ONLY = { skip: IS_WIN ? 'needs POSIX modes and sh hooks' : false };

// Opaque credentials: no vendor prefix and no secret-like key name, so only structure can find them.
const OPAQUE_A = ['a8f3c9e1', 'd2b74f60', '9e1d2b74', 'f60a8f3c'].join('');
const OPAQUE_B = ['Zq7Lm2Pw', 'X9vR4tKc', 'B6nY8sHd'].join('');
const OPAQUE_C = ['c0ffee11', '22334455', '66778899'].join('');
const GH_TOKEN = ['ghp', '1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZab'].join('_');

function createSandbox() {
  const sb = createSharedSandbox({
    prefix: 'hm-643-',
    extraEnv: { CI: '1' },
    deleteEnv: ['HM_DOTFILES_DIR', 'TYPESAFE_API_KEY'],
  });
  const sourceDir = path.join(sb.root, 'dotfiles-repo');
  fs.mkdirSync(sourceDir, { recursive: true });
  return { ...sb, sourceDir };
}

function writeFile(filePath, content) {
  return writeSharedFileEnsure(filePath, content);
}

function runHm(args, sb) {
  return runSharedHm(args, sb, {}, { timeout: 25_000 });
}

function assertNoOpaque(text, label) {
  for (const secret of [OPAQUE_A, OPAQUE_B, OPAQUE_C, GH_TOKEN]) {
    assert.equal(String(text).includes(secret), false, `${label} must not contain a credential`);
  }
}

/** Three MCP configs whose credentials sit under env/headers with non-secret names. */
function writeMcpConfigs(sb, generation) {
  const claude = writeFile(
    path.join(sb.homeDir, '.claude.json'),
    JSON.stringify(
      {
        mcpServers: {
          dd: { command: 'npx', env: { DD_SITE_ID: OPAQUE_A, REF: '${DD_KEY}' }, headers: { 'X-Tenant': OPAQUE_B } },
        },
        note: generation,
      },
      null,
      2
    ) + '\n'
  );
  const codex = writeFile(
    path.join(sb.homeDir, '.codex', 'config.toml'),
    `model = "${generation}"\n[mcp_servers.dd]\ncommand = "npx"\nenv = { DD_SITE_ID = "${OPAQUE_A}" }\n` +
      `http_headers.X-Tenant = "${OPAQUE_B}"\n[mcp_servers.dd.env]\nEXTRA = "${OPAQUE_C}"\n`
  );
  const yaml = writeFile(
    path.join(sb.homeDir, '.continue', 'config.yaml'),
    `name: ${generation}\nmcpServers:\n  - name: dd\n    env:\n      DD_SITE_ID: ${OPAQUE_A}\n    requestHeaders: {X-Tenant: "${OPAQUE_B}"}\n`
  );
  return [claude, codex, yaml];
}

test('#643 maskStructuredSecrets masks opaque env/header values in JSON, JSONC, TOML and YAML, keeps placeholders', () => {
  const json = maskStructuredSecrets(
    JSON.stringify({ mcpServers: { a: { env: { SITE: OPAQUE_A, REF: '${X}', EMPTY: '' }, headers: { 'X-Id': OPAQUE_B } } } }, null, 2),
    { filePath: 'settings.json' }
  );
  assertNoOpaque(json.text, 'json');
  assert.match(json.text, /"REF": "\$\{X\}"/);
  assert.equal(json.masked, 2);

  const jsonc = maskStructuredSecrets(`// note\n{ "env" /* c */ : { "A": "${OPAQUE_A}", }, }`, { filePath: 'opencode.jsonc' });
  assertNoOpaque(jsonc.text, 'jsonc');
  assert.match(jsonc.text, /^\/\/ note/, 'comments and layout stay');

  const broken = maskStructuredSecrets(`{ "env": { "A": "${OPAQUE_A}" `, { filePath: 'x.json' });
  assertNoOpaque(broken.text, 'unparseable json fails closed');

  const toml = maskStructuredSecrets(
    `[mcp_servers.a]\nenv = { A = "${OPAQUE_A}", R = "\${X}" }\nhttp_headers.X = "${OPAQUE_B}"\nargs = [\n  "keep",\n]\n` +
      `[mcp_servers.a.env]\nB = """\n${OPAQUE_C}\n"""\n[other]\nx = "keep"\n`,
    { filePath: 'config.toml' }
  );
  assertNoOpaque(toml.text, 'toml');
  assert.match(toml.text, /R = "\$\{X\}"/);
  assert.match(toml.text, /x = "keep"/);

  const yaml = maskStructuredSecrets(
    `servers:\n  - env:\n      A: ${OPAQUE_A}\n    headers: {X: "${OPAQUE_B}"}\n    name: keep\nenv:\n- B=${OPAQUE_C}\n- R=$X\nlast: keep\n`,
    { filePath: 'config.yaml' }
  );
  assertNoOpaque(yaml.text, 'yaml');
  assert.match(yaml.text, /name: keep/);
  assert.match(yaml.text, /R=\$X/);
  assert.match(yaml.text, /last: keep/);

  assert.equal(redactStructuredConfigText(`token: ${GH_TOKEN}\n`, { filePath: 'a.yaml' }).includes(GH_TOKEN), false);
});

test('#643 doctor fix previews share the structural masker', () => {
  const before = JSON.stringify({ env: { SITE: OPAQUE_A } }, null, 2);
  const after = JSON.stringify({ env: { SITE: OPAQUE_B }, extra: true }, null, 2);
  const preview = buildRedactedUnifiedDiff(before, after, { filePath: '/x/settings.json' });
  assertNoOpaque(JSON.stringify(preview), 'doctor preview');
});

test('#643 backup diff never shows opaque MCP keys in CLI, TUI or MCP output', async () => {
  const sb = createSandbox();
  try {
    const targets = writeMcpConfigs(sb, 'old');
    const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets });
    assert.equal(snap.ok, true, snap.error);
    writeMcpConfigs(sb, 'new');
    // Change the credential too, so the diff has a changed secret line on both sides.
    writeFile(targets[0], fs.readFileSync(targets[0], 'utf8').replace(OPAQUE_A, OPAQUE_C));

    const core = diffBackupSnapshot(snap.snapshot.id, null, sb.opts);
    assert.equal(core.ok, true);
    assert.equal(core.files.length, 3);
    const coreText = JSON.stringify(core);
    assertNoOpaque(coreText, 'core diff');
    assert.match(coreText, /old/);
    assert.match(coreText, /new/);

    // CLI (#645: diff exits 1 when files differ)
    const cli = runHm(['backup', 'diff', snap.snapshot.id, '--json'], sb);
    assert.equal(cli.status, 1, cli.stderr);
    assertNoOpaque(cli.stdout + cli.stderr, 'CLI diff');
    const human = runHm(['backup', 'diff', snap.snapshot.id], sb);
    assertNoOpaque(human.stdout + human.stderr, 'CLI human diff');

    // TUI: the Backup modal renders the async diff result.
    const tuiRes = await diffBackupSnapshotAsync(snap.snapshot.id, targets[0], sb.opts);
    const bm = createBackupModalState({ snapshots: [] });
    bm.view = 'diff';
    bm.diffTitle = '.claude.json';
    bm.diffLines = tuiRes.files[0].unifiedLines;
    const frame = stripAnsi(renderBackupModal(bm, 140, 40).lines.join('\n'));
    assert.match(frame, /"note": "new"/, 'the diff lines are rendered');
    assertNoOpaque(frame, 'TUI diff frame');
    assertNoOpaque(JSON.stringify(tuiRes), 'TUI diff result');

    // MCP hm_backup_diff
    const backup = {
      isValidSnapshotId: backupMod.isValidSnapshotId,
      getBackupStoreDir: () => backupMod.getBackupStoreDir(sb.opts),
      diffBackupSnapshotAsync: (id, t, o) => backupMod.diffBackupSnapshotAsync(id, t, { ...o, ...sb.opts }),
    };
    const modules = { backup, platform: { getConfigDir: () => sb.configDir, getLegacyConfigDir: () => path.join(sb.root, 'none') } };
    const handlers = createDefaultToolHandlers({
      loadModule: async (key) => modules[key],
      loadConfig: () => ({ customHarnesses: [] }),
      getCwd: () => REPO_ROOT,
    });
    const server = createMcpServer({ toolHandlers: handlers, homeDir: sb.homeDir });
    const mcp = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'hm_backup_diff', arguments: { id: snap.snapshot.id } },
    });
    assert.equal(mcp.result.isError, false, JSON.stringify(mcp.result));
    assert.equal(mcp.result.structuredContent.returnedFiles, 3);
    assertNoOpaque(JSON.stringify(mcp), 'MCP diff');
  } finally {
    sb.cleanup();
  }
});

test('#643 backup export --redact masks secrets and home paths; plain export warns and stays owner-only', (t) => {
  const sb = createSandbox();
  try {
    if (IS_WIN) sb.nodeArgs = isolateCoordProfile(t);
    const targets = writeMcpConfigs(sb, 'gen');
    const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets });
    assert.equal(snap.ok, true);

    const redDir = path.join(sb.root, 'share');
    const red = exportBackupSnapshot(snap.snapshot.id, redDir, { ...sb.opts, redact: true });
    assert.equal(red.ok, true, red.error);
    assert.equal(red.redacted, true);
    assert.equal(red.warning, undefined);
    assert.equal(red.exported.length, 3);
    for (const item of red.exported) {
      const body = fs.readFileSync(item.exportedPath, 'utf8');
      assertNoOpaque(body, `redacted ${path.basename(item.exportedPath)}`);
      if (item.exportedPath.endsWith('.json')) JSON.parse(body);
    }
    const manifestText = fs.readFileSync(red.manifestPath, 'utf8');
    assert.equal(manifestText.includes(sb.homeDir), false, 'redacted manifest names no home directory');
    assert.equal(JSON.parse(manifestText).export.redacted, true);

    const plainDir = path.join(sb.root, 'plain');
    const plain = exportBackupSnapshot(snap.snapshot.id, plainDir, sb.opts);
    assert.equal(plain.ok, true);
    assert.equal(plain.redacted, false);
    assert.match(plain.warning, /unredacted plaintext/);
    if (!IS_WIN) {
      for (const item of plain.exported) assert.equal(fs.statSync(item.exportedPath).mode & 0o077, 0, 'owner-only');
    }

    // CLI: the plaintext warning reaches stderr even with --json; --redact is rejected elsewhere.
    const cliPlain = runHm(['backup', 'export', snap.snapshot.id, path.join(sb.root, 'cli-plain'), '--json'], sb);
    assert.equal(cliPlain.status, 0, cliPlain.stderr || cliPlain.stdout);
    assert.match(cliPlain.stderr, /unredacted plaintext/);
    assert.equal(JSON.parse(cliPlain.stdout).redacted, false);
    const cliRed = runHm(['backup', 'export', snap.snapshot.id, path.join(sb.root, 'cli-red'), '--redact', '--json'], sb);
    assert.equal(cliRed.status, 0, cliRed.stderr || cliRed.stdout);
    assert.equal(JSON.parse(cliRed.stdout).redacted, true);
    assert.doesNotMatch(cliRed.stderr, /unredacted/);
    const misuse = runHm(['backup', 'list', '--redact'], sb);
    assert.equal(misuse.status, 2);
  } finally {
    sb.cleanup();
  }
});

test('#643 backup import ingests an export as a snapshot and refuses redacted, tampered or symlinked input', (t) => {
  const sb = createSandbox();
  try {
    if (IS_WIN) sb.nodeArgs = isolateCoordProfile(t);
    const targets = writeMcpConfigs(sb, 'orig');
    const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets });
    const plainDir = path.join(sb.root, 'plain');
    assert.equal(exportBackupSnapshot(snap.snapshot.id, plainDir, sb.opts).ok, true);

    const imp = importBackupSnapshot(plainDir, sb.opts);
    assert.equal(imp.ok, true, imp.error);
    assert.equal(imp.imported.length, 3);
    assert.equal(imp.importedFrom, snap.snapshot.id);
    const got = getBackupSnapshot(imp.snapshotId, sb.opts);
    assert.equal(got.ok, true);
    assert.equal(got.snapshot.trigger, 'manual');

    // The imported snapshot restores the original bytes.
    writeMcpConfigs(sb, 'changed');
    const restored = restoreBackupSnapshot(imp.snapshotId, sb.opts);
    assert.equal(restored.ok, true, restored.error);
    assert.match(fs.readFileSync(targets[0], 'utf8'), /"note": "orig"/);

    // Redacted export: refused.
    const redDir = path.join(sb.root, 'red');
    exportBackupSnapshot(snap.snapshot.id, redDir, { ...sb.opts, redact: true });
    const redImp = importBackupSnapshot(redDir, sb.opts);
    assert.equal(redImp.ok, false);
    assert.equal(redImp.code, 'EREDACTED');

    // Tampered file: refused, no snapshot added.
    const before = backupMod.listBackupSnapshots(sb.opts).snapshots.length;
    const tampered = path.join(sb.root, 'tampered');
    fs.cpSync(plainDir, tampered, { recursive: true });
    const manifest = JSON.parse(fs.readFileSync(path.join(tampered, 'manifest.json'), 'utf8'));
    const victim = path.join(tampered, manifest.export.files[0].relPath);
    fs.appendFileSync(victim, '\n');
    const tImp = importBackupSnapshot(tampered, sb.opts);
    assert.equal(tImp.ok, false);
    assert.equal(tImp.code, 'ECORRUPT');
    assert.equal(backupMod.listBackupSnapshots(sb.opts).snapshots.length, before);

    // A crafted entry outside the backup roots is skipped, never ingested.
    const crafted = path.join(sb.root, 'crafted');
    fs.cpSync(plainDir, crafted, { recursive: true });
    const cm = JSON.parse(fs.readFileSync(path.join(crafted, 'manifest.json'), 'utf8'));
    const outside = path.join(sb.root, 'outside', 'evil.json');
    cm.entries[0].path = outside;
    cm.export.files[0].path = outside;
    fs.writeFileSync(path.join(crafted, 'manifest.json'), JSON.stringify(cm));
    const cImp = importBackupSnapshot(crafted, sb.opts);
    assert.equal(cImp.ok, true, cImp.error);
    assert.equal(cImp.imported.length, 2);
    assert.ok(cImp.skipped.some((s) => s.path === outside));

    // Traversal in relPath: refused.
    manifest.export.files[0].relPath = '../outside/x.json';
    fs.writeFileSync(path.join(tampered, 'manifest.json'), JSON.stringify(manifest));
    assert.equal(importBackupSnapshot(tampered, sb.opts).code, 'EACCES');

    // CLI round trip.
    // Nothing importable: refused, no empty snapshot.
    const empty = path.join(sb.root, 'empty');
    fs.cpSync(crafted, empty, { recursive: true });
    const em = JSON.parse(fs.readFileSync(path.join(empty, 'manifest.json'), 'utf8'));
    em.entries.forEach((e, i) => {
      e.path = path.join(sb.root, 'outside', `e${i}.json`);
      em.export.files[i].path = e.path;
    });
    fs.writeFileSync(path.join(empty, 'manifest.json'), JSON.stringify(em));
    const countBefore = backupMod.listBackupSnapshots(sb.opts).snapshots.length;
    assert.equal(importBackupSnapshot(empty, sb.opts).code, 'ENOTHING');
    assert.equal(backupMod.listBackupSnapshots(sb.opts).snapshots.length, countBefore);

    const cli = runHm(['backup', 'import', plainDir, '--json'], sb);
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).imported.length, 3);
  } finally {
    sb.cleanup();
  }
});

test('#643 backup import refuses a symlinked exported file', POSIX_ONLY, () => {
  const sb = createSandbox();
  try {
    const targets = writeMcpConfigs(sb, 'orig');
    const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets });
    const dir = path.join(sb.root, 'plain');
    exportBackupSnapshot(snap.snapshot.id, dir, sb.opts);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const victim = path.join(dir, manifest.export.files[0].relPath);
    const copy = path.join(sb.root, 'elsewhere.json');
    fs.renameSync(victim, copy);
    fs.symlinkSync(copy, victim);
    const res = importBackupSnapshot(dir, sb.opts);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'EACCES');
  } finally {
    sb.cleanup();
  }
});

test('#643 dotfiles status flags secret content written through a link, and --fail-on-secrets exits 1', async () => {
  const sb = createSandbox();
  try {
    const src = writeFile(path.join(sb.sourceDir, '.claude', 'settings.json'), '{\n  "model": "opus"\n}\n');
    const link = linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: false });
    assert.equal(link.ok, true, `${link.error || ''}: ${JSON.stringify(link.errors || [])}`);
    // A harness writes a token through the linked path (or straight into the source copy).
    writeFile(src, JSON.stringify({ model: 'opus', env: { GITHUB_TOKEN: GH_TOKEN } }, null, 2) + '\n');

    {
      const status = await getDotfilesStatus({ ...sb.opts, sourceDir: sb.sourceDir });
      assert.equal(status.ok, true);
      assert.equal(status.summary.secretContent, 1);
      assert.deepEqual(status.secretContent.map((f) => f.relPath), ['.claude/settings.json']);
      const item = status.items.find((i) => i.repoKey === 'configs/claude/settings.json');
      assert.equal(item?.status, 'secret-content');
      assertNoOpaque(JSON.stringify(status), 'status payload');

      const cli = runHm(['dotfiles', 'status', '--source', sb.sourceDir, '--fail-on-secrets'], sb);
      assert.equal(cli.status, 1, cli.stdout + cli.stderr);
      assert.match(cli.stderr, /plaintext secrets/);
      assertNoOpaque(cli.stdout + cli.stderr, 'status CLI');
      const plain = runHm(['dotfiles', 'status', '--source', sb.sourceDir], sb);
      assert.equal(plain.status, 0);
    }
  } finally {
    sb.cleanup();
  }
});

test('#643 dotfiles link refuses to replace a live config whose secrets the redacted copy would drop', () => {
  const sb = createSandbox();
  try {
    writeFile(path.join(sb.sourceDir, '.claude', 'settings.json'), JSON.stringify({ env: { GITHUB_TOKEN: '[REDACTED]' } }, null, 2) + '\n');
    const live = writeFile(path.join(sb.homeDir, '.claude', 'settings.json'), JSON.stringify({ env: { GITHUB_TOKEN: GH_TOKEN } }, null, 2) + '\n');
    for (const dryRun of [true, false]) {
      const res = linkDotfiles(sb.sourceDir, { ...sb.opts, dryRun });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'ESECRETLOSS');
      assert.equal(res.errors[0].error, 'would-drop-live-secrets');
      assertNoOpaque(JSON.stringify(res), 'link result');
    }
    const entry = fs.readdirSync(path.dirname(live), { withFileTypes: true }).find((e) => e.name === 'settings.json');
    assert.equal(entry.isSymbolicLink(), false);
    assert.match(fs.readFileSync(live, 'utf8'), new RegExp(GH_TOKEN));

    // A live config without secrets links normally.
    writeFile(live, '{}\n');
    assert.equal(linkDotfiles(sb.sourceDir, sb.opts).ok, true);
  } finally {
    sb.cleanup();
  }
});

test('#643 dotfiles protect writes an idempotent .gitignore block and a pre-commit hook, never a foreign hook', () => {
  const sb = createSandbox();
  try {
    writeFile(path.join(sb.sourceDir, '.gitignore'), 'node_modules/\n');
    const dry = protectDotfilesSource(sb.sourceDir, { ...sb.opts, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.actions[0].action, 'update');
    assert.equal(fs.readFileSync(path.join(sb.sourceDir, '.gitignore'), 'utf8'), 'node_modules/\n');

    const first = protectDotfilesSource(sb.sourceDir, sb.opts);
    assert.equal(first.ok, true);
    const gi = fs.readFileSync(path.join(sb.sourceDir, '.gitignore'), 'utf8');
    assert.match(gi, /^node_modules\/\n\n# >>> hm dotfiles protect >>>/);
    assert.match(gi, /^\.env$/m);
    assert.match(gi, /^\*credentials\*$/m);
    const again = protectDotfilesSource(sb.sourceDir, sb.opts);
    assert.equal(again.actions[0].action, 'unchanged');
    assert.equal(fs.readFileSync(path.join(sb.sourceDir, '.gitignore'), 'utf8'), gi);

    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(sb.root, 'gitconfig-empty'), GIT_CONFIG_NOSYSTEM: '1' };
    writeFile(gitEnv.GIT_CONFIG_GLOBAL, '');
    const noGit = protectDotfilesSource(sb.sourceDir, { ...sb.opts, hook: true, gitEnv });
    assert.equal(noGit.code, 'ENOGIT');

    const init = spawnSync('git', ['init', '-q'], { cwd: sb.sourceDir, env: gitEnv, encoding: 'utf8', shell: false, windowsHide: true });
    if (init.status !== 0) return; // no git on this host: the hook cannot run anyway
    const hooked = protectDotfilesSource(sb.sourceDir, { ...sb.opts, hook: true, gitEnv });
    assert.equal(hooked.ok, true, hooked.error);
    const hookPath = path.join(sb.sourceDir, '.git', 'hooks', 'pre-commit');
    const hook = fs.readFileSync(hookPath, 'utf8');
    assert.match(hook, /hm dotfiles status --source "\$top" --fail-on-secrets/);
    if (!IS_WIN) assert.equal(fs.statSync(hookPath).mode & 0o777, 0o700);
    assert.equal(protectDotfilesSource(sb.sourceDir, { ...sb.opts, hook: true, gitEnv }).actions[1].action, 'unchanged');

    fs.writeFileSync(hookPath, '#!/bin/sh\necho mine\n');
    const foreign = protectDotfilesSource(sb.sourceDir, { ...sb.opts, hook: true, gitEnv });
    assert.equal(foreign.code, 'EEXIST');
    assert.equal(fs.readFileSync(hookPath, 'utf8'), '#!/bin/sh\necho mine\n');

    const cli = runHm(['dotfiles', 'protect', '--source', sb.sourceDir, '--dry-run', '--json'], sb);
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).actions[0].kind, 'gitignore');
    const misuse = runHm(['dotfiles', 'status', '--source', sb.sourceDir, '--hook'], sb);
    assert.equal(misuse.status, 2);
  } finally {
    sb.cleanup();
  }
});

test('#643 the installed pre-commit hook blocks a commit while the source holds secrets', POSIX_ONLY, () => {
  const git = spawnSync('git', ['--version'], { encoding: 'utf8', shell: false });
  if (git.status !== 0) return;
  const sb = createSandbox();
  try {
    const gitEnv = { ...sb.env, GIT_CONFIG_GLOBAL: path.join(sb.root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
    const runGit = (...args) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=.git/hooks', ...args], {
        cwd: sb.sourceDir,
        env: gitEnv,
        encoding: 'utf8',
        shell: false,
      });
    writeFile(gitEnv.GIT_CONFIG_GLOBAL, '');
    assert.equal(runGit('init', '-q').status, 0);
    // A core.hooksPath elsewhere means .git/hooks never runs: protect refuses instead of writing a dead hook.
    assert.equal(runGit('config', 'core.hooksPath', 'custom-hooks').status, 0);
    assert.equal(protectDotfilesSource(sb.sourceDir, { ...sb.opts, hook: true, gitEnv }).code, 'EHOOKSPATH');
    assert.equal(runGit('config', '--unset', 'core.hooksPath').status, 0);
    assert.equal(protectDotfilesSource(sb.sourceDir, { ...sb.opts, hook: true, gitEnv }).ok, true);
    // Put a stub `hm` first on PATH that runs this checkout's CLI.
    const binDir = path.join(sb.root, 'bin');
    writeFile(path.join(binDir, 'hm'), `#!/bin/sh\nexec "${process.execPath}" "${HM_BIN}" "$@"\n`);
    fs.chmodSync(path.join(binDir, 'hm'), 0o700);
    gitEnv.PATH = `${binDir}${path.delimiter}${process.env.PATH}`;

    writeFile(path.join(sb.sourceDir, '.claude', 'settings.json'), JSON.stringify({ env: { GITHUB_TOKEN: GH_TOKEN } }) + '\n');
    runGit('add', '-A');
    const blocked = runGit('commit', '-q', '-m', 'leak');
    assert.notEqual(blocked.status, 0, 'commit with a secret is blocked');
    assert.match(blocked.stderr, /plaintext secrets/);

    writeFile(path.join(sb.sourceDir, '.claude', 'settings.json'), '{"model":"opus"}\n');
    runGit('add', '-A');
    const ok = runGit('commit', '-q', '-m', 'clean');
    assert.equal(ok.status, 0, ok.stderr);
  } finally {
    sb.cleanup();
  }
});
});

describe('backup-guard-followups-544', () => {
// Follow-ups for the pre-mutation backup guards (Issue #544).


function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-544-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'cfg', 'harness-mgr');
  fs.mkdirSync(configDir, { recursive: true });
  const write = (rel, body) => {
    const p = path.join(homeDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
    return p;
  };
  write('.claude/settings.json', '{"a":1}\n');
  write('.codex/config.toml', 'x = 1\n');
  write('.gemini/settings.json', '{}\n');
  const store = path.join(configDir, 'backups');
  return { root, homeDir, configDir, store, write, opts: { homeDir, configDir } };
}

/** Points every location hm resolves at the sandbox, so nothing reaches the real home or store. */
function sandboxEnv(t, s, extra = {}) {
  const next = {
    HOME: s.homeDir,
    USERPROFILE: s.homeDir,
    HM_CONFIG_DIR: s.configDir,
    HM_BACKUP_DIR: s.store,
    CODEX_HOME: path.join(s.homeDir, '.codex'),
    APPDATA: path.join(s.homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(s.homeDir, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(s.homeDir, '.config'),
    XDG_CACHE_HOME: path.join(s.homeDir, '.cache'),
    ...extra,
  };
  const prev = Object.fromEntries(Object.keys(next).map((k) => [k, process.env[k]]));
  Object.assign(process.env, next);
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  return os.homedir() === s.homeDir;
}

const count = (s) => listBackupSnapshots(s.opts).snapshots?.length ?? 0;

/** Silences console output of a CLI command and restores the exit code. */
async function quietly(fn) {
  const { log, error } = console;
  const write = process.stderr.write;
  const savedExit = process.exitCode;
  const out = [];
  console.log = (line = '') => out.push(String(line));
  console.error = (line = '') => out.push(String(line));
  process.stderr.write = (chunk) => (out.push(String(chunk)), true);
  let exitCode;
  try {
    await fn();
  } finally {
    exitCode = process.exitCode;
    console.log = log;
    console.error = error;
    process.stderr.write = write;
    process.exitCode = savedExit;
  }
  return { out: out.join('\n'), exitCode };
}

// ── 1. Doctor leftover-artifact fix keeps the backup warning ──────────────────────────────────

test('Doctor artifact fix reports the backup warning even when files were removed', async () => {
  const plan = { kind: 'artifact', status: 'planned', ok: true, artifacts: [{ path: '/a.old' }], includeDirs: false };
  const clean = async () => ({ removedCount: 2, freedBytes: 2048, errors: [], keptCount: 0, backupWarning: 'Pre-clean backup failed: disk full' });
  const res = await applyDoctorFix(plan, { cleanLeftoverArtifacts: clean });
  assert.equal(res.status, 'applied');
  assert.match(res.message, /Removed 2 leftover artifact/);
  assert.deepEqual(res.warnings, ['Pre-clean backup failed: disk full']);

  const failing = async () => ({
    removedCount: 1,
    freedBytes: 4,
    errors: [{ path: '/b.old', error: 'EACCES' }],
    backupWarning: 'Pre-clean backup failed: disk full',
  });
  const failed = await applyDoctorFix(plan, { cleanLeftoverArtifacts: failing });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.removedCount, 1);
  assert.deepEqual(failed.warnings, ['Pre-clean backup failed: disk full']);

  // Nothing removed and only a warning: still a failure that names the warning.
  const none = await applyDoctorFix(plan, {
    cleanLeftoverArtifacts: async () => ({ removedCount: 0, freedBytes: 0, errors: [], backupWarning: 'Kept 1 item(s)' }),
  });
  assert.equal(none.status, 'failed');
  assert.equal(none.error, 'Kept 1 item(s)');

  // No warning: no warnings to show.
  const clear = await applyDoctorFix(plan, { cleanLeftoverArtifacts: async () => ({ removedCount: 1, freedBytes: 1, errors: [] }) });
  assert.deepEqual(clear.warnings, []);
});

test('Doctor artifact fix through the real guarded cleanup: a failed backup keeps the file unless forced (#644)', async (t) => {
  const s = sandbox(t);
  const ok = sandboxEnv(t, s);
  if (!ok) return t.skip('os.homedir() ignores HOME on this platform');
  fs.writeFileSync(s.store, 'not a directory'); // the backup store cannot be created
  const artifact = path.join(s.homeDir, 'bin', 'tool.old');
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  fs.writeFileSync(artifact, 'old');
  const plan = {
    kind: 'artifact',
    status: 'planned',
    ok: true,
    includeDirs: false,
    artifacts: [{ path: artifact, name: 'tool.old', type: 'old-binary', isDirectory: false, sizeBytes: 3 }],
  };
  const blocked = await applyDoctorFix(plan, {});
  assert.equal(blocked.status, 'failed');
  assert.match(blocked.error, /Pre-clean backup failed.*--force/);
  assert.equal(fs.existsSync(artifact), true);
  const res = await applyDoctorFix(plan, { force: true });
  assert.equal(fs.existsSync(artifact), false);
  assert.equal(res.status, 'applied', res.error);
  assert.equal(res.warnings.length, 1);
  assert.match(res.warnings[0], /Pre-clean backup failed/);
});

// ── 2. One snapshot per batch ─────────────────────────────────────────────────────────────────

test('a batch of guarded updates and repairs takes one snapshot that covers every harness', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const calls = [];
  const guarded = createGuardedMutators(
    {
      updateHostHarness: async (h) => (calls.push(`update:${h.id}`), { ok: true }),
      repairHostHarness: async (h) => (calls.push(`repair:${h.id}`), { ok: true }),
    },
    null
  );
  const mutationBatch = createMutationBatch(['claude', 'codex', 'gemini']);
  const warn = [];
  const onLine = (line, isErr) => isErr && warn.push(line);
  await guarded.updateHostHarness({ id: 'claude', updateAction: { cmd: 'npm' } }, onLine, { mutationBatch });
  await guarded.updateHostHarness({ id: 'codex', updateAction: { cmd: 'npm' } }, onLine, { mutationBatch });
  await guarded.repairHostHarness({ id: 'gemini', repairAction: { cmd: 'npm' } }, onLine, { mutationBatch });
  assert.deepEqual(calls, ['update:claude', 'update:codex', 'repair:gemini']);
  assert.deepEqual(warn, []);
  const { snapshots } = listBackupSnapshots(s.opts);
  assert.equal(snapshots.length, 1);
  const files = getBackupSnapshot(snapshots[0].id, s.opts).snapshot.entries.map((e) => e.path);
  for (const dir of ['.claude', '.codex', '.gemini']) {
    assert.ok(files.some((f) => f.includes(`${path.sep}${dir}${path.sep}`)), `${dir} is in the batch snapshot`);
  }
  // Without a batch, each call takes its own snapshot (the old behaviour).
  await guarded.updateHostHarness({ id: 'claude', updateAction: { cmd: 'npm' } }, onLine, {});
  assert.equal(count(s), 2);
});

test('a failed batch snapshot warns once, and every mutation still runs', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  fs.writeFileSync(s.store, 'x');
  const ran = [];
  const warned = [];
  const update = withPreMutationSnapshot('update', () => [], async (h) => ran.push(h.id), {
    onWarn: (message) => warned.push(message),
  });
  const mutationBatch = createMutationBatch(['claude', 'codex']);
  await update({ id: 'claude' }, () => {}, { mutationBatch });
  await update({ id: 'codex' }, () => {}, { mutationBatch });
  assert.deepEqual(ran, ['claude', 'codex']);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /^Pre-update backup failed/);
});

test('an update with no command to run takes no snapshot', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const guarded = createGuardedMutators({ updateHostHarness: async () => ({ ok: false, skipped: true }) }, null);
  await guarded.updateHostHarness({ id: 'claude', updateAction: { cmd: null } }, () => {});
  assert.equal(count(s), 0);
});

test('TUI app, LSP and utility updates skip harness snapshots and respect cancellation', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const ran = [];
  const guarded = createGuardedMutators({
    updateHostHarness: async (target, _onLine, opts) => {
      ran.push([target.id, opts]);
      return { ok: true };
    },
  }, null);
  const opts = { signal: new AbortController().signal };
  const targets = [
    { kind: 'lsp', id: 'lsp-pyright' },
    { kind: 'app', id: 'desktop-editor' },
    { itemKind: 'utility', id: 'utility-tool' },
  ].map((target) => ({ ...target, updateAction: { cmd: 'npm' } }));
  for (const target of targets) {
    await guarded.updateHostHarness(target, () => {}, opts);
  }
  assert.equal(count(s), 0);
  const cancelled = await guarded.updateHostHarness(targets[0], () => {}, { signal: AbortSignal.abort() });
  assert.equal(cancelled.cancelled, true);
  assert.deepEqual(ran, targets.map((target) => [target.id, opts]));

  for (const itemKind of ['cli', 'tui']) {
    await guarded.updateHostHarness({ id: 'claude', itemKind, updateAction: { cmd: 'npm' } }, () => {}, opts);
  }
  assert.equal(count(s), 2);
});

test('a bulk TUI dedupe shares one snapshot across its removals', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const { runDedupeRemovalPlan } = await import('../../src/updater.js');
  const removed = [];
  const guarded = createGuardedMutators({ removeInstallAction: async (a) => (removed.push(a.filePath), { ok: true }) }, null);
  const items = ['one', 'two', 'three'].map((n) => ({ source: n, removeAction: { type: 'file', filePath: path.join(s.root, n) } }));
  const res = await runDedupeRemovalPlan(items, {
    showHeaders: false,
    mutationBatch: createMutationBatch(['claude']),
    removeAction: (a, log, o) => guarded.removeInstallAction(a, log, { ...o, harnessId: 'claude' }),
    env: {},
  });
  assert.equal(res.ok, true);
  assert.equal(removed.length, 3);
  assert.equal(count(s), 1);
});

test('hm update --all and hm repair --all take one snapshot for the whole batch', async () => {
  const { cmdUpdate } = await import('../../src/cli/packages.js');
  const { cmdRepair } = await import('../../src/cli/doctor.js');
  const { parseCliArgs, createCliContext } = await import('../../src/cli/shared.js');
  const outdated = (id) => ({
    id,
    name: id,
    installed: true,
    commands: [id],
    updateStatus: 'outdated',
    installedVersion: '1.0.0',
    latestVersion: '2.0.0',
    updateAction: { cmd: 'npm', args: ['i'], label: 'npm i' },
  });
  const guards = [];
  const preMutation = async (_ctx, action, ids) => guards.push([action, ids]);
  const updated = [];
  await quietly(() =>
    cmdUpdate(createCliContext(parseCliArgs(['update', '--all', '--json'])), {
      scanner: { scanHostHarnesses: async () => ({ harnesses: [outdated('alpha'), outdated('beta')] }) },
      versions: { checkLatestVersions: async () => {} },
      updater: { updateHostHarness: async (h) => (updated.push(h.id), { ok: true, code: 0 }) },
      preMutation,
    })
  );
  assert.deepEqual(updated, ['alpha', 'beta']);
  assert.deepEqual(guards, [['update', ['alpha', 'beta']]]);

  guards.length = 0;
  const broken = (id) => ({ id, name: id, installed: true, commands: [id], health: 'needs-repair', repairAction: { cmd: 'npm', label: 'fix' } });
  const repaired = [];
  await quietly(() =>
    cmdRepair(createCliContext(parseCliArgs(['repair', '--all', '-y'])), [broken('alpha'), broken('beta')], false, {
      repairHostHarness: async (h) => (repaired.push(h.id), { ok: true, code: 0 }),
      preMutation,
    })
  );
  assert.deepEqual(repaired, ['alpha', 'beta']);
  assert.deepEqual(guards, [['repair', ['alpha', 'beta']]]);
});

test('Doctor fix-all batches group repairs and duplicates by kind', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const plan = (kind, id) => ({ kind, item: { harness: { id } } });
  const batches = createDoctorFixBatches([plan('repair', 'claude'), plan('repair', 'codex'), plan('duplicate', 'gemini'), plan('path', 'x')]);
  assert.deepEqual(batches.repair.harnessIds, ['claude', 'codex']);
  assert.deepEqual(batches.duplicate.harnessIds, ['gemini']);
  const first = await snapshotForBatch(batches.repair, 'repair', s.opts);
  const again = await snapshotForBatch(batches.repair, 'repair', s.opts);
  assert.equal(first.ok, true, first.error);
  assert.equal(again.backupId, first.backupId);
  assert.equal(count(s), 1);
});

// ── 3. Remaining mutators ─────────────────────────────────────────────────────────────────────

test('architecture fix, reinstall, PATH edit and script approval snapshot first; no-op calls do not', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s, { SHELL: '/bin/zsh' })) return t.skip('os.homedir() ignores HOME on this platform');
  const updater = await import('../../src/updater.js');
  const zshrc = s.write('.zshrc', 'export A=1\n');
  const prefix = path.join(s.homeDir, 'tools');
  s.write('tools/package.json', '{"allowScripts":{}}\n');
  const order = [];
  const step = (name) => async () => (order.push(`${name}:${count(s)}`), { ok: true });
  const guarded = createGuardedMutators(
    {
      ...updater,
      fixHarnessArch: step('arch'),
      installDiscoverHarness: step('install'),
      addDirToUserPath: step('path'),
      approveAndRebuildNpmScripts: step('approve'),
    },
    null
  );
  await guarded.fixHarnessArch({ id: 'claude', fixArchAction: { cmd: 'npm', isCheckOnly: true } }, () => {});
  await guarded.fixHarnessArch({ id: 'claude', fixArchAction: { cmd: 'npm' } }, () => {});
  // A fresh install, or something that is not a harness, writes nothing worth a snapshot.
  await guarded.installDiscoverHarness({ id: 'claude', defaultInstall: { cmd: 'npm' } }, () => {});
  await guarded.installDiscoverHarness({ id: 'mcp-context7', alreadyInstalled: true, defaultInstall: { cmd: 'npm' } }, () => {});
  await guarded.installDiscoverHarness({ id: 'claude', alreadyInstalled: true, defaultInstall: { cmd: 'npm' } }, () => {});
  await guarded.addDirToUserPath(path.join(s.homeDir, 'bin'), () => {});
  await guarded.approveAndRebuildNpmScripts({ prefixDir: prefix, pkgNames: ['x'], onLine: () => {} });
  if (process.platform === 'win32') return; // the Windows user PATH lives in the registry
  assert.deepEqual(order, ['arch:0', 'arch:1', 'install:1', 'install:1', 'install:2', 'path:3', 'approve:4']);
  const { snapshots } = listBackupSnapshots(s.opts);
  const byTrigger = new Map(snapshots.map((x) => [x.trigger, x.id]));
  const files = (trigger) => getBackupSnapshot(byTrigger.get(trigger), s.opts).snapshot.entries.map((e) => e.path);
  assert.ok(files('auto:path').includes(zshrc));
  assert.ok(files('auto:allow-scripts').includes(path.join(prefix, 'package.json')));
  assert.ok(byTrigger.has('auto:arch-fix') && byTrigger.has('auto:install'));
});

test('resolveUserPathProfile names the file addDirToUserPath appends to', async () => {
  const { resolveUserPathProfile } = await import('../../src/updater.js');
  const home = path.join(os.tmpdir(), 'hm-544-home');
  assert.equal(resolveUserPathProfile({ isWin: true }), null);
  assert.equal(resolveUserPathProfile({ isWin: false, homeDir: home, env: { SHELL: '/bin/zsh' } }).profilePath, path.join(home, '.zshrc'));
  assert.equal(resolveUserPathProfile({ isWin: false, homeDir: home, env: {} }).profilePath, path.join(home, '.bashrc'));
  const fish = resolveUserPathProfile({ isWin: false, homeDir: home, env: { SHELL: '/usr/bin/fish' } });
  assert.match(fish.profilePath, /harness-mgr\.fish$/);
  assert.match(fish.legacyFishPath, /harness-manager\.fish$/);
});

// ── 4. Discovery yields to the event loop ─────────────────────────────────────────────────────

test('pre-mutation discovery and checks yield to the event loop', async (t) => {
  const s = sandbox(t);
  for (let i = 0; i < 400; i++) s.write(`.claude/hooks/h${i}.sh`, `echo ${i}\n`);
  let ticks = 0;
  let running = true;
  const spin = () => {
    if (!running) return;
    ticks++;
    setImmediate(spin);
  };
  setImmediate(spin);
  const targets = await harnessBackupTargetsAsync(['claude'], s.opts);
  const afterDiscovery = ticks;
  const res = await snapshotBeforeMutation('update', targets, s.opts);
  running = false;
  assert.equal(res.ok, true, res.error);
  assert.ok(afterDiscovery > 0, 'the event loop ran during discovery');
  assert.ok(ticks > afterDiscovery, 'the event loop ran during the snapshot checks');
  // Same selection as the synchronous variant, failures included.
  const sync = harnessBackupTargets(['claude'], s.opts);
  assert.deepEqual([...targets].sort(), [...sync].sort());
  assert.deepEqual(targets.missed, sync.missed);
  assert.ok(!targets.some((p) => p.includes(`${path.sep}skills${path.sep}`)), 'skills are not walked');
});

// ── 6. Cancelled clean and Doctor fix keep their partial report ───────────────────────────────

test('a cancelled Doctor artifact fix reports its partial counts and failures', async () => {
  const plan = { kind: 'artifact', status: 'planned', ok: true, artifacts: [{ path: '/a.old' }], includeDirs: false };
  const res = await applyDoctorFix(plan, {
    cleanLeftoverArtifacts: async () => ({
      removedCount: 1,
      freedBytes: 4,
      errors: [{ path: '/b.old', error: 'EBUSY: busy' }],
      cancelled: true,
      backupWarning: 'Pre-clean backup failed: x',
    }),
  });
  assert.equal(res.status, 'cancelled');
  assert.equal(res.ok, false);
  assert.equal(res.removedCount, 1);
  assert.equal(res.freedBytes, 4);
  assert.match(res.error, /Cancelled after it removed 1 leftover artifact\(s\)/);
  assert.match(res.error, /EBUSY: busy/);
  assert.deepEqual(res.warnings, ['Pre-clean backup failed: x']);
});

test('a cancelled hm clean reports partial counts and failures, then exits 130', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const { cmdClean } = await import('../../src/cli/doctor.js');
  const updater = await import('../../src/updater.js');
  const files = ['a.old', 'b.old', 'c.old'].map((n) => s.write(`bin/${n}`, 'old'));
  const controller = new AbortController();
  let calls = 0;
  const fakeUpdater = {
    ...updater,
    cleanLeftoverArtifacts: (list) => {
      calls++;
      if (calls === 1) {
        fs.rmSync(list[0].path);
        return { removedCount: 1, freedBytes: 3, errors: [] };
      }
      controller.abort(); // Ctrl+C while the second item fails
      return { removedCount: 0, freedBytes: 0, errors: [{ path: list[0].path, error: 'EPERM: locked' }] };
    },
  };
  const artifacts = files.map((p) => ({ path: p, name: path.basename(p), type: 'old-binary', isDirectory: false, sizeBytes: 3 }));
  const { out, exitCode } = await quietly(() =>
    cmdClean(
      { flags: new Set(['--all', '--yes', '--json']), positional: [], signal: controller.signal },
      { scanner: { scanLeftoverArtifacts: () => artifacts }, updater: fakeUpdater, preMutation: async () => {} }
    )
  );
  assert.equal(exitCode, 130);
  const json = JSON.parse(out.slice(out.indexOf('{')));
  assert.equal(json.cancelled, true);
  assert.equal(json.ok, false);
  assert.equal(json.removedCount, 1);
  assert.equal(json.freedBytes, 3);
  assert.equal(json.errors.length, 1);
  assert.match(json.errors[0].error, /EPERM/);
  assert.equal(fs.existsSync(files[2]), true, 'nothing runs after the cancel');

  // Text mode says the same.
  const again = ['d.old', 'e.old', 'f.old'].map((n) => s.write(`bin/${n}`, 'old'));
  const c2 = new AbortController();
  calls = 0;
  controller.abort = () => c2.abort();
  const text = await quietly(() =>
    cmdClean(
      { flags: new Set(['--all', '--yes']), positional: [], signal: c2.signal },
      {
        scanner: { scanLeftoverArtifacts: () => again.map((p) => ({ path: p, name: path.basename(p), type: 'old-binary', isDirectory: false, sizeBytes: 3 })) },
        updater: fakeUpdater,
        preMutation: async () => {},
      }
    )
  );
  assert.equal(text.exitCode, 130);
  assert.match(text.out, /Cancelled after removing 1 artifact\(s\), freed 3 B/);
  assert.match(text.out, /Failed to remove .*EPERM/);
});

test('Ctrl+C during the hm clean backup reports that nothing was removed', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const { cmdClean } = await import('../../src/cli/doctor.js');
  const updater = await import('../../src/updater.js');
  const file = s.write('bin/x.old', 'old');
  const controller = new AbortController();
  const preMutation = async () => {
    controller.abort();
    controller.signal.throwIfAborted();
  };
  const { out, exitCode } = await quietly(() =>
    cmdClean(
      { flags: new Set(['--all', '--yes']), positional: [], signal: controller.signal },
      {
        scanner: { scanLeftoverArtifacts: () => [{ path: file, name: 'x.old', type: 'old-binary', isDirectory: false, sizeBytes: 3 }] },
        updater,
        preMutation,
      }
    )
  );
  assert.equal(exitCode, 130);
  assert.equal(fs.existsSync(file), true);
  assert.match(out, /Cancelled after removing 0 artifact\(s\)/);
});

// ── 7. self-update takes no snapshot when there is nothing to update ──────────────────────────

function gitCheckout(t, version = '2.6.0') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-544-git-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version }));
  return dir;
}

function gitExec(dir, behind) {
  return async (_cmd, args) => {
    if (args.includes('--show-toplevel')) return { code: 0, stdout: `${dir}\n`, stderr: '' };
    if (args.includes('--abbrev-ref')) return { code: 0, stdout: 'main\n', stderr: '' };
    if (args[0] === 'rev-list') return { code: 0, stdout: `${behind}\n`, stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
}

test('git self-update calls beforeChange only when there is something to pull', async (t) => {
  for (const [behind, expected] of [['0', 0], ['3', 1], ['not-a-number', 1]]) {
    const dir = gitCheckout(t);
    let hooks = 0;
    const pulled = [];
    const res = await runSelfUpdate(() => {}, {
      installDir: dir,
      execCapture: gitExec(dir, behind),
      runCommand: async (_cmd, args) => (pulled.push(args[0]), { ok: true, code: 0 }),
      beforeChange: async () => (hooks++, true),
    });
    assert.equal(hooks, expected, `behind=${behind}`);
    assert.ok(pulled.includes('pull'));
    assert.equal(res.mode, 'git');
  }
});

test('a beforeChange that returns false cancels self-update before anything changes', async (t) => {
  const dir = gitCheckout(t);
  const ran = [];
  const res = await runSelfUpdate(() => {}, {
    installDir: dir,
    execCapture: gitExec(dir, '2'),
    runCommand: async (_cmd, args) => (ran.push(args[0]), { ok: true, code: 0 }),
    beforeChange: async () => false,
  });
  assert.equal(res.cancelled, true);
  assert.deepEqual(ran, ['fetch']);
});

test('release self-update at the latest version never calls beforeChange', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-544-rel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.6.0' }));
  fs.writeFileSync(
    path.join(dir, '.hm-installer-release.json'),
    JSON.stringify({ managedBy: 'harness-manager-installer', mode: 'release', version: 'v2.6.0' })
  );
  let hooks = 0;
  const same = await runSelfUpdate(() => {}, { installDir: dir, expectedVersion: '2.6.0', beforeChange: async () => (hooks++, true) });
  assert.equal(same.ok, true);
  assert.equal(same.updated, false);
  assert.equal(hooks, 0);
  const newer = await runSelfUpdate(() => {}, { installDir: dir, expectedVersion: '2.7.0', beforeChange: async () => (hooks++, false) });
  assert.equal(hooks, 1);
  assert.equal(newer.cancelled, true);
});

test('the guarded TUI self-update snapshots hm config only when the update will change something', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  fs.writeFileSync(path.join(s.configDir, 'config.json'), '{}\n');
  const guarded = createGuardedMutators({}, {
    runSelfUpdate: async (_onLine, opts) => {
      if (opts.upToDate) return { ok: true, updated: false };
      const go = await opts.beforeChange();
      return { ok: go, updated: go };
    },
  });
  await guarded.runSelfUpdate(() => {}, { upToDate: true });
  assert.equal(count(s), 0);
  await guarded.runSelfUpdate(() => {}, {});
  assert.equal(count(s), 1);
  assert.equal(listBackupSnapshots(s.opts).snapshots[0].trigger, 'auto:self-update');
});

// ── 8. Windows custom global npm prefix ───────────────────────────────────────────────────────

test('the kept-install check finds a prefixless global uninstall under a custom Windows prefix', async (t) => {
  const s = sandbox(t);
  // Windows layout: <prefix>\node_modules\<pkg> with <prefix>\<name>.cmd shims, no lib\ or bin\.
  const prefix = path.join(s.homeDir, 'tools', 'node-global');
  s.write('tools/node-global/node_modules/@acme/tool/package.json', '{"bin":{"tool":"cli.js"}}');
  s.write('tools/node-global/node_modules/@acme/tool/cli.js', 'x');
  const shim = s.write('tools/node-global/tool.cmd', '@echo off');
  const other = path.join(s.homeDir, 'AppData', 'Roaming', 'npm');
  const action = { type: 'npm-global', pkg: '@acme/tool' };

  const asked = [];
  const check = (resolved) =>
    watchKeptInstall(shim, { platform: 'win32', resolveNpmPrefix: async () => (asked.push(1), resolved) })([action]);
  assert.match(await check(prefix), /chosen to keep/);
  assert.equal(await check(other), null, 'npm uninstalls from another prefix: the kept shim survives');
  assert.match(await check(null), /could not resolve the global npm prefix/);
  // The prefix is resolved once per check, not once per action.
  asked.length = 0;
  const once = watchKeptInstall(shim, { platform: 'win32', resolveNpmPrefix: async () => (asked.push(1), prefix) });
  await once([action, { ...action, pkg: '@acme/other' }]);
  await once([action]);
  assert.equal(asked.length, 1);
  // An explicit prefix needs no lookup.
  const never = watchKeptInstall(shim, { platform: 'win32', resolveNpmPrefix: async () => assert.fail('not asked') });
  assert.match(await never([{ ...action, prefix }]), /chosen to keep/);
});

// ── 9. Skill-removal notice names the skip that caused the block ──────────────────────────────

test('skillCaptureProblem names the skip that blocks, not the first one listed', () => {
  const skill = path.resolve('/x/skill/SKILL.md');
  const entries = [{ path: skill }];
  const skip = (p, reason) => ({ path: path.resolve(p), reason });
  assert.equal(skillCaptureProblem({ entries, skipped: [skip('/x/skill/a.png', 'binary')] }, skill), null);
  assert.deepEqual(
    skillCaptureProblem({ entries, skipped: [skip('/x/skill/a.png', 'binary'), skip('/x/skill/b.md', 'read-error')] }, skill),
    { path: path.resolve('/x/skill/b.md'), reason: 'read-error' }
  );
  // The skill file is missing: the skip of its directory is the cause, not an unrelated binary.
  assert.deepEqual(
    skillCaptureProblem({ entries: [], skipped: [skip('/x/skill/logo.png', 'binary'), skip('/x/skill', 'excluded-dir')] }, skill),
    { path: path.resolve('/x/skill'), reason: 'excluded-dir' }
  );
  assert.deepEqual(skillCaptureProblem({ entries: [], skipped: [skip('/x/skill/logo.png', 'binary')] }, skill), {
    path: skill,
    reason: 'not-captured',
  });
});

test('the blocked skill-removal notice names the skip that caused the block', async (t) => {
  const s = sandbox(t);
  sandboxEnv(t, s);
  const skill = s.write('.claude/skills/demo/SKILL.md', '# demo\n');
  const dir = path.dirname(skill);
  const notices = [];
  const state = {};
  const { confirmRemoveSkillCopy } = createCleanupActions({
    state,
    runtime: { exited: false },
    services: {
      createPreMutationBackupAsync: async () => ({
        ok: true,
        snapshot: {
          id: 'snap-1',
          entries: [{ path: skill }],
          skipped: [
            { path: path.join(dir, 'logo.png'), reason: 'binary' },
            { path: path.join(dir, 'notes.md'), reason: 'read-error' },
          ],
        },
      }),
    },
    core: { setNotice: (level, text) => notices.push(text), render: () => {}, refreshAll: async () => {} },
    actions: { showErrorDetails: () => {} },
  });
  confirmRemoveSkillCopy(skill, { name: 'demo' });
  assert.ok(state.confirm, notices.at(-1));
  await state.confirm.onConfirm();
  assert.equal(fs.existsSync(skill), true);
  assert.match(notices.at(-1), /read-error: notes\.md/);
  assert.doesNotMatch(notices.at(-1), /logo\.png/);
});

test('a cancelled hm doctor --fix still reports the cancelled fix and its counts, and exits 130', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const { runDoctorFixCli } = await import('../../src/cli/doctor.js');
  // Three rollback copies of one binary: the newest is kept, the two older ones are planned.
  const [first, second, newest] = ['tool.1.old', 'tool.2.old', 'tool.3.old'].map((n, i) => {
    const p = s.write(`bin/${n}`, 'old');
    fs.utimesSync(p, 1_000_000 + i * 1000, 1_000_000 + i * 1000);
    return p;
  });
  const item = (p) => ({ kind: 'artifact', key: `art:${p}`, title: path.basename(p), artifact: { path: p, name: path.basename(p), type: 'old-binary', isDirectory: false, sizeBytes: 3 } });
  const controller = new AbortController();
  // Ctrl+C while the artifact fix takes its pre-change backup (the store appears then).
  let finished = false;
  const poll = () => {
    if (finished) return;
    if (fs.existsSync(s.store)) controller.abort();
    else setImmediate(poll);
  };
  setImmediate(poll);
  t.after(() => (finished = true));
  const { out, exitCode } = await quietly(() =>
    runDoctorFixCli(
      { flags: new Set(['--fix', '--yes', '--json']), noInput: true, isInteractive: () => false },
      {
        diagnostics: { items: [item(first), item(second), item(newest)] },
        effectiveFormat: 'json',
        targetCwd: s.root,
        kindFilter: 'artifact',
        safeOnly: false,
        dryRun: false,
        assumeYes: true,
        signal: controller.signal,
        formatBytes: (b) => `${b} B`,
      }
    )
  );
  assert.equal(exitCode, 130, out);
  const json = JSON.parse(out.slice(out.indexOf('{')));
  assert.equal(json.cancelled, true);
  assert.equal(json.ok, false);
  assert.equal(json.failed.length, 1);
  assert.equal(json.failed[0].status, 'cancelled');
  assert.equal(json.failed[0].removedCount, 0);
  assert.match(json.failed[0].error, /Cancelled after it removed 0 leftover artifact/);
  assert.equal(fs.existsSync(first) && fs.existsSync(second) && fs.existsSync(newest), true, 'nothing is removed after the cancel');
});

test('PATH edits in one batch share one profile snapshot; a directory already named takes none', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s, { SHELL: '/bin/zsh' })) return t.skip('os.homedir() ignores HOME on this platform');
  if (process.platform === 'win32') return t.skip('the Windows user PATH lives in the registry');
  const updater = await import('../../src/updater.js');
  s.write('.zshrc', `export PATH='${path.join(s.homeDir, 'known')}':"$PATH"\n`);
  const appended = [];
  const guarded = createGuardedMutators({ ...updater, addDirToUserPath: async (dir) => (appended.push(dir), { ok: true }) }, null);
  await guarded.addDirToUserPath(path.join(s.homeDir, 'known'), () => {});
  assert.equal(count(s), 0, 'already in the profile: nothing to back up');
  const { path: mutationBatch } = createDoctorFixBatches([]);
  await guarded.addDirToUserPath(path.join(s.homeDir, 'a'), () => {}, { mutationBatch });
  await guarded.addDirToUserPath(path.join(s.homeDir, 'b'), () => {}, { mutationBatch });
  assert.equal(appended.length, 3);
  assert.equal(count(s), 1);
});

test('#1241 Doctor PATH snapshots and checks the profile in the selected store', async (t) => {
  if (process.platform === 'win32') return t.skip('the Windows user PATH lives in the registry');
  const s = sandbox(t);
  if (!sandboxEnv(t, s, { SHELL: '/bin/zsh', PATH: process.env.PATH || '' })) return t.skip('os.homedir() ignores HOME on this platform');
  const profile = s.write('.zshrc', '# original\n');
  const backupDir = path.join(s.root, 'selected');
  const res = await applyDoctorFix(
    { kind: 'path', status: 'planned', ok: true, addPathDir: '/usr/bin', item: { kind: 'path' } },
    { ...s.opts, backupDir, skipPostVerify: true, skipActivityLog: true, requireBackup: true }
  );
  assert.equal(res.ok, true, res.error);
  assert.equal(getBackupSnapshot(res.backupId, { backupDir }).ok, true);
  assert.match(res.afterSha256ByPath?.[profile] || '', /^[0-9a-f]{64}$/);
  assert.equal(count(s), 0);
});

test('Doctor repair and PATH fixes hand their fix-all batch to the mutator', async (t) => {
  const s = sandbox(t);
  sandboxEnv(t, s);
  const batches = createDoctorFixBatches([{ kind: 'repair', item: { harness: { id: 'claude' } } }]);
  const seen = [];
  const repair = await applyDoctorFix(
    { kind: 'repair', status: 'planned', ok: true, item: { harness: { id: 'claude', name: 'Claude Code', repairAction: { cmd: 'npm' } } } },
    { batches, repairHostHarness: async (_h, _onLine, o) => (seen.push(o.mutationBatch), { ok: true }) }
  );
  assert.equal(repair.status, 'applied', repair.error);
  // The PATH validator refuses shared temp roots such as /tmp (the sandbox on Linux), so it sees an
  // injected POSIX tree instead, as in the v2.9.1 PATH-fix tests. The batch hand-off is what is tested.
  const dirStat = { isSymbolicLink: () => false, isDirectory: () => true, uid: 501, mode: 0o755 };
  const fsOps = { lstatSync: () => dirStat, realpathSync: (p) => p };
  const pathFix = await applyDoctorFix(
    { kind: 'path', status: 'planned', ok: true, addPathDir: '/opt/hm-544/bin', item: { kind: 'path' } },
    {
      batches,
      platform: 'darwin',
      fsOps,
      currentUid: 501,
      addDirToUserPath: async (_d, _onLine, o) => (seen.push(o.mutationBatch), { ok: true }),
    }
  );
  assert.equal(pathFix.status, 'applied', pathFix.error);
  assert.deepEqual(seen, [batches.repair, batches.path]);
});

test('the cleanup modal repeats the [C] hint when only the rollback copy was kept', async () => {
  const { runArtifactCleanupModal } = await import('../../src/tui/artifact-cleanup-modal.js');
  const lines = [];
  await runArtifactCleanupModal(
    async (_title, fn) => fn((line) => lines.push(line), new AbortController().signal),
    async () => ({ removedCount: 0, freedBytes: 0, errors: [], keptCount: 1 }),
    'Cleaning .old backups',
    []
  );
  assert.ok(lines.some((l) => /press \[C\]/.test(l)), lines.join('\n'));
});

test('Ctrl+C during the npm prefix lookup is a cancel, not an unsafe removal', async (t) => {
  const s = sandbox(t);
  const shim = s.write('tools/tool.cmd', '@echo off');
  const controller = new AbortController();
  const resolveNpmPrefix = async () => (controller.abort(), null);
  const check = watchKeptInstall(shim, { platform: 'win32', resolveNpmPrefix });
  await assert.rejects(check([{ type: 'npm-global', pkg: 'tool' }], controller.signal), { name: 'AbortError' });
});

test('an already-cancelled self-update never calls beforeChange', async (t) => {
  const dir = gitCheckout(t);
  const controller = new AbortController();
  let hooks = 0;
  const res = await runSelfUpdate(() => {}, {
    installDir: dir,
    signal: controller.signal,
    execCapture: gitExec(dir, '2'),
    runCommand: async (_cmd, args) => {
      if (args[0] === 'fetch') controller.abort();
      return { ok: true, code: 0 };
    },
    beforeChange: async () => (hooks++, true),
  });
  assert.equal(hooks, 0);
  assert.equal(res.cancelled, true);
});

test('a symlinked shell profile never counts as already naming the directory', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  if (!sandboxEnv(t, s, { SHELL: '/bin/zsh' })) return t.skip('os.homedir() ignores HOME on this platform');
  const updater = await import('../../src/updater.js');
  const real = s.write('dotfiles/zshrc', `export PATH='${path.join(s.homeDir, 'known')}':"$PATH"\n`);
  fs.symlinkSync(real, path.join(s.homeDir, '.zshrc'));
  const guarded = createGuardedMutators({ ...updater, addDirToUserPath: async () => ({ ok: true }) }, null);
  await guarded.addDirToUserPath(path.join(s.homeDir, 'known'), () => {});
  assert.equal(count(s), 1, 'any doubt takes the snapshot');
});
});

describe('backup-guard-policy-parity-644', () => {
// Pre-mutation backup gaps, one failure policy, `hm backup verify`, and sync/async parity (Issue #644).


const HERE = path.dirname(fileURLToPath(import.meta.url));
const HM_BIN = path.join(HERE, '..', '..', 'bin', 'hm.js');
const BACKUP_URL = pathToFileURL(path.join(HERE, '..', '..', 'src', 'backup.js')).href;
const IS_WIN = process.platform === 'win32';
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

function sandbox(t) {
  const root = realpathPhysical(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-644-')));
  t.after(() => {
    // A test may leave a read-only directory behind on failure.
    try {
      fs.chmodSync(path.join(root, 'cfg', 'backups', 'blobs'), 0o700);
    } catch {
      // not every test creates the store
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'cfg');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  const write = (rel, body) => {
    const p = path.join(homeDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
    return p;
  };
  const store = path.join(configDir, 'backups');
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
    HM_CONFIG_DIR: configDir,
    HM_NO_AUTO_BACKUP: '1',
    HM_CACHE_DIR: path.join(root, 'cache'),
    HM_BACKUP_DIR: store,
    NO_COLOR: '1',
    PAGER: '',
  };
  return { root, homeDir, configDir, store, write, env, opts: { homeDir, configDir } };
}

function runHm(args, s) {
  return spawnSync(process.execPath, [HM_BIN, ...args], {
    cwd: s.root,
    env: s.env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 60_000,
  });
}

/** A child process that holds the store lock for `holdMs`; resolves once it holds it, with its exit. */
async function holdStoreLock(t, s, holdMs) {
  const script = path.join(s.root, 'hold-lock.mjs');
  fs.writeFileSync(
    script,
    `const { tryWithBackupStoreLock } = await import(process.argv[2]);
const res = await tryWithBackupStoreLock({ configDir: process.argv[3] }, () => {
  process.stdout.write('locked\\n');
  return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), Number(process.argv[4])));
});
process.stdout.write(res.ok ? 'released\\n' : 'failed ' + res.error + '\\n');
`
  );
  const child = spawn(process.execPath, [script, BACKUP_URL, s.configDir, String(holdMs)], {
    env: withoutV8Coverage(),
    shell: false,
    windowsHide: true,
  });
  const done = new Promise((resolve) => child.on('exit', resolve));
  t.after(async () => {
    child.kill();
    await done;
  });
  await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('locked')) resolve(undefined);
      if (out.includes('failed')) reject(new Error(out));
    });
    child.on('exit', () => reject(new Error(`lock holder exited early: ${out}`)));
  });
  return { exited: done };
}

const triggerOf = (s, id) => getBackupSnapshot(id, s.opts).snapshot?.trigger;

// ── 1. Sync snapshots wait briefly for the lock; a session counts only after success ──────────

test('snapshotBeforeMutationSync waits for a briefly held store lock instead of skipping', async (t) => {
  const s = sandbox(t);
  const file = s.write('.claude/settings.json', '{"a":1}\n');
  createBackupSnapshot({ ...s.opts, targets: [file] }); // the store exists, so the child can lock it
  const { exited } = await holdStoreLock(t, s, 400);
  const started = Date.now();
  const res = snapshotBeforeMutationSync('config', [file], s.opts);
  assert.equal(res.ok, true, res.error);
  assert.ok(res.backupId);
  assert.ok(Date.now() - started >= 100, 'the backup waited for the lock');
  await exited;
});

test('snapshotBeforeMutationSync gives up within its short wait when the lock stays held', async (t) => {
  const s = sandbox(t);
  const file = s.write('.claude/settings.json', '{"a":1}\n');
  createBackupSnapshot({ ...s.opts, targets: [file] });
  await holdStoreLock(t, s, 10_000);
  const started = Date.now();
  const res = snapshotBeforeMutationSync('config', [file], s.opts);
  const waited = Date.now() - started;
  assert.equal(res.ok, false);
  assert.ok(waited >= 1000 && waited < 8000, `waited ${waited} ms`);
});

test('a sync snapshot does not wait on a store lock that this process holds', async (t) => {
  const s = sandbox(t);
  const file = s.write('.claude/settings.json', '{"a":1}\n');
  createBackupSnapshot({ ...s.opts, targets: [file] });
  let release;
  const holding = new Promise((resolve) => (release = resolve));
  let started;
  let res;
  const held = tryWithBackupStoreLock(s.opts, async () => {
    // The event loop cannot run while a sync wait blocks, so waiting here could never succeed.
    started = Date.now();
    res = snapshotBeforeMutationSync('config', [file], s.opts);
    await holding;
    return { ok: true };
  });
  await new Promise((resolve) => setImmediate(resolve));
  release();
  assert.equal((await held).ok, true);
  assert.equal(res.ok, false);
  assert.ok(Date.now() - started < 1000, 'no event-loop freeze');
});

test('createSessionSnapshot marks the session done only after a snapshot succeeds', (t) => {
  const s = sandbox(t);
  fs.writeFileSync(path.join(s.configDir, 'config.json'), '{"theme":"dark"}\n');
  const take = createSessionSnapshot(s.opts);
  const session = {};
  fs.writeFileSync(s.store, 'not a directory');
  const failed = take(session);
  assert.equal(failed?.ok, false, 'the broken store fails the first attempt');
  fs.rmSync(s.store);
  const retried = take(session);
  assert.equal(retried?.ok, true, 'the same session tries again');
  assert.ok(retried.backupId);
  assert.equal(triggerOf(s, retried.backupId), 'auto:config');
  assert.equal(take(session), null, 'a session that succeeded is not snapshotted twice');
});

// ── 2. One failure policy for destructive deletes ─────────────────────────────────────────────

test('the destructive gate lives in one module that auto-backup re-exports', () => {
  assert.equal(createDestructiveGate, gateFromModule);
  let now = 0;
  const gate = gateFromModule({ ttlMs: 10, now: () => now });
  assert.equal(gate('k', { ok: false, error: 'disk full' }).proceed, false);
  assert.equal(gate('k', { ok: false, error: 'disk full' }).proceed, true, 'a prompt repeat overrides');
  assert.equal(gate('k', { ok: false }).proceed, false);
  now = 50;
  assert.equal(gate('k', { ok: false }).proceed, false, 'an expired override warns again');
  assert.deepEqual(gate('other', { ok: true }), { proceed: true });
});

test('guardPreMutation: a destructive action stops on a failed backup unless --force', async (t) => {
  const s = sandbox(t);
  const file = s.write('.claude/settings.json', '{"a":1}\n');
  const prev = { HOME: process.env.HOME, HM_BACKUP_DIR: process.env.HM_BACKUP_DIR, HM_CONFIG_DIR: process.env.HM_CONFIG_DIR };
  Object.assign(process.env, { HOME: s.homeDir, HM_BACKUP_DIR: s.store, HM_CONFIG_DIR: s.configDir });
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  fs.writeFileSync(s.store, 'not a directory');
  const ctx = (flags) => ({ flags: new Set(flags), signal: null });
  await assert.rejects(guardPreMutation(ctx([]), 'clean', [file], { destructive: true, allowSkipped: true }), (err) => {
    assert.equal(/** @type {any} */ (err).code, 'PRE_BACKUP_FAILED');
    assert.match(/** @type {any} */ (err).hint, /--force/);
    return true;
  });
  const errors = [];
  const origError = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  try {
    assert.equal(await guardPreMutation(ctx(['--force']), 'clean', [file], { destructive: true }), null);
    assert.equal(await guardPreMutation(ctx([]), 'update', [file]), null, 'a non-destructive action warns and goes on');
  } finally {
    console.error = origError;
  }
  assert.equal(errors.length, 2);
});

function artifactPlan(file) {
  return {
    kind: 'artifact',
    status: 'planned',
    ok: true,
    includeDirs: false,
    artifacts: [{ path: file, name: path.basename(file), type: 'old-binary', isDirectory: false, sizeBytes: 3 }],
  };
}

/** Points the guarded cleanup (which reads no options) at a sandbox with a broken store. */
function brokenStoreEnv(t, s) {
  const keys = ['HOME', 'USERPROFILE', 'HM_CONFIG_DIR', 'HM_BACKUP_DIR', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) process.env[k] = s.env[k];
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  fs.writeFileSync(s.store, 'not a directory');
  return os.homedir() === s.homeDir;
}

test('Doctor artifact fix removes nothing when its backup fails, unless forced', async (t) => {
  const s = sandbox(t);
  if (!brokenStoreEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const artifact = s.write('bin/tool.old', 'old');
  const blocked = await applyDoctorFix(artifactPlan(artifact), {});
  assert.equal(blocked.status, 'failed');
  assert.match(blocked.error, /Pre-clean backup failed/);
  assert.match(blocked.error, /--force/);
  assert.equal(fs.existsSync(artifact), true, 'the artifact is kept');
  const repeated = await applyDoctorFix(artifactPlan(artifact), {});
  assert.equal(repeated.status, 'failed', 'a repeat outside the TUI is no override');
  assert.equal(fs.existsSync(artifact), true);
  const forced = await applyDoctorFix(artifactPlan(artifact), { force: true });
  assert.equal(forced.status, 'applied', forced.error);
  assert.match(forced.warnings[0], /Pre-clean backup failed/);
  assert.equal(fs.existsSync(artifact), false);
});

test('TUI artifact cleanup: a failed backup blocks the first attempt, a repeat removes', async (t) => {
  const s = sandbox(t);
  if (!brokenStoreEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const { runArtifactCleanupModal } = await import('../../src/tui/artifact-cleanup-modal.js');
  const { createGuardedMutators } = await import('../../src/auto-backup.js');
  const updater = await import('../../src/updater.js');
  const clean = createGuardedMutators(updater, null).cleanLeftoverArtifacts;
  const artifact = s.write('bin/tui.old', 'old');
  const art = { path: artifact, name: 'tui.old', type: 'old-binary', isDirectory: false, sizeBytes: 3 };
  const lines = [];
  const runInModal = async (_title, fn) => fn((line, isErr) => lines.push([line, Boolean(isErr)]), new AbortController().signal);
  const first = await runArtifactCleanupModal(runInModal, clean, 'Deleting', [art], { includeDirs: true });
  assert.equal(first.ok, false);
  assert.equal(fs.existsSync(artifact), true);
  assert.ok(lines.some(([l, e]) => e && /Repeat the action/.test(l)), JSON.stringify(lines));
  const second = await runArtifactCleanupModal(runInModal, clean, 'Deleting', [art], { includeDirs: true });
  assert.equal(second.ok, true);
  assert.equal(fs.existsSync(artifact), false);
});

test('hm clean stops on a failed backup and --force continues', async (t) => {
  const s = sandbox(t);
  if (!brokenStoreEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const { cmdClean } = await import('../../src/cli/doctor.js');
  const updater = await import('../../src/updater.js');
  const artifact = s.write('bin/tool.old', 'old');
  const item = { path: artifact, name: 'tool.old', isDirectory: false, type: 'old-binary', sizeBytes: 3 };
  const seen = [];
  const preMutation = (ctx, action, targets, opts) => (seen.push(opts), guardPreMutation(ctx, action, targets, opts));
  const run = (flags) => cmdClean({ flags: new Set(['--all', '--yes', '-q', ...flags]), positional: [] }, { scanner: { scanLeftoverArtifacts: () => [item] }, updater, preMutation });
  const prevExit = process.exitCode;
  const origError = console.error;
  console.error = () => {};
  t.after(() => {
    process.exitCode = prevExit;
    console.error = origError;
  });
  await assert.rejects(run([]), (err) => /** @type {any} */ (err).code === 'PRE_BACKUP_FAILED');
  assert.equal(seen[0].destructive, true, 'every hm clean deletion is destructive');
  assert.equal(fs.existsSync(artifact), true, 'nothing was removed');
  await run(['--force']);
  assert.equal(fs.existsSync(artifact), false);
});

test('hm clean and hm log accept --force; hm doctor accepts --force', (t) => {
  const s = sandbox(t);
  for (const args of [['clean', '--dry-run', '--force'], ['log', '--json', '--force'], ['doctor', '--help']]) {
    const res = runHm(args, s);
    assert.notEqual(res.status, 2, `${args.join(' ')}: ${res.stderr}`);
  }
  const help = runHm(['doctor', '--help'], s);
  assert.match(help.stdout, /--force/);
});

test('hm log --clear backs the log up first; a failed backup stops it unless --force', (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl');
  fs.writeFileSync(log, `${JSON.stringify({ ts: new Date().toISOString(), action: 'update', outcome: 'ok', summary: 'one' })}\n`, { mode: 0o600 });
  const cleared = runHm(['log', '--clear', '--yes', '--json'], s);
  assert.equal(cleared.status, 0, cleared.stderr);
  const body = JSON.parse(cleared.stdout);
  assert.equal(body.cleared, true);
  assert.equal(typeof body.backupId, 'string');
  const snap = getBackupSnapshot(body.backupId, { backupDir: s.store });
  assert.equal(snap.snapshot.trigger, 'auto:log-clear');
  assert.ok(snap.snapshot.entries.some((e) => path.basename(e.path) === 'activity.jsonl'));

  fs.writeFileSync(log, `${JSON.stringify({ ts: new Date().toISOString(), action: 'update', outcome: 'ok', summary: 'two' })}\n`, { mode: 0o600 });
  fs.rmSync(s.store, { recursive: true, force: true });
  fs.writeFileSync(s.store, 'not a directory');
  const stopped = runHm(['log', '--clear', '--yes'], s);
  assert.equal(stopped.status, 1, stopped.stderr);
  assert.match(stopped.stderr, /--force/);
  assert.equal(fs.existsSync(log), true, 'the log is kept');
  const forced = runHm(['log', '--clear', '--yes', '--force'], s);
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(fs.existsSync(log), false);
});

test('clearActivityLog refuses when the log changed since its backup', async (t) => {
  const s = sandbox(t);
  const { activityLogFingerprint, clearActivityLog } = await import('../../src/activity-log.js');
  const log = path.join(s.configDir, 'activity.jsonl');
  fs.writeFileSync(log, '{"a":1}\n', { mode: 0o600 });
  const before = activityLogFingerprint({ configDir: s.configDir });
  assert.match(String(before), /^file:/);
  fs.appendFileSync(log, '{"a":2}\n'); // another hm process appends after the backup read the log
  const refused = clearActivityLog({ configDir: s.configDir, expectedFingerprint: before });
  assert.deepEqual([refused.ok, refused.code, fs.existsSync(log)], [false, 'ECHANGED', true]);
  const ok = clearActivityLog({ configDir: s.configDir, expectedFingerprint: activityLogFingerprint({ configDir: s.configDir }) });
  assert.deepEqual([ok.ok, ok.removed, fs.existsSync(log)], [true, true, false]);
  assert.equal(activityLogFingerprint({ configDir: s.configDir }), null);
});

test('hm log --clear never backs up a symlinked log target and refuses a directory', { skip: IS_WIN }, (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl');
  const target = s.write('notes/private.md', 'not an activity log\n');
  fs.symlinkSync(target, log);
  const cleared = runHm(['log', '--clear', '--yes', '--json'], s);
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal(JSON.parse(cleared.stdout).backupId, null, 'a link holds no records to back up');
  assert.equal(fs.existsSync(log), false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'not an activity log\n');
  assert.equal(fs.existsSync(s.store), false, 'the link target was not captured');
  fs.mkdirSync(log);
  fs.writeFileSync(path.join(log, 'inside.txt'), 'x');
  const dir = runHm(['log', '--clear', '--yes'], s);
  assert.equal(dir.status, 1);
  assert.match(dir.stderr, /not a regular file/);
  assert.equal(fs.existsSync(s.store), false, 'nothing inside the directory was captured');
});

test('fixes report the id of the snapshot their guard took (PATH, artifact)', async (t) => {
  const s = sandbox(t);
  const { withPreMutationSnapshot } = await import('../../src/auto-backup.js');
  const profile = s.write('.zshrc', 'export A=1\n');
  const wrapped = withPreMutationSnapshot('path', () => [profile], async () => ({ ok: true }), s.opts);
  const res = await wrapped('/opt/tool/bin', null, {});
  assert.equal(typeof res.backupId, 'string');
  assert.equal(triggerOf(s, res.backupId), 'auto:path');
  const plain = withPreMutationSnapshot('path', () => [profile], async () => 'done', s.opts);
  assert.equal(await plain('/x'), 'done', 'a non-object result is passed through unchanged');
  const keys = ['HOME', 'USERPROFILE', 'HM_CONFIG_DIR', 'HM_BACKUP_DIR'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) process.env[k] = s.env[k];
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  if (os.homedir() !== s.homeDir) return t.skip('os.homedir() ignores HOME on this platform');
  const artifact = s.write('bin/tool.old', 'old text');
  const fixed = await applyDoctorFix(artifactPlan(artifact), {});
  assert.equal(fixed.status, 'applied', fixed.error);
  assert.equal(typeof fixed.backupId, 'string');
  assert.equal(listBackupSnapshots({ backupDir: s.store }).snapshots[0].id, fixed.backupId);
});

test('hm log --clear keeps a regular log that is too large to back up, unless --force', (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl');
  const line = `${JSON.stringify({ ts: new Date().toISOString(), action: 'update', outcome: 'ok', summary: 'x'.repeat(200) })}\n`;
  fs.writeFileSync(log, line.repeat(Math.ceil((3 * 1024 * 1024) / line.length)), { mode: 0o600 });
  const stopped = runHm(['log', '--clear', '--yes'], s);
  assert.equal(stopped.status, 1, stopped.stderr);
  assert.match(stopped.stderr, /--force/);
  assert.equal(fs.existsSync(log), true);
  assert.equal(runHm(['log', '--clear', '--yes', '--force'], s).status, 0);
  assert.equal(fs.existsSync(log), false);
});

// ── 3. Pre-mutation backup gaps ───────────────────────────────────────────────────────────────

test('guardReinstall snapshots only a reinstall of a known harness', async () => {
  const calls = [];
  const preMutation = async (_ctx, action, ids) => calls.push([action, ...ids]);
  const install = async (target) => ({ ok: true, id: target.id });
  const wrapped = guardReinstall({}, install, preMutation);
  const cmd = { cmd: 'npm', args: ['i', '-g', 'x'] };
  assert.deepEqual(await wrapped({ id: 'claude', alreadyInstalled: true, defaultInstall: cmd }), { ok: true, id: 'claude' });
  await wrapped({ id: 'codex', installed: true, defaultInstall: cmd });
  await wrapped({ id: 'gemini', defaultInstall: cmd }, null, { replacesInPlace: true });
  await wrapped({ id: 'claude', defaultInstall: cmd }); // fresh install: binaries only
  await wrapped({ id: 'ripgrep', alreadyInstalled: true, defaultInstall: cmd }); // not a harness
  await wrapped({ id: 'claude', alreadyInstalled: true }); // no installer to run
  assert.deepEqual(calls, [['install', 'claude'], ['install', 'codex'], ['install', 'gemini']]);
  assert.equal(guardReinstall({}, install, undefined), install, 'test doubles without preMutation stay unwrapped');
});

test('hm install --force over an installed harness takes a pre-install snapshot', async (t) => {
  const { runInstallWithPrerequisiteCheck } = await import('../../src/cli/packages.js');
  const calls = [];
  const target = { id: 'claude', name: 'Claude Code', alreadyInstalled: true, defaultInstall: { cmd: 'npm', args: ['i', '-g', 'x'] } };
  const ctx = { flags: new Set(['--force', '--yes', '--json']), signal: null, jsonMode: true };
  const origLog = console.log;
  console.log = () => {};
  t.after(() => {
    console.log = origLog;
  });
  const prevExit = process.exitCode;
  t.after(() => {
    process.exitCode = prevExit;
  });
  await runInstallWithPrerequisiteCheck(target, ctx, {
    isCommandAvailable: () => true, // npm is present, so no prerequisite step runs
    installDiscoverHarness: async () => {
      calls.push('install');
      return { ok: true, code: 0 };
    },
    preMutation: async (_ctx, action, ids) => calls.push(`${action}:${ids.join(',')}`),
  });
  assert.deepEqual(calls.slice(0, 2), ['install:claude', 'install']);
});

test('saveConfig() backs up the existing config, and a failed backup only warns', async (t) => {
  const s = sandbox(t);
  const first = await saveConfig({ theme: 'dark' }, { configDir: s.configDir });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.data.backupId, null, 'nothing to back up before the first save');
  const second = await saveConfig({ theme: 'light' }, { configDir: s.configDir });
  assert.equal(second.ok, true);
  assert.equal(typeof second.data.backupId, 'string');
  const snap = getBackupSnapshot(second.data.backupId, { configDir: s.configDir });
  assert.equal(snap.snapshot.trigger, 'auto:config');
  assert.ok(snap.snapshot.entries.some((e) => path.basename(e.path) === 'config.json'));
  assert.equal(path.dirname(snap.snapshot.entries[0].path), s.configDir);
  fs.rmSync(s.store, { recursive: true, force: true });
  fs.writeFileSync(s.store, 'not a directory');
  const third = await saveConfig({ theme: 'dark' }, { configDir: s.configDir });
  assert.equal(third.ok, true, 'the save goes on');
  assert.match(third.data.backupWarning, /Pre-save backup failed/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.configDir, 'config.json'), 'utf8')).theme, 'dark');
});

test('hm dotfiles export backs up files it overwrites in the export folder', (t) => {
  const s = sandbox(t);
  s.write('.claude/CLAUDE.md', '# rules\n');
  const dest = path.join(s.homeDir, 'src', 'agent-dotfiles');
  const first = runHm(['dotfiles', 'export', '--source', dest, '--yes', '--json'], s);
  assert.equal(first.status, 0, first.stderr);
  const exported = JSON.parse(first.stdout).exported;
  if (!exported.some((e) => e.action === 'create')) return t.skip('nothing allowlisted to export on this platform');
  assert.equal(listBackupSnapshots({ backupDir: s.store }).snapshots.length, 0, 'a fresh export overwrites nothing');
  s.write('.claude/CLAUDE.md', '# rules v2\n');
  const second = runHm(['dotfiles', 'export', '--source', dest, '--yes', '--json'], s);
  assert.equal(second.status, 0, second.stderr);
  const snaps = listBackupSnapshots({ backupDir: s.store }).snapshots;
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0].trigger, 'auto:dotfiles-export');
  const entries = getBackupSnapshot(snaps[0].id, { backupDir: s.store }).snapshot.entries;
  assert.ok(entries.every((e) => e.path.startsWith(dest)), 'only files inside the export folder are captured');
  assert.ok(entries.some((e) => path.basename(e.path) === 'hm-dotfiles.json'), 'the rewritten manifest is captured');
});

test('hm dotfiles export backs up the files a directory export replaces, not the whole folder', (t) => {
  const s = sandbox(t);
  s.write('.agents/skills/demo/SKILL.md', '---\nname: demo\n---\n# Demo\n');
  const dest = path.join(s.homeDir, 'src', 'agent-dotfiles');
  const first = runHm(['dotfiles', 'export', '--source', dest, '--yes', '--json'], s);
  assert.equal(first.status, 0, first.stderr);
  const dirEntry = JSON.parse(first.stdout).exported.find((e) => e.kind === 'dir');
  if (!dirEntry) return t.skip('no skill directory export on this platform');
  const notes = path.join(dirEntry.destPath, 'NOTES.md');
  fs.writeFileSync(notes, 'private notes the export never touches\n');
  s.write('.agents/skills/demo/SKILL.md', '---\nname: demo\n---\n# Demo v2\n');
  const second = runHm(['dotfiles', 'export', '--source', dest, '--yes', '--json'], s);
  assert.equal(second.status, 0, second.stderr);
  const snap = listBackupSnapshots({ backupDir: s.store }).snapshots.find((x) => x.trigger === 'auto:dotfiles-export');
  const paths = getBackupSnapshot(snap.id, { backupDir: s.store }).snapshot.entries.map((e) => e.path);
  assert.ok(paths.includes(path.join(dirEntry.destPath, 'SKILL.md')), JSON.stringify(paths));
  assert.equal(paths.includes(notes), false, 'a file the export does not replace stays out of the backup');
  assert.equal(fs.readFileSync(notes, 'utf8'), 'private notes the export never touches\n');
});

test('a planned dotfiles export replaces only what its plan saw, and stops on anything else', (t) => {
  const s = sandbox(t);
  s.write('.claude/CLAUDE.md', '# rules\n');
  const dest = path.join(s.root, 'export');
  const opts = { homeDir: s.homeDir, configDir: s.configDir };
  const first = exportDotfiles(dest, opts);
  const out = first.exported?.find((e) => e.kind === 'file')?.destPath;
  if (!first.ok || !out) return t.skip('nothing allowlisted to export on this platform');
  s.write('.claude/CLAUDE.md', '# rules v2\n');
  const plan = new Map();
  assert.equal(exportDotfiles(dest, { ...opts, dryRun: true, overwritePlan: plan }).ok, true);
  assert.ok(plan.has(out), 'the existing file is planned with its hash');
  // Another process rewrites the destination after the plan (and so after its backup).
  fs.writeFileSync(out, 'edited after the backup\n');
  const stopped = exportDotfiles(dest, { ...opts, overwritePlan: plan });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(out, 'utf8'), 'edited after the backup\n', 'the unbacked edit survives');
  // A file the plan saw as absent must still be absent.
  const fresh = new Map();
  fs.rmSync(dest, { recursive: true, force: true });
  assert.equal(exportDotfiles(dest, { ...opts, dryRun: true, overwritePlan: fresh }).ok, true);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, 'created after the plan\n');
  assert.equal(exportDotfiles(dest, { ...opts, overwritePlan: fresh }).code, 'ECONFLICT');
  assert.equal(fs.readFileSync(out, 'utf8'), 'created after the plan\n');
});

test('Windows User PATH cleanup stores its record in the CAS store, not a loose file', async (t) => {
  const s = sandbox(t);
  let written = null;
  const adapter = {
    readUserPath: async () => ({ value: 'C:\\Tools\\bin;C:\\Tools\\bin', kind: 'ExpandString' }),
    writeUserPath: async (value, kind) => {
      written = { value, kind };
      return { ok: true };
    },
  };
  const plan = { kind: 'path-hygiene', status: 'planned', ok: true, hygieneKind: 'duplicates' };
  const statFn = () => ({ isDirectory: () => true });
  const res = await applyDoctorFix(plan, { platform: 'win32', winUserPathAdapter: adapter, configDir: s.configDir, statFn, env: {} });
  assert.equal(res.status, 'applied', res.error);
  assert.equal(written?.value, 'C:\\Tools\\bin');
  assert.equal(typeof res.backupId, 'string');
  assert.equal(res.backupPath, undefined);
  const snap = getBackupSnapshot(res.backupId, { configDir: s.configDir });
  assert.equal(snap.snapshot.trigger, 'auto:doctor-fix-path-hygiene');
  const listed = listBackupSnapshots({ configDir: s.configDir }).snapshots.map((x) => x.id);
  assert.ok(listed.includes(res.backupId), 'hm backup list shows it');
  assert.deepEqual(fs.readdirSync(s.store).filter((n) => n.startsWith('path-hygiene-')), [], 'no orphan JSON in the store');
  const recordEntry = snap.snapshot.entries[0];
  assert.match(path.basename(recordEntry.path), /^path-hygiene-\d+-[0-9a-f]{8}\.json$/, 'one record file per fix');
  assert.equal(path.dirname(recordEntry.path), s.configDir);
  if (!IS_WIN) assert.equal(recordEntry.mode & 0o777, 0o600);
  const record = JSON.parse(readBackupEntryBytes(res.backupId, recordEntry.path, { configDir: s.configDir }).buffer.toString('utf8'));
  assert.equal(record.previousValue, 'C:\\Tools\\bin;C:\\Tools\\bin');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fs.existsSync(recordEntry.path), false, 'the live record is removed once the snapshot holds it');

  // A later fix replaces the record and snapshots it again; the first snapshot keeps the old one.
  adapter.readUserPath = async () => ({ value: 'C:\\Other;C:\\Other', kind: 'String' });
  const again = await applyDoctorFix(plan, { platform: 'win32', winUserPathAdapter: adapter, configDir: s.configDir, statFn, env: {} });
  assert.equal(again.status, 'applied', again.error);
  assert.notEqual(again.backupId, res.backupId);
  const againEntry = getBackupSnapshot(again.backupId, { configDir: s.configDir }).snapshot.entries[0];
  assert.notEqual(againEntry.path, recordEntry.path);
  const againRecord = readBackupEntryBytes(again.backupId, againEntry.path, { configDir: s.configDir }).buffer.toString('utf8');
  assert.equal(JSON.parse(againRecord).previousValue, 'C:\\Other;C:\\Other');
});

test('Windows User PATH cleanup aborts before the registry write when the backup fails', async (t) => {
  const s = sandbox(t);
  fs.writeFileSync(s.store, 'not a directory');
  let written = false;
  const adapter = {
    readUserPath: async () => ({ value: 'C:\\a;C:\\a', kind: 'String' }),
    writeUserPath: async () => {
      written = true;
      return { ok: true };
    },
  };
  const res = await applyDoctorFix(
    { kind: 'path-hygiene', status: 'planned', ok: true, hygieneKind: 'duplicates' },
    { platform: 'win32', winUserPathAdapter: adapter, configDir: s.configDir, statFn: () => ({ isDirectory: () => true }), env: {} }
  );
  assert.equal(res.status, 'failed');
  assert.match(res.error, /^Aborted:/);
  assert.equal(written, false);
});

test('MCP hm_backup_create uses a dedicated prunable trigger', () => {
  assert.equal(MCP_BACKUP_TRIGGER, 'auto:mcp-backup');
  assert.ok(MCP_BACKUP_TRIGGER.startsWith('auto:'), 'automatic triggers fall under retention');
});

// ── 4. hm backup verify [--repair] ────────────────────────────────────────────────────────────

function storeWithSnapshots(t) {
  const s = sandbox(t);
  const a = s.write('.claude/settings.json', '{"a":1}\n');
  const b = s.write('.codex/config.toml', 'x = 1\n');
  const one = createBackupSnapshot({ ...s.opts, targets: [a], trigger: 'auto:test' });
  const two = createBackupSnapshot({ ...s.opts, targets: [b], trigger: 'auto:test' });
  assert.equal(one.ok && two.ok, true);
  return { s, one: one.snapshot, two: two.snapshot };
}

test('verify reports a healthy store and an absent store as healthy', (t) => {
  const { s, one, two } = storeWithSnapshots(t);
  const res = verifyBackupStore(s.opts);
  assert.equal(res.ok, true);
  assert.equal(res.healthy, true);
  assert.equal(res.checkedSnapshots, 2);
  assert.equal(res.checkedBlobs, new Set([...one.entries, ...two.entries].map((e) => e.sha256)).size);
  const empty = sandbox(t);
  const none = verifyBackupStore(empty.opts);
  assert.equal(none.healthy, true);
  assert.equal(none.checkedSnapshots, 0);
  assert.equal(fs.existsSync(empty.store), false, 'verify never creates a store');
});

test('a corrupt manifest wedges prune until verify --repair quarantines it', (t) => {
  const { s, two } = storeWithSnapshots(t);
  const snapshotsDir = path.join(s.store, 'snapshots');
  const badId = path.join(snapshotsDir, `${two.id}.json`);
  fs.writeFileSync(badId, '{ not json');
  fs.writeFileSync(path.join(snapshotsDir, 'not-a-snapshot.json'), '{}');
  fs.writeFileSync(path.join(snapshotsDir, '.hm-tmp-1-2-0123abcd'), 'in-flight temp file'); // ignored

  const wedged = pruneBackupStore(s.opts);
  assert.equal(wedged.ok, false);
  assert.match(wedged.error, /hm backup verify --repair/);

  const check = verifyBackupStore(s.opts);
  assert.equal(check.healthy, false);
  assert.deepEqual(check.corruptManifests.map((m) => m.file).sort(), [`${two.id}.json`, 'not-a-snapshot.json']);
  assert.equal(check.quarantined.length, 0, 'verify without --repair changes nothing');
  assert.equal(fs.existsSync(badId), true);

  const fixed = verifyBackupStore({ ...s.opts, repair: true });
  assert.equal(fixed.healthy, true);
  assert.equal(fixed.quarantined.length, 2);
  const qdir = path.join(s.store, QUARANTINE_DIR_NAME);
  for (const q of fixed.quarantined) {
    assert.equal(path.dirname(q.to), qdir);
    assert.equal(fs.existsSync(q.from), false);
    assert.equal(fs.existsSync(q.to), true);
  }
  assert.equal(fs.readFileSync(fixed.quarantined.find((q) => q.from === badId).to, 'utf8'), '{ not json', 'bytes are kept');
  if (!IS_WIN) assert.equal(fs.statSync(qdir).mode & 0o777, 0o700);
  assert.equal(fs.existsSync(path.join(snapshotsDir, '.hm-tmp-1-2-0123abcd')), true, 'temp files are left alone');

  const pruned = pruneBackupStore(s.opts);
  assert.equal(pruned.ok, true, pruned.error);
  assert.equal(verifyBackupStore(s.opts).healthy, true);
});

test('verify names the snapshots that need a missing or corrupt blob and never moves blobs', (t) => {
  const { s, one, two } = storeWithSnapshots(t);
  const blobsDir = path.join(s.store, 'blobs');
  const missingSha = one.entries[0].sha256;
  const corruptSha = two.entries[0].sha256;
  fs.rmSync(path.join(blobsDir, `${missingSha}.gz`));
  fs.writeFileSync(path.join(blobsDir, `${corruptSha}.gz`), 'not gzip');
  const res = verifyBackupStore({ ...s.opts, repair: true });
  assert.equal(res.healthy, false);
  assert.deepEqual(res.missingBlobs.map((b) => [b.sha256, b.snapshots]), [[missingSha, [one.id]]]);
  assert.deepEqual(res.corruptBlobs.map((b) => [b.sha256, b.snapshots]), [[corruptSha, [two.id]]]);
  assert.equal(res.quarantined.length, 0);
  assert.equal(fs.existsSync(path.join(blobsDir, `${corruptSha}.gz`)), true);
});

test('verify bounds each blob read by the capture limit, not by manifest sizeBytes', (t) => {
  const { s, two } = storeWithSnapshots(t);
  const manifestPath = path.join(s.store, 'snapshots', `${two.id}.json`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const bigSha = 'f'.repeat(64);
  manifest.entries.push({ ...manifest.entries[0], path: `${manifest.entries[0].path}.big`, sha256: bigSha, sizeBytes: 1e12 });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  // Larger than the capture limit plus the gzip margin: refused before any decompression.
  fs.writeFileSync(path.join(s.store, 'blobs', `${bigSha}.gz`), Buffer.alloc(3 * 1024 * 1024, 1));
  const res = verifyBackupStore(s.opts);
  assert.equal(res.corruptManifests.length, 0);
  assert.deepEqual(res.corruptBlobs.map((b) => [b.sha256, b.snapshots]), [[bigSha, [two.id]]]);
  assert.match(res.corruptBlobs[0].error, /oversized/);
});

test('verify --repair leaves a manifest with a read error in place', { skip: IS_WIN || IS_ROOT }, (t) => {
  const { s, two } = storeWithSnapshots(t);
  const manifest = path.join(s.store, 'snapshots', `${two.id}.json`);
  fs.chmodSync(manifest, 0o000);
  let res;
  try {
    res = verifyBackupStore({ ...s.opts, repair: true });
  } finally {
    fs.chmodSync(manifest, 0o600);
  }
  assert.equal(res.healthy, false, 'the store stays unhealthy');
  assert.deepEqual(res.corruptManifests.map((m) => [m.file, m.transient]), [[`${two.id}.json`, true]]);
  assert.equal(res.quarantined.length, 0);
  assert.equal(fs.existsSync(manifest), true, 'a readable-again manifest keeps protecting its blobs');
  assert.equal(verifyBackupStore(s.opts).healthy, true);
});

test('verify --repair refuses a quarantine path that is a symlink', (t) => {
  const { s, two } = storeWithSnapshots(t);
  const outside = path.join(s.root, 'outside');
  fs.mkdirSync(outside);
  try {
    fs.symlinkSync(outside, path.join(s.store, QUARANTINE_DIR_NAME), IS_WIN ? 'junction' : 'dir');
  } catch {
    return t.skip('cannot create a directory link here');
  }
  fs.writeFileSync(path.join(s.store, 'snapshots', `${two.id}.json`), 'garbage');
  const res = verifyBackupStore({ ...s.opts, repair: true });
  assert.equal(res.healthy, false);
  assert.match(res.corruptManifests[0].repairError, /not a directory/);
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing is moved through the link');
});

test('hm backup verify: exit codes, --repair, --json contract, and flag checks', (t) => {
  const { s, two } = storeWithSnapshots(t);
  fs.writeFileSync(path.join(s.store, 'snapshots', `${two.id}.json`), 'garbage');
  const check = runHm(['backup', 'verify', '--json'], s);
  assert.equal(check.status, 1, check.stderr);
  const body = JSON.parse(check.stdout);
  assert.equal(body.healthy, false);
  assert.deepEqual(validateCliJsonPayload('backup', body).errors, []);
  const text = runHm(['backup', 'verify'], s);
  assert.equal(text.status, 1);
  assert.match(text.stderr, /hm backup verify --repair/);
  const repaired = runHm(['backup', 'verify', '--repair'], s);
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.match(repaired.stdout, /quarantined 1 unreadable manifest/);
  assert.equal(runHm(['backup', 'verify'], s).status, 0);
  assert.equal(runHm(['backup', 'list', '--repair'], s).status, 2, '--repair belongs to verify only');
  assert.equal(runHm(['backup', 'verify', '--yes'], s).status, 2);
  assert.equal(runHm(['backup', 'verify', 'extra'], s).status, 2);
});

// ── 5. Sync/async parity ──────────────────────────────────────────────────────────────────────

test('sync and async diff return the same records for files, links, and missing files', async (t) => {
  const s = sandbox(t);
  const changed = s.write('.claude/settings.json', '{"a":1}\n');
  const same = s.write('.claude/CLAUDE.md', '# same\n');
  const gone = s.write('.codex/config.toml', 'x = 1\n');
  const targets = [changed, same, gone];
  let link = null;
  try {
    link = path.join(s.homeDir, '.claude', 'linked.md');
    fs.symlinkSync(same, link);
    targets.push(link);
  } catch {
    link = null; // no symlink privilege on this Windows account
  }
  const snap = createBackupSnapshot({ ...s.opts, targets });
  assert.equal(snap.ok, true, snap.error);
  fs.writeFileSync(changed, '{"a":2}\n');
  fs.rmSync(gone);
  const sync = diffBackupSnapshot(snap.snapshot.id, undefined, s.opts);
  const asyncRes = await diffBackupSnapshotAsync(snap.snapshot.id, undefined, s.opts);
  assert.equal(sync.ok, true, sync.error);
  assert.deepEqual(sync, asyncRes);
  const status = Object.fromEntries(sync.files.map((f) => [path.basename(f.path), f.status]));
  assert.equal(status['settings.json'], 'modified');
  assert.equal(status['CLAUDE.md'], 'identical');
  assert.equal(status['config.toml'], 'missing');
  if (link) assert.equal(status['linked.md'], 'identical');
});

test('sync diff takes no store lock: it runs while another process holds it', async (t) => {
  const s = sandbox(t);
  const file = s.write('.claude/settings.json', '{"a":1}\n');
  const snap = createBackupSnapshot({ ...s.opts, targets: [file] });
  const lockPath = path.join(s.store, '.store.lock');
  const res = diffBackupSnapshot(snap.snapshot.id, undefined, s.opts);
  assert.equal(res.ok, true);
  assert.equal(fs.existsSync(lockPath), false, 'diff leaves no lock file behind');
  await holdStoreLock(t, s, 10_000);
  const started = Date.now();
  const busy = diffBackupSnapshot(snap.snapshot.id, undefined, { ...s.opts, lockTimeoutMs: 5000 });
  assert.equal(busy.ok, true, busy.error);
  assert.ok(Date.now() - started < 2000, 'the diff did not wait for the lock');
});

test('restore surfaces a retention prune warning (sync and async)', { skip: IS_WIN || IS_ROOT }, async (t) => {
  for (const restore of [restoreBackupSnapshot, restoreBackupSnapshotAsync]) {
    const s = sandbox(t);
    const file = s.write('.claude/settings.json', '{"v":1}\n');
    const old = createBackupSnapshot({ ...s.opts, targets: [file], trigger: 'auto:test' });
    fs.writeFileSync(file, '{"v":3}\n');
    // A manual snapshot keeps the live bytes stored, so the pre-restore snapshot writes no new blob.
    const live = createBackupSnapshot({ ...s.opts, targets: [file], skipPrune: true });
    fs.writeFileSync(file, '{"v":2}\n');
    const keep = createBackupSnapshot({ ...s.opts, targets: [file], trigger: 'auto:test', skipPrune: true });
    fs.writeFileSync(file, '{"v":3}\n');
    assert.equal(old.ok && live.ok && keep.ok, true);
    // The prune after the restore drops `old`; its blob cannot be deleted from a read-only directory.
    const blobsDir = path.join(s.store, 'blobs');
    fs.chmodSync(blobsDir, 0o500);
    let res;
    try {
      res = await restore(keep.snapshot.id, { ...s.opts, maxSnapshots: 2 });
    } finally {
      fs.chmodSync(blobsDir, 0o700);
    }
    assert.equal(res.ok, true, res.error);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"v":2}\n');
    assert.match(String(res.retentionWarning), /Could not read or delete/);
  }
});

test('withPreMutationSnapshot: requireBackup turns a failed backup into a no-op failure (MCP)', async (t) => {
  const s = sandbox(t);
  const { withPreMutationSnapshot } = await import('../../src/auto-backup.js');
  const profile = s.write('.zshrc', 'export A=1\n');
  fs.writeFileSync(s.store, 'not a directory');
  const ran = [];
  const warned = [];
  const wrapped = withPreMutationSnapshot('path', () => [profile], async (dir) => (ran.push(dir), { ok: true }), {
    ...s.opts,
    onWarn: (m) => warned.push(m),
  });
  const strict = await wrapped('/opt/tool/bin', null, { requireBackup: true });
  assert.equal(strict.ok, false);
  assert.match(strict.error, /Pre-path backup failed/);
  assert.deepEqual(ran, [], 'nothing changed without a backup');
  const lenient = await wrapped('/opt/tool/bin', null, {});
  assert.equal(lenient.ok, true, 'the CLI and TUI still warn and continue');
  assert.deepEqual(ran, ['/opt/tool/bin']);
  assert.equal(warned.length, 1);
});

// ── Round-3 review fixes ──────────────────────────────────────────────────────────────────────

test('hm log --clear removes a hard-linked log without backing up the other file', { skip: IS_WIN }, (t) => {
  const s = sandbox(t);
  const other = s.write('notes/keep.md', 'unrelated file\n');
  const log = path.join(s.configDir, 'activity.jsonl');
  fs.linkSync(other, log);
  const cleared = runHm(['log', '--clear', '--yes', '--json'], s);
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal(JSON.parse(cleared.stdout).backupId, null);
  assert.equal(fs.existsSync(log), false);
  assert.equal(fs.readFileSync(other, 'utf8'), 'unrelated file\n');
  assert.equal(fs.existsSync(s.store), false, 'the linked content was not captured');
});

function pathAdapter(values) {
  const calls = { reads: 0, writes: [] };
  return {
    calls,
    readUserPath: async () => values[Math.min(calls.reads++, values.length - 1)],
    writeUserPath: async (value, kind) => (calls.writes.push({ value, kind }), { ok: true }),
  };
}
const dupPlan = () => ({ kind: 'path-hygiene', status: 'planned', ok: true, hygieneKind: 'duplicates' });
const isDir = () => ({ isDirectory: () => true });

test('Windows User PATH cleanup refuses a remote backup store before it writes any record', { skip: !IS_WIN && 'UNC paths exist only on Windows' }, async (t) => {
  const s = sandbox(t);
  const adapter = pathAdapter([{ value: 'C:\\a;C:\\a', kind: 'String' }]);
  const res = await applyDoctorFix(dupPlan(), {
    platform: 'win32', winUserPathAdapter: adapter, configDir: s.configDir, backupDir: '\\\\server\\share\\hm-backups', statFn: isDir, env: {},
  });
  assert.equal(res.status, 'failed');
  assert.match(res.error, /remote/i);
  assert.deepEqual(adapter.calls.writes, []);
  assert.deepEqual(fs.readdirSync(s.configDir).filter((n) => n.startsWith('path-hygiene-')), [], 'no record was written');
});

test('Windows User PATH cleanup stops when the PATH changed during its backup, or on cancel', async (t) => {
  const s = sandbox(t);
  const changed = pathAdapter([{ value: 'C:\\a;C:\\a', kind: 'String' }, { value: 'C:\\a;C:\\a;C:\\new', kind: 'String' }]);
  const res = await applyDoctorFix(dupPlan(), { platform: 'win32', winUserPathAdapter: changed, configDir: s.configDir, statFn: isDir, env: {} });
  assert.equal(res.status, 'failed');
  assert.match(res.error, /changed during the backup/);
  assert.deepEqual(changed.calls.writes, [], 'a newer PATH is never overwritten');

  const ctrl = new AbortController();
  ctrl.abort();
  const idle = pathAdapter([{ value: 'C:\\b;C:\\b', kind: 'String' }]);
  const cancelled = await applyDoctorFix(dupPlan(), { platform: 'win32', winUserPathAdapter: idle, configDir: s.configDir, statFn: isDir, env: {}, signal: ctrl.signal });
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(idle.calls.writes, []);
});

test('saveConfig() refuses to replace a config that changed after its backup', async (t) => {
  const s = sandbox(t);
  const cfg = path.join(s.configDir, 'config.json');
  fs.writeFileSync(cfg, '{"theme":"nord"}\n');
  const racing = {
    get theme() {
      fs.writeFileSync(cfg, '{"theme":"written-by-another-process"}\n'); // after the snapshot read the file
      return 'dracula';
    },
  };
  const res = await saveConfig(racing, { configDir: s.configDir, replace: true });
  assert.equal(res.ok, false);
  assert.equal(JSON.parse(fs.readFileSync(cfg, 'utf8')).theme, 'written-by-another-process', 'the unbacked write survives');
  const { backupConfigBeforeSave } = await import('../../src/config-backup.js');
  const crypto = await import('node:crypto');
  const fresh = await backupConfigBeforeSave({ configDir: s.configDir }, null);
  assert.equal(fresh.expectedHash, crypto.createHash('sha256').update(fs.readFileSync(cfg)).digest('hex'));
});

test('a files-only pre-mutation backup never walks a target that became a directory', async (t) => {
  const s = sandbox(t);
  const { snapshotBeforeMutation } = await import('../../src/auto-backup.js');
  const swapped = path.join(s.homeDir, 'export', 'CLAUDE.md');
  fs.mkdirSync(swapped, { recursive: true });
  fs.writeFileSync(path.join(swapped, 'unrelated.txt'), 'never captured\n');
  const res = await snapshotBeforeMutation('dotfiles-export', [swapped], { ...s.opts, fileTargets: [swapped] });
  assert.equal(res.ok, false, 'the type change is reported');
  const ids = listBackupSnapshots(s.opts).snapshots.map((x) => x.id);
  const captured = ids.flatMap((id) => getBackupSnapshot(id, s.opts).snapshot.entries.map((e) => e.path));
  assert.equal(captured.some((p) => p.endsWith('unrelated.txt')), false);
});

test('verify marks a blob it cannot open as unreadable, not corrupt', { skip: IS_WIN || IS_ROOT }, (t) => {
  const { s, one } = storeWithSnapshots(t);
  const blob = path.join(s.store, 'blobs', `${one.entries[0].sha256}.gz`);
  fs.chmodSync(blob, 0o000);
  let res;
  try {
    res = verifyBackupStore(s.opts);
  } finally {
    fs.chmodSync(blob, 0o600);
  }
  assert.equal(res.healthy, false);
  assert.deepEqual(res.corruptBlobs.map((b) => [b.sha256, b.transient]), [[one.entries[0].sha256, true]]);
  assert.equal(verifyBackupStore(s.opts).healthy, true, 'fixing the permissions restores it');
});
});

describe('backup-review-fixes-644', () => {
// Regression tests for the adversarial review of the #644 backup guard (pinned log capture, linked
// config writes, verify without reopening blobs, future manifests, foreign logs, PATH staging,
// store identity, and the empty dotfiles export).


const HERE = path.dirname(fileURLToPath(import.meta.url));
const HM_BIN = path.join(HERE, '..', '..', 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function sandbox(t) {
  const root = realpathPhysical(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-644r-')));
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

function runHm(args, s, nodeArgs = []) {
  return spawnSync(process.execPath, [...nodeArgs, HM_BIN, ...args], {
    cwd: s.root, env: s.env, encoding: 'utf8', shell: false, windowsHide: true, timeout: 30_000,
  });
}

const blobExists = (s, digest) => fs.existsSync(path.join(s.store, 'blobs', `${digest}.gz`));
const capturedPaths = (s) => listBackupSnapshots(s.opts).snapshots.flatMap((x) => getBackupSnapshot(x.id, s.opts).snapshot.entries.map((e) => e.path));

// ── 1. The log backup reads only the inode that was checked ─────────────────────────────────

test('pinActivityLog returns an id only for the log its fingerprint describes', (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl');
  fs.writeFileSync(log, '{"a":1}\n', { mode: 0o600 });
  const fp = activityLogFingerprint({ configDir: s.configDir });
  assert.match(fp, /^file:/);
  assert.equal(typeof pinActivityLog(fp, { configDir: s.configDir }), 'string');
  fs.appendFileSync(log, '{"a":2}\n');
  assert.equal(pinActivityLog(fp, { configDir: s.configDir }), null, 'a changed log is not pinned');
});

test('a pinned backup never captures a hard link swapped in after the check', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl');
  fs.writeFileSync(log, '{"a":1}\n', { mode: 0o600 });
  const fileId = pinActivityLog(activityLogFingerprint({ configDir: s.configDir }), { configDir: s.configDir });
  const other = path.join(s.homeDir, 'private.txt');
  fs.writeFileSync(other, 'unrelated private bytes\n');
  fs.unlinkSync(log);
  fs.linkSync(other, log); // same path, other inode
  const res = await snapshotBeforeMutation('log-clear', [log], { ...s.opts, fileTargets: [log], expectedFileIds: { [log]: fileId } });
  assert.equal(res.ok, false);
  assert.match(res.error, /changed-identity/);
  assert.equal(blobExists(s, sha(fs.readFileSync(other))), false, 'the other file never reached the store');
});

test('a pinned backup never follows a symlink swapped in after the check', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl');
  fs.writeFileSync(log, '{"a":1}\n', { mode: 0o600 });
  const fileId = pinActivityLog(activityLogFingerprint({ configDir: s.configDir }), { configDir: s.configDir });
  const other = path.join(s.homeDir, 'private.txt');
  fs.writeFileSync(other, 'link target bytes\n');
  fs.unlinkSync(log);
  fs.symlinkSync(other, log);
  const res = await snapshotBeforeMutation('log-clear', [log], { ...s.opts, fileTargets: [log], expectedFileIds: { [log]: fileId } });
  assert.equal(res.ok, false);
  assert.equal(blobExists(s, sha(fs.readFileSync(other))), false, 'the link target never reached the store');
  assert.equal(capturedPaths(s).includes(other), false);
});

test('a pinned backup skips the pinned log once it gains a second hard link', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl');
  fs.writeFileSync(log, '{"a":1}\n', { mode: 0o600 });
  const fileId = pinActivityLog(activityLogFingerprint({ configDir: s.configDir }), { configDir: s.configDir });
  fs.linkSync(log, path.join(s.homeDir, 'second-name.jsonl'));
  const res = await snapshotBeforeMutation('log-clear', [log], { ...s.opts, fileTargets: [log], expectedFileIds: { [log]: fileId } });
  assert.equal(res.ok, false);
  assert.match(res.error, /changed-identity/);
});

test('a pinned backup fails when discovery no longer finds the pinned log', async (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl'); // never created: it moved away during discovery
  const res = await snapshotBeforeMutation('log-clear', [log], { ...s.opts, fileTargets: [log], expectedFileIds: { [log]: '1/2/3' } });
  assert.equal(res.ok, false, 'a missing pinned file is a failed capture, not nothing to back up');
  assert.match(res.error, /not-found/);
  const { snapshotBeforeMutationSync } = await import('../../src/auto-backup.js');
  assert.equal(snapshotBeforeMutationSync('log-clear', [log], { ...s.opts, expectedFileIds: { [log]: '1/2/3' } }).ok, false);
});

// ── 2. saveConfig() keeps conflict detection through a symlinked config ────────────────────

test('saveConfig() through a symlinked config refuses a target edited after its backup', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const real = path.join(s.homeDir, 'dotfiles', 'hm-config.json');
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.writeFileSync(real, '{"theme":"nord"}\n');
  fs.symlinkSync(real, path.join(s.configDir, 'config.json'));
  const racing = {
    get theme() {
      fs.writeFileSync(real, '{"theme":"written-by-another-process"}\n');
      return 'dracula';
    },
  };
  const res = await saveConfig(racing, { configDir: s.configDir, replace: true });
  assert.equal(res.ok, false);
  assert.equal(JSON.parse(fs.readFileSync(real, 'utf8')).theme, 'written-by-another-process', 'the unbacked edit survives');

  const { backupConfigBeforeSave } = await import('../../src/config-backup.js');
  const fresh = await backupConfigBeforeSave({ configDir: s.configDir }, null);
  assert.equal(fresh.expectedTarget, real);
  assert.equal(fresh.expectedHash, sha(fs.readFileSync(real)));
});

test('a config write refuses a link retargeted between its backup and the write', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const first = path.join(s.homeDir, 'a.json');
  const second = path.join(s.homeDir, 'b.json');
  fs.writeFileSync(first, '{"theme":"nord"}\n');
  fs.writeFileSync(second, '{"theme":"nord"}\n'); // same bytes: only the target check catches it
  const link = path.join(s.configDir, 'config.json');
  fs.symlinkSync(first, link);
  const { backupConfigBeforeSave } = await import('../../src/config-backup.js');
  const { replaceConfigSafe } = await import('../../src/config.js');
  const backup = await backupConfigBeforeSave({ configDir: s.configDir }, null);
  assert.equal(backup.expectedTarget, first);
  fs.unlinkSync(link);
  fs.symlinkSync(second, link);
  const res = replaceConfigSafe({ theme: 'dracula' }, { configDir: s.configDir, expectedHash: backup.expectedHash, expectedTarget: backup.expectedTarget });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(second, 'utf8'), '{"theme":"nord"}\n', 'the unbacked target is untouched');
});

test('a config write refuses a link that appears where no config existed at backup time', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const link = path.join(s.configDir, 'config.json');
  const elsewhere = path.join(s.homeDir, 'elsewhere.json');
  const { backupConfigBeforeSave } = await import('../../src/config-backup.js');
  const { replaceConfigSafe } = await import('../../src/config.js');
  const backup = await backupConfigBeforeSave({ configDir: s.configDir }, null);
  assert.equal(backup.expectedTarget, link, 'the planned path is pinned');
  assert.equal(backup.expectedHash, null);
  fs.symlinkSync(elsewhere, link); // dangling: the writer would create its target
  const res = replaceConfigSafe({ theme: 'dracula' }, { configDir: s.configDir, expectedHash: backup.expectedHash, expectedTarget: backup.expectedTarget });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT');
  assert.equal(fs.existsSync(elsewhere), false, 'nothing was created through the new link');
});

test('a config write refuses a config directory link retargeted after the backup', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const dirA = path.join(s.root, 'cfg-a');
  const dirB = path.join(s.root, 'cfg-b');
  fs.mkdirSync(dirA);
  fs.mkdirSync(dirB);
  fs.writeFileSync(path.join(dirA, 'config.json'), '{"theme":"nord"}\n');
  fs.writeFileSync(path.join(dirB, 'config.json'), '{"theme":"nord"}\n'); // same bytes in both
  const linkedDir = path.join(s.root, 'cfg-link');
  fs.symlinkSync(dirA, linkedDir, 'dir');
  const { backupConfigBeforeSave } = await import('../../src/config-backup.js');
  const { replaceConfigSafe } = await import('../../src/config.js');
  const backup = await backupConfigBeforeSave({ configDir: linkedDir }, null);
  assert.equal(backup.expectedTarget, path.join(dirA, 'config.json'));
  fs.unlinkSync(linkedDir);
  fs.symlinkSync(dirB, linkedDir, 'dir');
  const res = replaceConfigSafe({ theme: 'dracula' }, { configDir: linkedDir, expectedHash: backup.expectedHash, expectedTarget: backup.expectedTarget });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(path.join(dirB, 'config.json'), 'utf8'), '{"theme":"nord"}\n');
});

test('backupConfigBeforeSave captures the exact pinned symlink target and verifies its hash', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const real = path.join(s.configDir, 'targets', 'pinned-target.json');
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.writeFileSync(real, '{"theme":"nord"}\n');
  const link = path.join(s.configDir, 'config.json');
  fs.symlinkSync(real, link);
  const { backupConfigBeforeSave } = await import('../../src/config-backup.js');
  const backup = await backupConfigBeforeSave({ configDir: s.configDir }, null);
  assert.equal(backup.ok, true, backup.error);
  assert.ok(backup.backupId, 'symlinked config produces a verified backup snapshot');
  assert.equal(backup.expectedTarget, real);
  const snap = getBackupSnapshot(backup.backupId, { configDir: s.configDir });
  assert.equal(snap.ok, true);
  assert.equal(snap.snapshot.entries.some((e) => e.kind === 'file' && e.path === real && e.sha256 === backup.expectedHash), true);
  const saved = await saveConfig({ theme: 'dracula' }, { configDir: s.configDir, replace: true });
  assert.equal(saved.ok, true, saved.error?.message);
  assert.ok(saved.data.backupId, 'end-to-end saveConfig backs up the linked target');
  assert.equal(saved.data.backupWarning, undefined);
  assert.equal(JSON.parse(fs.readFileSync(real, 'utf8')).theme, 'dracula');
});

test('saveConfig() patch mode succeeds end-to-end through a symlinked config and preserves the link (#837)', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const real = path.join(s.configDir, 'targets', 'linked-config.json');
  fs.mkdirSync(path.dirname(real), { recursive: true });
  const before = '{"theme":"nord","mouse":false}\n';
  fs.writeFileSync(real, before, { mode: 0o600 });
  const link = path.join(s.configDir, 'config.json');
  fs.symlinkSync(real, link);

  const saved = await saveConfig({ theme: 'dracula' }, { configDir: s.configDir });
  assert.equal(saved.ok, true, saved.error?.message);
  assert.ok(saved.data.backupId, 'patch saveConfig backs up the symlink target');
  assert.equal(saved.data.backupWarning, undefined);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'config.json remains a symlink');
  assert.equal(fs.readlinkSync(link), real);
  const after = JSON.parse(fs.readFileSync(real, 'utf8'));
  assert.equal(after.theme, 'dracula');
  assert.equal(after.mouse, false, 'patch mode preserves existing settings in the linked target');

  const snap = getBackupSnapshot(saved.data.backupId, { configDir: s.configDir });
  assert.equal(snap.ok, true);
  assert.equal(
    snap.snapshot.entries.some((e) => e.kind === 'file' && e.path === real && e.sha256 === sha(Buffer.from(before))),
    true,
    'backup snapshot stores the exact pre-save hash of the linked target',
  );
});

test('a first config write into a missing config directory pins the planned path against a directory symlink', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const missingDir = path.join(s.root, 'not-created-yet');
  const elsewhere = path.join(s.root, 'elsewhere-dir');
  fs.mkdirSync(elsewhere);
  const { backupConfigBeforeSave } = await import('../../src/config-backup.js');
  const { replaceConfigSafe } = await import('../../src/config.js');
  const backup = await backupConfigBeforeSave({ configDir: missingDir }, null);
  assert.equal(backup.ok, true);
  assert.equal(backup.backupId, null);
  assert.equal(backup.expectedHash, null);
  assert.equal(backup.expectedTarget, path.join(missingDir, 'config.json'), 'planned path is pinned through nearest existing ancestor');
  fs.symlinkSync(elsewhere, missingDir, 'dir');
  const res = replaceConfigSafe({ theme: 'dracula' }, { configDir: missingDir, expectedHash: backup.expectedHash, expectedTarget: backup.expectedTarget });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT');
  assert.equal(fs.existsSync(path.join(elsewhere, 'config.json')), false, 'nothing was created in the linked destination');
});

test('backupConfigBeforeSave refuses a config symlink routed through a protected credential name before hashing', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const ordinary = path.join(s.configDir, 'targets', 'ordinary.json');
  fs.mkdirSync(path.dirname(ordinary), { recursive: true });
  fs.writeFileSync(ordinary, '{"theme":"nord"}\n');
  const credHop = path.join(s.configDir, '.env');
  fs.symlinkSync(ordinary, credHop);
  const link = path.join(s.configDir, 'config.json');
  fs.symlinkSync(credHop, link);
  const { backupConfigBeforeSave } = await import('../../src/config-backup.js');
  const backup = await backupConfigBeforeSave({ configDir: s.configDir }, null);
  assert.equal(backup.ok, false, 'protected intermediate hop must be refused');
  assert.equal(backup.backupId, null);
  assert.equal(backup.expectedHash, undefined, 'refused before hashing any bytes');
  assert.match(backup.error || '', /protected-auth/);
  assert.equal(listBackupSnapshots({ configDir: s.configDir }).snapshots.length, 0);
});

test('backupConfigBeforeSave refuses a regular config reached through a protected directory symlink hop', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const realDir = path.join(s.root, 'ordinary-cfg-dir');
  fs.mkdirSync(realDir, { recursive: true });
  fs.writeFileSync(path.join(realDir, 'config.json'), '{"theme":"nord"}\n');
  const sshHop = path.join(s.root, '.ssh');
  fs.symlinkSync(realDir, sshHop, 'dir');
  const aliasDir = path.join(s.root, 'cfg-alias');
  fs.symlinkSync(sshHop, aliasDir, 'dir');
  const { backupConfigBeforeSave } = await import('../../src/config-backup.js');
  const backup = await backupConfigBeforeSave({ configDir: aliasDir }, null);
  assert.equal(backup.ok, false, 'protected directory symlink hop must be refused');
  assert.equal(backup.backupId, null);
  assert.equal(backup.expectedHash, undefined, 'refused before hashing any bytes');
  assert.match(backup.error || '', /protected-auth/);
  assert.equal(fs.existsSync(path.join(realDir, 'backups')), false, 'no backup store was created');
});

test('saveConfig refuses to overwrite a config under a protected directory without a backup or conflict guard', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const sshDir = path.join(s.root, '.ssh');
  fs.mkdirSync(sshDir, { recursive: true });
  const protectedCfg = path.join(sshDir, 'config.json');
  fs.writeFileSync(protectedCfg, '{"theme":"nord"}\n');
  const res = await saveConfig({ theme: 'dracula' }, { configDir: sshDir, replace: true });
  assert.equal(res.ok, false, 'protected config save must be refused rather than overwriting unguarded');
  assert.equal(fs.readFileSync(protectedCfg, 'utf8'), '{"theme":"nord"}\n');
});

test('a pinned sync or async backup rejects a directory swapped in for the pinned file without walking it', async (t) => {
  const s = sandbox(t);
  const { snapshotBeforeMutationSync } = await import('../../src/auto-backup.js');
  const swapped = path.join(s.homeDir, 'pinned-now-dir');
  fs.mkdirSync(swapped, { recursive: true });
  fs.writeFileSync(path.join(swapped, 'secret.txt'), 'never-walk\n');
  const syncRes = snapshotBeforeMutationSync('config', [swapped], { ...s.opts, expectedFileIds: { [swapped]: '1/2/3' } });
  assert.equal(syncRes.ok, false);
  assert.match(syncRes.error || '', /changed-identity/);
  const asyncRes = await snapshotBeforeMutation('config', [swapped], { ...s.opts, expectedFileIds: { [swapped]: '1/2/3' } });
  assert.equal(asyncRes.ok, false);
  assert.match(asyncRes.error || '', /changed-identity/);
  assert.equal(listBackupSnapshots(s.opts).snapshots.length, 0);
});

test('saveConfig allows a regular config under an ordinary directory named keys', async (t) => {
  const s = sandbox(t);
  const keysCfg = path.join(s.root, 'keys', '.config', 'harness-mgr');
  const res = await saveConfig({ theme: 'dracula' }, { configDir: keysCfg, replace: true });
  assert.equal(res.ok, true, res.error?.message);
  assert.equal(JSON.parse(fs.readFileSync(path.join(keysCfg, 'config.json'), 'utf8')).theme, 'dracula');
});

test('an unlocked backup store accepts a case-only path alias on case-insensitive volumes', (t) => {
  const s = sandbox(t);
  const file = path.join(s.homeDir, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"a":1}\n');
  const snap = createBackupSnapshot({ ...s.opts, targets: [file], trigger: 'auto:test' });
  assert.equal(snap.ok, true, snap.error);
  const upperStore = path.join(path.dirname(s.store), 'BACKUPS');
  const sameFs = (() => {
    try {
      const a = fs.lstatSync(s.store, { bigint: true });
      const b = fs.lstatSync(upperStore, { bigint: true });
      return a.dev === b.dev && a.ino === b.ino;
    } catch { return false; }
  })();
  if (!sameFs) return t.skip('case-sensitive filesystem');
  const listed = listBackupSnapshots({ ...s.opts, backupDir: upperStore });
  assert.equal(listed.ok, true, listed.error);
  assert.equal(listed.snapshots.length, 1);
});

// ── 3. verify never reopens a blob that the bounded read rejected ──────────────────────────

function storeWithSnapshot(t) {
  const s = sandbox(t);
  const file = path.join(s.homeDir, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"a":1}\n');
  const snap = createBackupSnapshot({ ...s.opts, targets: [file], trigger: 'auto:test' });
  assert.equal(snap.ok, true, snap.error);
  return { s, snap: snap.snapshot };
}

test('hm backup verify reports a FIFO blob as corrupt without blocking on it', { skip: IS_WIN }, (t) => {
  const { s, snap } = storeWithSnapshot(t);
  const blob = path.join(s.store, 'blobs', `${snap.entries[0].sha256}.gz`);
  fs.unlinkSync(blob);
  const mk = spawnSync('mkfifo', [blob]);
  if (mk.status !== 0) return t.skip('mkfifo is not available');
  const run = runHm(['backup', 'verify', '--json'], s);
  assert.equal(run.error, undefined, 'verify returned before the timeout');
  const report = JSON.parse(run.stdout);
  assert.equal(report.healthy, false);
  assert.equal(report.corruptBlobs.length, 1);
  assert.equal(report.corruptBlobs[0].transient, undefined, 'a FIFO is damage, not a read error');
});

test('verify reports a symlinked blob as corrupt and never follows it', { skip: IS_WIN }, (t) => {
  const { s, snap } = storeWithSnapshot(t);
  const blob = path.join(s.store, 'blobs', `${snap.entries[0].sha256}.gz`);
  const copy = path.join(s.root, 'copy.gz');
  fs.renameSync(blob, copy);
  fs.symlinkSync(copy, blob);
  const res = verifyBackupStore(s.opts);
  assert.equal(res.corruptBlobs.length, 1);
  assert.equal(res.corruptBlobs[0].transient, undefined);
});

// ── 4. A manifest from a newer schema stays active ─────────────────────────────────────────

test('verify --repair keeps a newer-schema manifest active, so prune stays blocked', (t) => {
  const { s, snap } = storeWithSnapshot(t);
  const manifest = path.join(s.store, 'snapshots', `${snap.id}.json`);
  const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  fs.writeFileSync(manifest, JSON.stringify({ ...parsed, schema: BACKUP_SCHEMA_VERSION + 1 }));
  const res = verifyBackupStore({ ...s.opts, repair: true });
  assert.equal(res.healthy, false);
  assert.equal(res.quarantined.length, 0, 'never quarantined');
  assert.equal(res.corruptManifests[0].transient, true);
  assert.equal(res.corruptManifests[0].unsupported, true);
  const cli = runHm(['backup', 'verify'], s);
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(cli.stderr, /written by a newer hm/);
  assert.doesNotMatch(cli.stderr, /fix their permissions/);
  assert.doesNotMatch(cli.stderr, /verify --repair/, 'do not suggest --repair for non-quarantinable manifests');
  assert.equal(JSON.parse(fs.readFileSync(manifest, 'utf8')).schema, BACKUP_SCHEMA_VERSION + 1, 'left in place');
  assert.equal(pruneBackupStore(s.opts).ok, false, 'GC stays blocked');

  fs.writeFileSync(manifest, JSON.stringify({ ...parsed, schema: 'x' }));
  const bad = verifyBackupStore({ ...s.opts, repair: true });
  assert.equal(bad.quarantined.length, 1, 'a malformed manifest is still quarantined');
});

test('verify --repair keeps a manifest too large to parse active', (t) => {
  const { s, snap } = storeWithSnapshot(t);
  const manifest = path.join(s.store, 'snapshots', `${snap.id}.json`);
  const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  fs.writeFileSync(manifest, JSON.stringify({ ...parsed, schema: BACKUP_SCHEMA_VERSION + 1, pad: 'x'.repeat(MAX_MANIFEST_BYTES) }));
  const res = verifyBackupStore({ ...s.opts, repair: true });
  assert.equal(res.healthy, false);
  assert.equal(res.quarantined.length, 0, 'never quarantined');
  assert.equal(res.corruptManifests[0].oversized, true);
  assert.equal(pruneBackupStore(s.opts).ok, false, 'GC stays blocked');
});

// ── 5. A foreign-owned log needs --force ───────────────────────────────────────────────────

test('hm log --clear refuses a log owned by another user unless --force', { skip: IS_WIN || IS_ROOT }, (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl');
  fs.writeFileSync(log, '{"a":1}\n', { mode: 0o600 });
  // The child sees a different uid, so the (single-link, regular) log reads as another user's file.
  const preload = path.join(s.root, 'foreign-uid.mjs');
  const uid = process.getuid();
  fs.writeFileSync(preload, `process.getuid = () => ${uid + 4242};\n`);
  const args = ['--import', preload];
  const refused = runHm(['log', '--clear', '--yes', '--json'], s, args);
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stdout + refused.stderr, /owned by another user/);
  assert.equal(fs.existsSync(log), true, 'nothing was deleted');
  const forced = runHm(['log', '--clear', '--yes', '--force', '--json'], s, args);
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(JSON.parse(forced.stdout).backupId, null);
  assert.equal(fs.existsSync(log), false);
});

// ── 6, 7. Windows PATH fix: linked config directory, cancel after the final read ───────────

function pathAdapter(values, onRead = () => {}) {
  const calls = { reads: 0, writes: [] };
  return {
    calls,
    readUserPath: async () => {
      onRead(calls.reads);
      return values[Math.min(calls.reads++, values.length - 1)];
    },
    writeUserPath: async (value, kind) => (calls.writes.push({ value, kind }), { ok: true }),
  };
}
const dupPlan = () => ({ kind: 'path-hygiene', status: 'planned', ok: true, hygieneKind: 'duplicates' });
const isDir = () => ({ isDirectory: () => true });

test('Windows User PATH cleanup refuses a linked config directory before it stages the record', { skip: IS_ROOT && 'root-owned links count as system layout' }, async (t) => {
  const s = sandbox(t);
  const real = path.join(s.root, 'elsewhere');
  fs.mkdirSync(real);
  const linked = path.join(s.root, 'linked-cfg');
  fs.symlinkSync(real, linked, IS_WIN ? 'junction' : 'dir');
  const adapter = pathAdapter([{ value: 'C:\\a;C:\\a', kind: 'String' }]);
  const res = await applyDoctorFix(dupPlan(), {
    platform: 'win32', winUserPathAdapter: adapter, configDir: linked, backupDir: path.join(s.root, 'store'), statFn: isDir, env: {},
  });
  assert.equal(res.status, 'failed');
  assert.match(res.error, /symlinked|non-directory/i);
  assert.deepEqual(adapter.calls.writes, []);
  assert.deepEqual(fs.readdirSync(real), [], 'no record was staged through the link');
});

test('Windows User PATH cleanup refuses a config directory under a linked parent and creates nothing', { skip: IS_ROOT && 'root-owned links count as system layout' }, async (t) => {
  const s = sandbox(t);
  const real = path.join(s.root, 'elsewhere');
  fs.mkdirSync(real);
  const linkedParent = path.join(s.root, 'linked-parent');
  fs.symlinkSync(real, linkedParent, IS_WIN ? 'junction' : 'dir');
  const adapter = pathAdapter([{ value: 'C:\\a;C:\\a', kind: 'String' }]);
  const res = await applyDoctorFix(dupPlan(), {
    platform: 'win32', winUserPathAdapter: adapter, configDir: path.join(linkedParent, 'cfg'), backupDir: path.join(s.root, 'store'), statFn: isDir, env: {},
  });
  assert.equal(res.status, 'failed');
  assert.match(res.error, /linked or non-directory/);
  assert.deepEqual(adapter.calls.writes, []);
  assert.deepEqual(fs.readdirSync(real), [], 'no directory was created through the link');
});

test('Windows User PATH cleanup stops on a cancel that lands during the final PATH read', async (t) => {
  const s = sandbox(t);
  const ctrl = new AbortController();
  const value = { value: 'C:\\a;C:\\a', kind: 'String' };
  const adapter = pathAdapter([value, value], (n) => n === 1 && ctrl.abort());
  const res = await applyDoctorFix(dupPlan(), {
    platform: 'win32', winUserPathAdapter: adapter, configDir: s.configDir, statFn: isDir, env: {}, signal: ctrl.signal,
  });
  assert.equal(adapter.calls.reads, 2, 'the final read ran');
  assert.equal(res.status, 'cancelled');
  assert.deepEqual(adapter.calls.writes, [], 'the registry is never written after a cancel');
});

// ── 8. A sync caller sees an async hold on the same store under another spelling ───────────

test('a sync backup does not wait on a store this process holds under another path spelling', async (t) => {
  const s = sandbox(t);
  fs.mkdirSync(s.store, { recursive: true });
  const aliasStore = path.join(s.configDir, 'BACKUPS'); // the same store on a case-insensitive filesystem
  if (!fs.existsSync(aliasStore)) return t.skip('the filesystem is case-sensitive');
  const file = path.join(s.homeDir, 'f.txt');
  fs.writeFileSync(file, 'x\n');
  let inner;
  const held = await tryWithBackupStoreLock({ ...s.opts, backupDir: s.store }, async () => {
    const started = Date.now();
    inner = createBackupSnapshot({ ...s.opts, backupDir: aliasStore, targets: [file], trigger: 'auto:test' });
    inner.elapsedMs = Date.now() - started;
    return { ok: true };
  });
  assert.equal(held.ok, true, held.error);
  assert.equal(inner.ok, false, 'the held lock is reported, not waited for');
  assert.ok(inner.elapsedMs < 5_000, `returned in ${inner.elapsedMs} ms, below the 10 s lock wait`);
});

// ── 9. An empty export plan stops before a second scan ─────────────────────────────────────

test('hm dotfiles export with nothing to export never runs the real export', async () => {
  const calls = [];
  const run = (dir, opts) => {
    calls.push(Boolean(opts.dryRun));
    return { ok: true, dryRun: Boolean(opts.dryRun), destDir: dir, exported: [], skipped: [], manifestPath: null };
  };
  const res = await exportWithBackup({ flags: new Set() }, '/tmp/export', false, run);
  assert.deepEqual(calls, [true], 'only the plan ran');
  assert.equal(res.ok, true);
  assert.equal(res.dryRun, false);
  assert.deepEqual(res.exported, []);
});

test('canonicalizeNonLinkPrefix resolves non-link prefixes and stops before any symlink or junction', async (t) => {
  const s = sandbox(t);
  const realDir = path.join(s.root, 'real-dir');
  fs.mkdirSync(realDir, { recursive: true });
  const linkDir = path.join(s.root, 'link-dir');
  fs.symlinkSync(realDir, linkDir, IS_WIN ? 'junction' : 'dir');
  const throughLink = path.join(linkDir, 'nested', 'file.txt');
  assert.equal(canonicalizeNonLinkPrefix(throughLink), throughLink);
  const upperReal = path.join(s.root, 'REAL-DIR');
  if (process.platform !== 'linux' && fs.existsSync(upperReal)) {
    assert.equal(
      canonicalizeNonLinkPrefix(path.join(upperReal, 'not-yet', 'file.txt')),
      path.join(realDir, 'not-yet', 'file.txt'),
      'case-insensitive real ancestor expands to stored casing while preserving missing suffix',
    );
  }
  await t.test('Windows 8.3 directory ancestor expands while preserving missing suffix', { skip: !IS_WIN }, (st) => {
    const longDir = path.join(s.root, 'long-directory-name-for-83-alias');
    fs.mkdirSync(longDir, { recursive: true });
    const script = `$ErrorActionPreference = 'Stop'
$fso = [Activator]::CreateInstance([Type]::GetTypeFromProgID('Scripting.FileSystemObject'))
'short=' + $fso.GetFolder($env:HM_LONG_DIR).ShortPath`;
    const shortDir = runTrustedPowerShell(script, { env: { HM_LONG_DIR: longDir } }).get('short') || '';
    if (!shortDir || shortDir === longDir || !fs.existsSync(shortDir)) {
      st.skip('volume does not provide a distinct 8.3 short name');
      return;
    }
    assert.equal(
      canonicalizeNonLinkPrefix(path.join(shortDir, 'not-yet', 'file.txt')),
      path.join(longDir, 'not-yet', 'file.txt'),
    );
  });
});

test('cli-matrix serializes log --clear, errors clear, and non-help backup cases', () => {
  assert.equal(isSerialMatrixCase({ command: 'log', category: 'options', args: ['log', '--clear', '--yes'] }), true);
  assert.equal(isSerialMatrixCase({ command: 'errors', category: 'options', args: ['errors', 'clear', '--yes'] }), true);
  assert.equal(isSerialMatrixCase({ command: 'backup', category: 'json', args: ['backup', 'list', '--json'] }), true);
  assert.equal(isSerialMatrixCase({ command: 'log', category: 'options', args: ['log', '--action', 'update'] }), false);
  assert.equal(isSerialMatrixCase({ command: 'errors', category: 'options', args: ['errors', '--json'] }), false);
  assert.equal(isSerialMatrixCase({ command: 'log', category: 'invalid', args: ['log', '--clear', '--limit', '5'] }), false);
  assert.equal(isSerialMatrixCase({ command: 'backup', category: 'help', args: ['backup', '--help'] }), false);
});
});

describe('backup-unified-policy-647', () => {
// Unified backup/dotfiles exclusion policy, shell profile discovery & redaction,
// configurable retention/cap, per-scope pre-op isolation, accurate total-store cap accounting,
// and CLI periodic auto-backup (Issue #647).



const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';
const DAY_MS = 86_400_000;

function writeFileEnsure(filePath, content) {
  return writeSharedFileEnsure(filePath, content);
}

function createSandbox(t, prefix = 'hm-647-') {
  const baseEnv = {
    PATH: process.env.PATH || '',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
    ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
    ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
    ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
  };
  return createSharedSandbox(t, { prefix, baseEnv });
}

function runHmSubprocess(args, sb, extraEnv = {}) {
  // Let the CLI decide whether to schedule a worker, including the disabled case.
  return runSharedHm(args, sb, { HM_NO_AUTO_BACKUP: undefined, ...extraEnv }, { cwd: sb.root });
}

async function runHm(args, sb, extraEnv = {}) {
  return runCliInProcess(args, {
    cwd: sb.root,
    env: withNoAutoBackup({ ...sb.env, ...extraEnv }),
  });
}

// ── 1. Unified exclusion policy parity (backup.js, dotfiles.js, auto-backup.js) ──

test('#647 policy parity: auth, state/history, cache, and synced skills exclusions match across backup and dotfiles', async (t) => {
  const sb = createSandbox(t, 'hm-647-parity-');

  const cases = [
    [path.join(sb.homeDir, '.claude', '.credentials.json'), 'protected-auth'],
    [path.join(sb.homeDir, '.codex', 'auth.json'), 'protected-auth'],
    [path.join(sb.homeDir, '.hermes', '.env'), 'protected-auth'],
    [path.join(sb.homeDir, '.hermes', '.env.local'), 'protected-auth'],
    [path.join(sb.homeDir, '.ssh', 'id_ed25519'), 'protected-auth'],
    [path.join(sb.homeDir, '.claude', 'history.jsonl'), 'sqlite-or-history'],
    [path.join(sb.homeDir, '.claude', 'transcript.jsonl'), 'sqlite-or-history'],
    [path.join(sb.homeDir, '.cursor', 'state.vscdb'), 'protected-auth'],
    [path.join(sb.homeDir, '.cursor', 'workspace.vscdb'), 'sqlite-or-history'],
    [path.join(sb.homeDir, '.cursor', 'state.vscdb.backup'), 'protected-auth'],
    [path.join(sb.homeDir, '.claude', 'sessions', 'sess-1.json'), 'sqlite-or-history'],
    [path.join(sb.homeDir, '.claude', 'cache', 'blob.json'), 'excluded-dir'],
    [path.join(sb.homeDir, '.claude', 'logs', 'debug.txt'), 'excluded-dir'],
    [path.join(sb.homeDir, '.claude', 'skills', 'synced', 'docx', 'wml.xsd'), 'excluded-dir'],
  ];

  for (const [p, expected] of cases) {
    assert.equal(classifyPolicyPathExclusion(p, { roots: [sb.homeDir, sb.configDir] }), expected, `policy for ${p}`);
    assert.equal(classifyDotfilePathExclusion(p), expected, `dotfiles for ${p}`);
  }
  assert.equal(isProtectedBackupAuthPath(path.join(sb.homeDir, '.hermes', '.env')), true);
  assert.equal(isBundledSyncedSkillsPath(path.join(sb.homeDir, '.claude', 'skills', 'synced', 'wml.xsd')), true);
  assert.equal(isBundledSyncedSkillsPath(path.join(sb.homeDir, '.claude', 'skills', 'my-skill', 'SKILL.md')), false);

  // Relative root scoping: a home dir under an ancestor named `cache/` or `logs/` must not exclude real configs.
  const nestedHome = path.join(sb.root, 'cache', 'logs', 'nested-home');
  const nestedSettings = path.join(nestedHome, '.claude', 'settings.json');
  assert.equal(classifyPolicyPathExclusion(nestedSettings, { roots: [nestedHome] }), null);

  // Live discovery skips state/history, cache, and ~/.claude/skills/synced in BOTH sync & async backup and dotfiles.
  writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{"theme":"dark"}\n');
  writeFileEnsure(path.join(sb.homeDir, '.claude', 'skills', 'my-skill', 'SKILL.md'), '# My Skill\n');
  writeFileEnsure(path.join(sb.homeDir, '.claude', 'skills', 'synced', 'ooxml', 'schema.xsd'), '<xs:schema/>\n');
  writeFileEnsure(path.join(sb.homeDir, '.claude', 'hooks', 'sessions', 's1.json'), '{}\n');
  writeFileEnsure(path.join(sb.homeDir, '.claude', 'hooks', 'cache', 'c1.json'), '{}\n');
  writeFileEnsure(path.join(sb.homeDir, '.claude', 'hooks', 'history.jsonl'), '{"a":1}\n');
  writeFileEnsure(path.join(sb.homeDir, '.claude', 'hooks', 'state.vscdb'), 'sqlite\n');

  const syncDisc = discoverBackupTargetsDetailed(sb.opts);
  const asyncDisc = await discoverBackupTargetsDetailedAsync(sb.opts);
  for (const [label, disc] of [['sync', syncDisc], ['async', asyncDisc]]) {
    const paths = new Set(disc.targets.map((x) => x.path));
    assert.ok(paths.has(path.join(sb.homeDir, '.claude', 'settings.json')), `${label}: keeps settings.json`);
    assert.ok(paths.has(path.join(sb.homeDir, '.claude', 'skills', 'my-skill', 'SKILL.md')), `${label}: keeps user skill`);
    assert.equal(paths.has(path.join(sb.homeDir, '.claude', 'skills', 'synced', 'ooxml', 'schema.xsd')), false, `${label}: excludes skills/synced`);
    assert.equal(paths.has(path.join(sb.homeDir, '.claude', 'hooks', 'history.jsonl')), false, `${label}: excludes .jsonl`);
    assert.equal(paths.has(path.join(sb.homeDir, '.claude', 'hooks', 'state.vscdb')), false, `${label}: excludes .vscdb`);
    assert.ok(disc.skipped.some((s) => s.path.endsWith(path.join('skills', 'synced')) && s.reason === 'excluded-dir'), `${label}: records synced skip`);
  }

  // Auto-backup treats skills/synced exclusion as designed (no partial backup warning).
  const autoRes = await runAutoBackup({ ...sb.opts, nowMs: Date.now() });
  assert.equal(autoRes.status, 'created');
  assert.equal(autoRes.warning, undefined, 'skills/synced exclusion must not emit partial-backup warning');

  const hostDots = discoverHostDotfiles(sb.opts);
  assert.ok(hostDots.entries.some((e) => e.repoKey === 'skills/claude/my-skill'));
  assert.equal(hostDots.entries.some((e) => e.repoKey.includes('synced')), false);
});

// ── 2. Unified target discovery parity (CODEX_HOME, claude_desktop_config, AGENTS.override, hermes/memories, OpenCode singular, symlinked skill dirs) ──

test('#647 target parity: dotfiles and backup share CODEX_HOME, claude_desktop_config, AGENTS.override, hermes/memories, OpenCode singular dirs, and safe symlinked skills', async (t) => {
  const sb = createSandbox(t, 'hm-647-targets-');
  const customCodex = path.join(sb.root, 'custom-codex');
  fs.mkdirSync(customCodex, { recursive: true });
  const opts = { ...sb.opts, codexHome: customCodex };

  const codexCfg = writeFileEnsure(path.join(customCodex, 'config.toml'), 'model = "gpt-5"\n');
  const codexOverride = writeFileEnsure(path.join(customCodex, 'AGENTS.override.md'), '# Override\n');
  const hermesMem = writeFileEnsure(path.join(sb.homeDir, '.hermes', 'memories', 'MEMORY.md'), '# Memory\n');
  const ocCmd = writeFileEnsure(path.join(sb.opts.xdgConfigHome, 'opencode', 'command', 'hello.md'), '# Cmd\n');
  const ocAgent = writeFileEnsure(path.join(sb.opts.xdgConfigHome, 'opencode', 'agent', 'helper.md'), '# Agent\n');
  const ocPlugin = writeFileEnsure(path.join(sb.opts.xdgConfigHome, 'opencode', 'plugin', 'p.js'), 'export default {};\n');

  const claudeDesktop =
    process.platform === 'win32'
      ? path.join(sb.opts.appData, 'Claude', 'claude_desktop_config.json')
      : process.platform === 'darwin'
        ? path.join(sb.homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
        : path.join(sb.opts.xdgConfigHome, 'Claude', 'claude_desktop_config.json');
  writeFileEnsure(claudeDesktop, '{"mcpServers":{}}\n');

  const backupDisc = discoverBackupTargetsDetailed(opts);
  const backupPaths = new Set(backupDisc.targets.map((x) => x.path));
  for (const p of [codexCfg, codexOverride, hermesMem, ocCmd, ocAgent, ocPlugin, claudeDesktop]) {
    assert.ok(backupPaths.has(p), `backup discovery must include ${p}`);
  }

  const hostDots = discoverHostDotfiles(opts);
  const dotKeys = new Set(hostDots.entries.map((e) => e.repoKey));
  for (const key of [
    'configs/codex/config.toml',
    'rules/codex/AGENTS.override.md',
    'rules/hermes/memories/MEMORY.md',
    'hooks/opencode/command/hello.md',
    'hooks/opencode/agent/helper.md',
    'hooks/opencode/plugin/p.js',
    'configs/claude/claude_desktop_config.json',
  ]) {
    assert.ok(dotKeys.has(key), `dotfiles discovery must include ${key}`);
  }

  // Symlinked skill directories in backup.js: safe in-root link is captured, outside-root & auth links are refused.
  const customSkillReal = path.join(sb.homeDir, 'my-skills', 'custom-linked');
  const customSkillFile = writeFileEnsure(path.join(customSkillReal, 'SKILL.md'), '# Linked Skill\n');
  const claudeSkillsDir = path.join(sb.homeDir, '.claude', 'skills');
  fs.mkdirSync(claudeSkillsDir, { recursive: true });
  const goodLink = path.join(claudeSkillsDir, 'custom-linked');
  const outsideSkill = path.join(sb.outsideDir, 'evil-skill');
  writeFileEnsure(path.join(outsideSkill, 'SKILL.md'), '# Outside\n');
  const evilLink = path.join(claudeSkillsDir, 'evil-linked');
  const sshDir = path.join(sb.homeDir, '.ssh');
  writeFileEnsure(path.join(sshDir, 'id_ed25519'), 'PRIVATE\n');
  const authLink = path.join(claudeSkillsDir, 'auth-linked');

  let symlinksOk = false;
  try {
    fs.symlinkSync(customSkillReal, goodLink, DIR_LINK_TYPE);
    fs.symlinkSync(outsideSkill, evilLink, DIR_LINK_TYPE);
    fs.symlinkSync(sshDir, authLink, DIR_LINK_TYPE);
    symlinksOk = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }

  if (symlinksOk) {
    for (const [label, disc] of [
      ['sync', discoverBackupTargetsDetailed(opts)],
      ['async', await discoverBackupTargetsDetailedAsync(opts)],
    ]) {
      const targetPaths = new Set(disc.targets.map((x) => x.path));
      assert.ok(targetPaths.has(goodLink), `${label}: symlinked skill entry captured`);
      assert.ok(targetPaths.has(customSkillFile), `${label}: safe in-root symlinked skill target file captured`);
      assert.equal(targetPaths.has(evilLink), false, `${label}: outside-root skill link refused`);
      assert.equal(targetPaths.has(authLink), false, `${label}: protected-auth skill link refused`);
      assert.ok(disc.skipped.some((s) => s.path === evilLink && s.reason === 'outside-root'), `${label}: outside-root recorded`);
      assert.ok(disc.skipped.some((s) => s.path === authLink && s.reason === 'protected-auth'), `${label}: protected-auth recorded`);
    }
  }
});

// ── 3. Shell startup profiles discovery, opt-out, and diff/--redact secret masking ──

test('#647 shell profiles: POSIX & Windows discovery, config opt-out, and diff/export secret masking', async (t) => {
  const sb = createSandbox(t, 'hm-647-shell-');

  // Pure cross-platform path generation checks for POSIX & Windows PowerShell 7+ / 5.1.
  const posixPaths = buildShellProfileTargetPaths({ homeDir: '/home/dev', xdgConfigHome: '/home/dev/.config', platform: 'linux' });
  for (const rel of ['.profile', '.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.zshenv', '.config/fish/config.fish']) {
    assert.ok(posixPaths.includes(`/home/dev/${rel}`), `POSIX shell discovery missing ${rel}`);
  }
  const winPaths = buildShellProfileTargetPaths({ homeDir: 'C:\\Users\\Dev', platform: 'win32' });
  assert.ok(winPaths.includes('C:\\Users\\Dev\\Documents\\PowerShell\\Microsoft.PowerShell_profile.ps1'));
  assert.ok(winPaths.includes('C:\\Users\\Dev\\Documents\\WindowsPowerShell\\Microsoft.PowerShell_profile.ps1'));

  // Create POSIX + fish + PowerShell profiles containing embedded secrets (not matching provider prefixes).
  const SECRET_POSIX = 'custom_opaque_posix_val_999111';
  const SECRET_FISH = 'custom_opaque_fish_val_888222';
  const SECRET_PS = 'custom_opaque_ps_val_777333';

  const zshrc = writeFileEnsure(
    path.join(sb.homeDir, '.zshrc'),
    `export PATH="$HOME/bin:$PATH"\nexport MY_CUSTOM_KEY="${SECRET_POSIX}"\n`
  );
  const fishCfg = writeFileEnsure(
    path.join(sb.homeDir, '.config', 'fish', 'config.fish'),
    `set -gx MY_SERVICE_TOKEN ${SECRET_FISH}\n`
  );
  const psProfile = writeFileEnsure(
    path.join(sb.homeDir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
    `$env:MY_APP_SECRET = "${SECRET_PS}"\n`
  );

  // Enabled by default: POSIX profiles discovered on POSIX, PowerShell profiles discovered on Windows.
  const discDefault = discoverBackupTargetsDetailed(sb.opts);
  const shellEntries = discDefault.targets.filter((x) => x.category === 'shell-profile');
  if (process.platform === 'win32') {
    assert.ok(shellEntries.some((x) => x.path === psProfile), 'PowerShell profile discovered on Windows');
  } else {
    assert.ok(shellEntries.some((x) => x.path === zshrc), '.zshrc discovered on POSIX');
    assert.ok(shellEntries.some((x) => x.path === fishCfg), 'fish config discovered on POSIX');
  }

  // Opt-out via config (`backup.includeShellProfiles: false`) disables shell profile discovery.
  saveConfigSafe({ backup: { includeShellProfiles: false } }, { configDir: sb.configDir });
  const discOptOut = discoverBackupTargetsDetailed(sb.opts);
  assert.equal(discOptOut.targets.some((x) => x.category === 'shell-profile'), false, 'opt-out excludes shell profiles');

  // Re-enable for snapshot + diff + redacted export tests.
  saveConfigSafe({ backup: { includeShellProfiles: true } }, { configDir: sb.configDir });
  const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets: [zshrc, fishCfg, psProfile] });
  assert.equal(snap.ok, true, snap.error);

  // Mutate live profiles and verify diff masks all 3 shell assignment formats.
  fs.writeFileSync(zshrc, `export PATH="$HOME/bin:$PATH"\nexport MY_CUSTOM_KEY="rotated_secret_aaa"\nexport EDITOR=nvim\n`);
  fs.writeFileSync(fishCfg, `set -gx MY_SERVICE_TOKEN rotated_fish_bbb\nset -gx EDITOR nvim\n`);
  fs.writeFileSync(psProfile, `$env:MY_APP_SECRET = "rotated_ps_ccc"\n$env:EDITOR = "nvim"\n`);

  const diffRes = diffBackupSnapshot(snap.snapshot.id, undefined, sb.opts);
  assert.equal(diffRes.ok, true, diffRes.error);
  const diffDump = JSON.stringify(diffRes.files);
  for (const secret of [SECRET_POSIX, SECRET_FISH, SECRET_PS, 'rotated_secret_aaa', 'rotated_fish_bbb', 'rotated_ps_ccc']) {
    assert.equal(diffDump.includes(secret), false, `diff must never expose ${secret}`);
  }
  assert.ok(diffDump.includes('[REDACTED]'), 'diff must contain redaction marker');

  // Verify BOTH sync and async `--redact` exports mask POSIX, fish, and PowerShell env secrets.
  for (const [label, expFn] of [['sync', exportBackupSnapshot], ['async', exportBackupSnapshotAsync]]) {
    const dest = path.join(sb.root, `redacted-export-${label}`);
    const exp = await expFn(snap.snapshot.id, dest, { ...sb.opts, redact: true });
    assert.equal(exp.ok, true, `${label}: ${exp.error}`);
    assert.equal(exp.exported.length, 3);
    for (const item of exp.exported) {
      const text = fs.readFileSync(item.exportedPath, 'utf8');
      for (const secret of [SECRET_POSIX, SECRET_FISH, SECRET_PS]) {
        assert.equal(text.includes(secret), false, `${label} export leaked ${secret} in ${item.exportedPath}`);
      }
      assert.ok(text.includes('[REDACTED]'), `${label} export should mask shell secret in ${item.exportedPath}`);
    }
  }
});

// ── 4. Configurable retention tiers & maxStoreBytes via `hm config`, per-scope pre-op isolation, total-store cap accounting ──

test('#647 config & retention: hm config backup-retention/cap/shell-profiles, parity gate, custom tiers, and per-scope pre-op isolation', async (t) => {
  const sb = createSandbox(t, 'hm-647-retention-');

  // Config defaults & normalization
  assert.deepEqual(normalizeConfig({}).backup, DEFAULT_BACKUP_CONFIG);
  assert.equal(parseBackupMaxStoreBytes('100mb'), 100 * 1024 * 1024);
  assert.equal(parseBackupMaxStoreBytes('1gb'), 1024 * 1024 * 1024);
  assert.equal(parseBackupMaxStoreBytes('default'), DEFAULT_MAX_STORE_BYTES);
  assert.equal(parseBackupMaxStoreBytes('100kb'), null); // below 1 MiB min
  assert.deepEqual(normalizeBackupConfig({ retention: { preOp: -5, daily: 9999 }, maxStoreBytes: 123 }).retention, DEFAULT_BACKUP_RETENTION);

  // Config surface parity gate stays 100% green on the live repo.
  const parity = checkConfigSurfaceParity(REPO_ROOT);
  assert.equal(parity.ok, true, `config surface parity failed:\n${parity.errors.join('\n')}`);

  // CLI `hm config` setters & `hm config show`
  for (const [args, check] of [
    [['config', 'backup-retention', 'preOp', '3', '--json'], (j) => j.value === 3 && j.backup.retention.preOp === 3],
    [['config', 'backup-retention', 'daily', '2', '--json'], (j) => j.value === 2 && j.backup.retention.daily === 2],
    [['config', 'backup-retention', 'weekly', '1', '--json'], (j) => j.value === 1 && j.backup.retention.weekly === 1],
    [['config', 'backup-retention', 'manual', '2', '--json'], (j) => j.value === 2 && j.backup.retention.manual === 2],
    [['config', 'backup-cap', '10mb', '--json'], (j) => j.value === 10 * 1024 * 1024],
    [['config', 'backup-shell-profiles', 'off', '--json'], (j) => j.value === false],
    [['config', 'backup.retention.preOp', '3', '--json'], (j) => j.value === 3],
  ]) {
    const r = await runHm(args, sb);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout);
    assert.equal(check(parsed), true, `unexpected output for ${args.join(' ')}: ${r.stdout}`);
  }
  const badCap = await runHm(['config', 'backup-cap', '500b'], sb);
  assert.equal(badCap.status, 2);

  const showRes = await runHm(['config', 'show'], sb);
  assert.equal(showRes.status, 0, showRes.stderr);
  assert.match(showRes.stdout, /backup:.*10 MiB.*preOp 3 \/ daily 2 \/ weekly 1 \/ manual 2.*shellProfiles off/);

  // Verify persisted config values drive pruneBackupStore without explicit opts.
  const persisted = loadConfigReadOnly({ configDir: sb.configDir });
  assert.equal(persisted.backup.retention.preOp, 3);
  assert.equal(persisted.backup.retention.daily, 2);
  assert.equal(persisted.backup.retention.weekly, 1);
  assert.equal(persisted.backup.retention.manual, 2);
  assert.equal(persisted.backup.maxStoreBytes, 10 * 1024 * 1024);

  const settingsA = writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{"a":0}\n');
  // Place test timestamps ahead of the earlier `hm config` pre-mutation snapshots so these are the newest in scope A.
  const now = Date.now() + 10 * DAY_MS;

  // Create 5 manual snapshots, 6 periodic snapshots across distinct weeks/days, and pre-op snapshots in TWO profiles sharing one store!
  const homeB = path.join(sb.root, 'home-b');
  const cfgB = path.join(sb.root, 'cfg-b');
  fs.mkdirSync(homeB, { recursive: true });
  fs.mkdirSync(cfgB, { recursive: true });
  const settingsB = writeFileEnsure(path.join(homeB, '.claude', 'settings.json'), '{"b":0}\n');
  const optsB = { ...sb.opts, homeDir: homeB, configDir: cfgB, backupDir: sb.backupDir };

  for (let i = 0; i < 4; i += 1) {
    fs.writeFileSync(settingsA, `{"manual":${i}}\n`);
    assert.equal(createBackupSnapshot({ ...sb.opts, targets: [settingsA], trigger: 'manual', nowMs: now - (50 + i) * DAY_MS, skipPrune: true }).ok, true);
  }
  for (let i = 0; i < 6; i += 1) {
    fs.writeFileSync(settingsA, `{"periodic":${i}}\n`);
    assert.equal(createBackupSnapshot({ ...sb.opts, targets: [settingsA], trigger: 'auto:periodic', nowMs: now - i * 8 * DAY_MS, skipPrune: true }).ok, true);
  }
  // 5 pre-op in profile A (configured preOp=3), 5 pre-op in profile B (default preOp=20, sharing sb.backupDir!).
  for (let i = 0; i < 5; i += 1) {
    fs.writeFileSync(settingsA, `{"preopA":${i}}\n`);
    assert.equal(createPreMutationBackup('update', [settingsA], { ...sb.opts, nowMs: now - i * 1000, skipPrune: true }).ok, true);
  }
  for (let i = 0; i < 5; i += 1) {
    fs.writeFileSync(settingsB, `{"preopB":${i}}\n`);
    assert.equal(createPreMutationBackup('update', [settingsB], { ...optsB, nowMs: now - 10_000 - i * 1000, skipPrune: true }).ok, true);
  }

  const pruneRes = pruneBackupStore({ ...sb.opts, includeManual: true });
  assert.equal(pruneRes.ok, true, pruneRes.error);
  const remaining = listBackupSnapshots(sb.opts).snapshots;

  assert.equal(remaining.filter((s) => s.trigger === 'manual').length, 2, 'manual tier honored from config (2)');
  assert.equal(remaining.filter((s) => s.trigger === 'auto:periodic').length, 3, 'daily(2)+weekly(1)=3 periodic tier honored from config');

  const scopeA = computeBackupScope(sb.opts);
  const scopeB = computeBackupScope(optsB);
  const preOps = remaining.filter((s) => s.trigger === 'auto:update');
  const preOpScopes = new Map();
  for (const s of preOps) preOpScopes.set(s.scope, (preOpScopes.get(s.scope) || 0) + 1);
  assert.equal(preOpScopes.size, 2, 'two profiles sharing one store keep distinct pre-op scopes');
  assert.equal(preOpScopes.get(scopeA), 3, 'profile A trims only its own pre-op snapshots to its configured tier (3)');
  assert.equal(preOpScopes.get(scopeB), 5, 'profile A prune must NOT apply its preOp=3 tier to profile B history (keeps all 5)');
});

test('#647 total-store cap accounting: pre-write check respects existing protected blobs (sync & async) while allowing deduplication and unpinned rotation', async (t) => {
  for (const [label, createFn] of [['sync', createBackupSnapshot], ['async', createBackupSnapshotAsync]]) {
    const sb = createSandbox(t, `hm-647-cap-${label}-`);
    const fileA = writeFileEnsure(path.join(sb.homeDir, '.claude', 'a.txt'), crypto.randomBytes(1200).toString('hex'));
    const fileB = writeFileEnsure(path.join(sb.homeDir, '.claude', 'b.txt'), crypto.randomBytes(1200).toString('hex'));
    const fileC = writeFileEnsure(path.join(sb.homeDir, '.claude', 'c.txt'), crypto.randomBytes(1200).toString('hex'));

    // 1. Seed a pinned/manual snapshot with fileA (compressed ~1.2 KiB).
    const first = await createFn({ ...sb.opts, trigger: 'manual', targets: [fileA] });
    assert.equal(first.ok, true, `${label}: ${first.error}`);
    assert.equal(setBackupSnapshotPinned(first.snapshot.id, true, sb.opts).ok, true);
    const blobASize = first.snapshotCompressedBytes;
    assert.ok(blobASize > 500, 'incompressible random blob should be > 500 bytes');

    // 2. Cap total store at blobASize + 400 bytes: fileB alone (~1.2 KiB) would fit in an empty store
    //    if cap were 1.6 KiB, so set cap = blobASize + 200 -> fileB alone WOULD exceed if <= blobBSize,
    //    better yet: make cap = Math.floor(blobASize * 1.5) so fileB alone < cap, but blobA + blobB > cap!
    const capBytes = Math.floor(blobASize * 1.5);
    assert.ok(capBytes > blobASize, 'cap is larger than one blob');

    // Writing fileB must fail with ESTORECAP because protected blobA + new blobB > capBytes!
    const blobsBefore = fs.readdirSync(path.join(getBackupStoreDir(sb.opts), 'blobs')).sort();
    const blocked = await createFn({ ...sb.opts, trigger: 'manual', targets: [fileB], maxStoreBytes: capBytes });
    assert.equal(blocked.ok, false, `${label}: must reject when protected blobs + new blob exceed maxStoreBytes`);
    assert.equal(blocked.code, 'ESTORECAP');
    const blobsAfter = fs.readdirSync(path.join(getBackupStoreDir(sb.opts), 'blobs')).sort();
    assert.deepEqual(blobsAfter, blobsBefore, `${label}: aborted snapshot must clean up staged blobs`);

    // 3. Deduplicating fileA (already in protected blobs) adds 0 new bytes and succeeds!
    const dedup = await createFn({ ...sb.opts, trigger: 'manual', targets: [fileA], maxStoreBytes: capBytes });
    assert.equal(dedup.ok, true, `${label}: deduplicating protected blob should succeed (${dedup.error})`);

    // 4. Unpinned/evictable snapshot rotation still works when total protected floor is 0.
    const sbRot = createSandbox(t, `hm-647-rot-${label}-`);
    const r1 = writeFileEnsure(path.join(sbRot.homeDir, '.claude', 'r1.txt'), crypto.randomBytes(1000).toString('hex'));
    const r2 = writeFileEnsure(path.join(sbRot.homeDir, '.claude', 'r2.txt'), crypto.randomBytes(1000).toString('hex'));
    const s1 = await createFn({ ...sbRot.opts, trigger: 'auto:update', targets: [r1], nowMs: Date.now() - 5000 });
    assert.equal(s1.ok, true);
    const rotCap = Math.floor(s1.snapshotCompressedBytes * 1.4);
    const s2 = await createFn({ ...sbRot.opts, trigger: 'auto:update', targets: [r2], maxStoreBytes: rotCap, nowMs: Date.now() });
    assert.equal(s2.ok, true, `${label}: unpinned store should rotate cleanly (${s2.error})`);
    const listed = listBackupSnapshots(sbRot.opts);
    assert.ok(listed.totalBlobBytes <= rotCap, `${label}: post-prune store bytes (${listed.totalBlobBytes}) <= cap (${rotCap})`);

    // 5. stopAtStoreCap respects protected floor cleanly.
    const cappedAuto = await createFn({ ...sb.opts, trigger: 'auto:periodic', targets: [fileC], maxStoreBytes: capBytes, stopAtStoreCap: true });
    assert.equal(cappedAuto.ok, true);
    assert.equal(cappedAuto.storeCapExhausted, true);
    assert.equal(cappedAuto.snapshot, null);
  }
});

// ── 5. CLI periodic auto-backup (`hm backup auto` + non-blocking CLI cooldown check) ──

test('#647 CLI auto-backup: `hm backup auto [--force] [--json]` honors autoBackupEnabled/autoBackupIntervalHours and JSON contract', async (t) => {
  const sb = createSandbox(t, 'hm-647-cli-auto-');
  const settings = writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{"v":1}\n');

  // 1. First run creates a periodic snapshot and satisfies backup JSON contract.
  const r1 = await runHm(['backup', 'auto', '--json'], sb);
  assert.equal(r1.status, 0, r1.stderr);
  const j1 = JSON.parse(r1.stdout);
  assert.equal(j1.ok, true);
  assert.equal(j1.status, 'created');
  assert.ok(j1.snapshotId);
  const contract1 = validateCliJsonPayload('backup', j1);
  assert.equal(contract1.ok, true, contract1.errors?.join('; '));
  assert.equal(getBackupSnapshot(j1.snapshotId, sb.opts).snapshot.trigger, 'auto:periodic');

  // 2. Immediate second run hits cooldown without creating a new snapshot.
  fs.writeFileSync(settings, '{"v":2}\n');
  const r2 = await runHm(['backup', 'auto', '--json'], sb);
  assert.equal(r2.status, 0, r2.stderr);
  const j2 = JSON.parse(r2.stdout);
  assert.equal(j2.status, 'cooldown');
  assert.equal(listBackupSnapshots(sb.opts).snapshots.length, 1);

  // 3. `--force` bypasses cooldown and captures the changed file (replacing the same-day periodic snapshot).
  const r3 = await runHm(['backup', 'auto', '--force', '--json'], sb);
  assert.equal(r3.status, 0, r3.stderr);
  const j3 = JSON.parse(r3.stdout);
  assert.equal(j3.status, 'created');
  assert.notEqual(j3.snapshotId, j1.snapshotId);
  assert.equal(listBackupSnapshots(sb.opts).snapshots[0].id, j3.snapshotId);

  // 4. `--force` when nothing changed returns `unchanged` (no duplicate snapshot).
  const r4 = await runHm(['backup', 'auto', '--force', '--json'], sb);
  assert.equal(r4.status, 0, r4.stderr);
  assert.equal(JSON.parse(r4.stdout).status, 'unchanged');
  assert.equal(listBackupSnapshots(sb.opts).snapshots[0].id, j3.snapshotId);

  // 5. `autoBackupEnabled: false` disables `hm backup auto` (even with `--force`).
  saveConfigSafe({ autoBackupEnabled: false }, { configDir: sb.configDir });
  const r5 = await runHm(['backup', 'auto', '--force', '--json'], sb);
  assert.equal(r5.status, 0, r5.stderr);
  assert.equal(JSON.parse(r5.stdout).status, 'disabled');
});

test('#1313 routine CLI tests never schedule a detached backup worker', async () => {
  const startup = { resolvedCmdName: 'status' };
  const config = { autoBackupEnabled: true };
  let spawns = 0;
  const run = (env) => maybeRunCliAutoBackup({ flags: new Set() }, startup, config, {
    env,
    spawnWorker: () => {
      spawns++;
      return true;
    },
  });

  for (const env of [
    { NODE_TEST_CONTEXT: 'child-v8' },
    { NODE_TEST_CONTEXT: 'child-v8', CI: 'false' },
    { HM_NO_AUTO_BACKUP: '1' },
    { HM_NO_AUTO_BACKUP: '1', CI: '0' },
  ]) {
    assert.equal((await run(env)).status, 'skipped');
  }
  assert.equal(spawns, 0);

  // Explicit worker tests use a clean environment without the test runner marker.
  assert.equal((await run({ CI: '0' })).status, 'scheduled');
  assert.equal(spawns, 1);
});

test('#647 CLI non-blocking cooldown check: triggers on eligible CLI command, honors cooldown/disabled/guards, and never hangs', async (t) => {
  const sb = createSandbox(t, 'hm-647-cli-hook-');
  const settings = writeFileEnsure(path.join(sb.homeDir, '.claude', 'settings.json'), '{"cliAuto":1}\n');
  saveConfigSafe({ autoBackupEnabled: true, autoBackupIntervalHours: 12 }, { configDir: sb.configDir });

  // Eligibility checks
  const baseStartup = {
    willLaunchTui: false,
    isReadOnlyInvocation: false,
    isMetaHelpOrVersion: false,
    isProjectDoctorFastPath: false,
    isMcpServerReadOnly: false,
    shouldSkipConfigLoad: false,
    isPureVersionFastPath: false,
    resolvedCmdName: 'status',
  };
  const cfgOn = { autoBackupEnabled: true, autoBackupIntervalHours: 12 };
  const ctxOk = { flags: new Set() };
  assert.equal(isEligibleForCliAutoBackup(ctxOk, baseStartup, cfgOn, {}), true);
  assert.equal(isEligibleForCliAutoBackup(ctxOk, { ...baseStartup, willLaunchTui: true }, cfgOn, {}), false);
  assert.equal(isEligibleForCliAutoBackup(ctxOk, { ...baseStartup, isReadOnlyInvocation: true }, cfgOn, {}), false);
  assert.equal(isEligibleForCliAutoBackup(ctxOk, { ...baseStartup, resolvedCmdName: 'backup' }, cfgOn, {}), false);
  assert.equal(isEligibleForCliAutoBackup({ flags: new Set(['--ci']) }, baseStartup, cfgOn, {}), false);
  assert.equal(isEligibleForCliAutoBackup(ctxOk, baseStartup, { autoBackupEnabled: false }, {}), false);
  assert.equal(isEligibleForCliAutoBackup(ctxOk, baseStartup, cfgOn, { HM_NO_AUTO_BACKUP: '1' }), false);
  assert.equal(isEligibleForCliAutoBackup(ctxOk, baseStartup, cfgOn, { CI: '1' }), false);
  assert.equal(isEligibleForCliAutoBackup(ctxOk, baseStartup, cfgOn, { CI: 'true' }), false);
  assert.equal(isEligibleForCliAutoBackup(ctxOk, baseStartup, cfgOn, { CI: '0' }), true);
  assert.equal(isEligibleForCliAutoBackup(ctxOk, baseStartup, cfgOn, { CI: 'false' }), true);

  // Due check + bounded budget handoff to detached worker when foreground scan stalls (proves non-blocking + finishes).
  assert.equal(isAutoBackupDue({ ...sb.opts, config: cfgOn }).due, true);
  const tStart = Date.now();
  let detachedHandoffCount = 0;
  const scheduled = await maybeRunCliAutoBackup(ctxOk, baseStartup, cfgOn, {
    ...sb.opts,
    env: {},
    budgetMs: 40,
    spawnWorker: () => {
      detachedHandoffCount += 1;
      return true;
    },
    runAutoBackupFn: ({ signal }) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ status: 'aborted' }), { once: true });
      }),
  });
  assert.equal(scheduled.status, 'scheduled');
  assert.equal(detachedHandoffCount, 1, 'timed-out foreground scan must hand off to detached worker');
  assert.ok(Date.now() - tStart < 1000, 'bounded timeout must return promptly');

  const abortedNoDetach = await maybeRunCliAutoBackup(ctxOk, baseStartup, cfgOn, {
    ...sb.opts,
    env: {},
    budgetMs: 30,
    allowDetached: false,
    runAutoBackupFn: ({ signal }) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ status: 'aborted' }), { once: true });
      }),
  });
  assert.equal(abortedNoDetach.status, 'aborted');

  // CLI cancellation (`ctx.signal`) aborts the periodic scan immediately and never spawns a detached worker.
  const cliAc = new AbortController();
  let spawnAfterCancel = 0;
  const cancelPromise = maybeRunCliAutoBackup({ flags: new Set(), signal: cliAc.signal }, baseStartup, cfgOn, {
    ...sb.opts,
    env: {},
    budgetMs: 500,
    spawnWorker: () => {
      spawnAfterCancel += 1;
      return true;
    },
    runAutoBackupFn: ({ signal }) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ status: 'aborted' }), { once: true });
      }),
  });
  setTimeout(() => cliAc.abort(), 15);
  const canceledRes = await cancelPromise;
  assert.equal(canceledRes.status, 'aborted');
  assert.equal(spawnAfterCancel, 0, 'CLI cancellation must never spawn a detached worker');

  // Detached worker retries briefly when the foreground process is still releasing the store lock.
  const prevNoAuto = process.env.HM_NO_AUTO_BACKUP;
  process.env.HM_NO_AUTO_BACKUP = '1';
  try {
    let lockCalls = 0;
    await runBackupAutoCommand(
      {
        flags: new Set(['--quiet']),
        positional: ['auto'],
        lockRetryMax: 3,
        lockRetryMs: 5,
        runAutoBackupFn: async () => {
          lockCalls += 1;
          return lockCalls < 3 ? { status: 'locked' } : { status: 'created', snapshotId: 'snap-retry' };
        },
      },
      { failUsage: () => assert.fail('unexpected usage fail'), reportError: () => assert.fail('unexpected error') }
    );
    assert.equal(lockCalls, 3, 'detached quiet worker must retry briefly when store lock is releasing');
  } finally {
    if (prevNoAuto === undefined) delete process.env.HM_NO_AUTO_BACKUP;
    else process.env.HM_NO_AUTO_BACKUP = prevNoAuto;
  }

  // End-to-end CLI invocation (`hm status --json`): triggers periodic auto-backup once, then respects cooldown.
  const cli1 = runHmSubprocess(['status', '--json'], sb);
  assert.equal(cli1.status, 0, cli1.stderr);
  assert.doesNotThrow(() => JSON.parse(cli1.stdout), 'stdout JSON must stay clean');
  // Poll briefly so the detached worker finishes writing the snapshot and auto-state.json before assertions.
  const autoStateFile = path.join(sb.backupDir, 'auto-state.json');
  const readPeriodicSnaps = (opts = sb.opts) => listBackupSnapshots(opts).snapshots.filter((s) => s.trigger === 'auto:periodic');
  await waitForCondition(
    () => fs.existsSync(autoStateFile) && readPeriodicSnaps().length > 0,
    { intervalMs: 10, timeoutMs: 8000, throwOnTimeout: false }
  );
  const snapsAfter1 = readPeriodicSnaps();
  assert.equal(snapsAfter1.length, 1, 'eligible CLI command should create periodic snapshot when due');

  // Mutate file and run `hm status --json` again inside cooldown -> wait for worker & verify no second snapshot.
  fs.writeFileSync(settings, '{"cliAuto":2}\n');
  const cli2 = runHmSubprocess(['status', '--json'], sb);
  assert.equal(cli2.status, 0, cli2.stderr);
  // Wait for any detached worker guard to settle, then also invoke `hm backup auto --json` directly to verify cooldown.
  const guardKey = [sb.backupDir, sb.configDir, sb.homeDir, sb.opts.xdgConfigHome, sb.opts.appData, sb.opts.localAppData, '', '', ''].join('\0');
  const guardPath = path.join(sb.cacheDir, 'locks', `hm-auto-worker-${crypto.createHash('sha256').update(guardKey).digest('hex').slice(0, 16)}.lock`);
  await waitForCondition(() => !fs.existsSync(guardPath), { intervalMs: 10, timeoutMs: 5000, throwOnTimeout: false });
  const directCooldown = await runHm(['backup', 'auto', '--json'], sb);
  assert.equal(directCooldown.status, 0, directCooldown.stderr);
  assert.equal(JSON.parse(directCooldown.stdout).status, 'cooldown');
  const snapsAfter2 = readPeriodicSnaps();
  assert.equal(snapsAfter2.length, 1, 'CLI cooldown check must skip during autoBackupIntervalHours');

  // When disabled (`autoBackupEnabled: false`), `hm status` creates zero periodic snapshots.
  const sbOff = createSandbox(t, 'hm-647-cli-off-');
  writeFileEnsure(path.join(sbOff.homeDir, '.claude', 'settings.json'), '{"off":1}\n');
  saveConfigSafe({ autoBackupEnabled: false }, { configDir: sbOff.configDir });
  const cliOff = runHmSubprocess(['status', '--json'], sbOff);
  assert.equal(cliOff.status, 0, cliOff.stderr);
  assert.equal(listBackupSnapshots(sbOff.opts).snapshots.length, 0);

  // Relative `HM_BACKUP_DIR` resolves against the caller's cwd before detached worker spawns with a neutral cwd.
  const sbRel = createSandbox(t, 'hm-647-cli-rel-');
  writeFileEnsure(path.join(sbRel.homeDir, '.claude', 'settings.json'), '{"rel":1}\n');
  saveConfigSafe({ autoBackupEnabled: true, autoBackupIntervalHours: 12 }, { configDir: sbRel.configDir });
  const relBackupDir = path.join(sbRel.root, 'rel-backups');
  const cliRel = runHmSubprocess(['status', '--json'], sbRel, { HM_BACKUP_DIR: './rel-backups' });
  assert.equal(cliRel.status, 0, cliRel.stderr);
  const relStateFile = path.join(relBackupDir, 'auto-state.json');
  await waitForCondition(
    () => fs.existsSync(relStateFile) && readPeriodicSnaps({ ...sbRel.opts, backupDir: relBackupDir }).length > 0,
    { intervalMs: 10, timeoutMs: 8000, throwOnTimeout: false }
  );
  const relSnaps = readPeriodicSnaps({ ...sbRel.opts, backupDir: relBackupDir });
  assert.equal(relSnaps.length, 1, 'detached worker must still write into caller-relative HM_BACKUP_DIR');
  const relGuardKey = [relBackupDir, sbRel.configDir, sbRel.homeDir, sbRel.opts.xdgConfigHome, sbRel.opts.appData, sbRel.opts.localAppData, '', '', ''].join('\0');
  const relGuardPath = path.join(sbRel.cacheDir, 'locks', `hm-auto-worker-${crypto.createHash('sha256').update(relGuardKey).digest('hex').slice(0, 16)}.lock`);
  await waitForCondition(() => !fs.existsSync(relGuardPath), { intervalMs: 10, timeoutMs: 5000, throwOnTimeout: false });
});

test('#647 review hardening: dotfiles excludes activity.jsonl, linked skills root watches realTarget, OneDrive PowerShell paths & partial backup patches', async (t) => {
  const sb = createSandbox(t, 'hm-647-review-');

  // 1. Dotfiles still excludes activity.jsonl / errors.jsonl even though backup allows hm's own log clear backup.
  assert.equal(classifyDotfilePathExclusion(path.join(sb.homeDir, '.claude', 'skills', 's', 'activity.jsonl')), 'sqlite-or-history');
  assert.equal(classifyDotfilePathExclusion(path.join(sb.homeDir, '.claude', 'skills', 's', 'errors.jsonl')), 'sqlite-or-history');

  // 2. Redirected OneDrive/Documents PowerShell profile path is included in shell profile discovery.
  const winOneDrive = buildShellProfileTargetPaths({
    homeDir: 'C:\\Users\\Dev',
    oneDriveDir: 'C:\\Users\\Dev\\OneDrive',
    platform: 'win32',
  });
  assert.ok(winOneDrive.includes('C:\\Users\\Dev\\OneDrive\\Documents\\PowerShell\\Microsoft.PowerShell_profile.ps1'));
  assert.ok(winOneDrive.includes('C:\\Users\\Dev\\OneDrive\\Documents\\WindowsPowerShell\\Microsoft.PowerShell_profile.ps1'));

  // 3. Linked skills root emits its physical target to `onCandidate` so auto-backup detects new sibling skills.
  const realSkillsDir = path.join(sb.homeDir, 'dotfiles-skills');
  writeFileEnsure(path.join(realSkillsDir, 's1', 'SKILL.md'), '# s1\n');
  const linkedSkillsRoot = path.join(sb.homeDir, '.claude', 'skills');
  fs.mkdirSync(path.dirname(linkedSkillsRoot), { recursive: true });
  let symlinksOk = false;
  try {
    fs.symlinkSync(realSkillsDir, linkedSkillsRoot, DIR_LINK_TYPE);
    symlinksOk = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
  if (symlinksOk) {
    const seenCandidates = new Set();
    await discoverBackupTargetsDetailedAsync({
      ...sb.opts,
      onCandidate: (p) => seenCandidates.add(p),
    });
    assert.ok(seenCandidates.has(fs.realpathSync(realSkillsDir)), 'linked skills root realTarget must be watched by onCandidate');
  }

  // 4. Partial backup config patch preserves sibling fields under locked merge.
  saveConfigSafe({ backup: { maxStoreBytes: 120 * 1024 * 1024 } }, { configDir: sb.configDir });
  saveConfigSafe({ backup: { includeShellProfiles: false } }, { configDir: sb.configDir });
  const merged = loadConfigReadOnly({ configDir: sb.configDir });
  assert.equal(merged.backup.maxStoreBytes, 120 * 1024 * 1024);
  assert.equal(merged.backup.includeShellProfiles, false);

  // 5. Prototype property names (`constructor`, `toString`) are rejected cleanly as unknown retention tiers.
  const protoTier = await runHm(['config', 'backup-retention', 'constructor', '3'], sb);
  assert.equal(protoTier.status, 2);
  assert.match(protoTier.stderr, /Unknown backup retention tier/i);

  // 6. Read-only `hm update --json` without `--apply` is excluded from CLI periodic auto-backup.
  const updateStartup = {
    willLaunchTui: false,
    isReadOnlyInvocation: false,
    isMetaHelpOrVersion: false,
    isProjectDoctorFastPath: false,
    isMcpServerReadOnly: false,
    shouldSkipConfigLoad: false,
    isPureVersionFastPath: false,
    resolvedCmdName: 'update',
  };
  assert.equal(isEligibleForCliAutoBackup({ flags: new Set(['--json']) }, updateStartup, { autoBackupEnabled: true }, {}), false);
  assert.equal(isEligibleForCliAutoBackup({ flags: new Set(['--json', '--apply']) }, updateStartup, { autoBackupEnabled: true }, {}), true);

  // 7. Live diff honors the snapshot's recorded `includeShellProfiles` policy (no false added `.bashrc` after opt-in).
  const sbDiff = createSandbox(t, 'hm-647-diff-shell-');
  writeFileEnsure(path.join(sbDiff.homeDir, '.claude', 'settings.json'), '{"v":1}\n');
  writeFileEnsure(path.join(sbDiff.homeDir, '.bashrc'), 'export PATH="$HOME/bin:$PATH"\n');
  saveConfigSafe({ backup: { includeShellProfiles: false } }, { configDir: sbDiff.configDir });
  const snapNoShell = createBackupSnapshot({ ...sbDiff.opts, trigger: 'manual' });
  assert.equal(snapNoShell.ok, true, snapNoShell.error);
  saveConfigSafe({ backup: { includeShellProfiles: true } }, { configDir: sbDiff.configDir });
  const diffAfterOptIn = diffBackupSnapshot(snapNoShell.snapshot.id, undefined, sbDiff.opts);
  assert.equal(diffAfterOptIn.ok, true, diffAfterOptIn.error);
  assert.equal(diffAfterOptIn.files.some((f) => f.path.endsWith('.bashrc')), false, 'pre-existing .bashrc must not show as added when snapshot excluded shell profiles');

  // 8. Symlinked skill directory target NEVER enters `capturedDirs` (never authorized for `--exact` deletion).
  if (symlinksOk) {
    const sbExact = createSandbox(t, 'hm-647-exact-link-');
    const docsTools = path.join(sbExact.homeDir, 'Documents', 'tools');
    writeFileEnsure(path.join(docsTools, 'SKILL.md'), '# Tool\n');
    const skillLink = path.join(sbExact.homeDir, '.claude', 'skills', 'tools');
    fs.mkdirSync(path.dirname(skillLink), { recursive: true });
    fs.symlinkSync(docsTools, skillLink, DIR_LINK_TYPE);
    for (const [label, fn] of [['sync', createBackupSnapshot], ['async', createBackupSnapshotAsync]]) {
      const snap = await fn({ ...sbExact.opts, trigger: 'manual' });
      assert.equal(snap.ok, true, `${label}: ${snap.error}`);
      const capturedDirs = snap.snapshot.capturedDirs || [];
      assert.equal(capturedDirs.includes(fs.realpathSync(docsTools)), false, `${label}: symlink target must never appear in capturedDirs`);
    }
  }
});

test('#647 round-3 hardening: corrupt config fails closed, root-relative restore, PS -LiteralPath redaction, empty-home dotfile receipts, oversized sidecars, signature invalidation, exact skill coverage, and OneDrive diff scope', async (t) => {
  // 1. Corrupt config.json refuses prune (sync & async) and fails closed on shell profiles during capture.
  const sbCorrupt = createSandbox(t, 'hm-647-corrupt-cfg-');
  const settingsC = writeFileEnsure(path.join(sbCorrupt.homeDir, '.claude', 'settings.json'), '{"c":1}\n');
  writeFileEnsure(path.join(sbCorrupt.homeDir, '.bashrc'), 'export PATH="$HOME/bin:$PATH"\n');
  for (let i = 0; i < 25; i += 1) {
    fs.writeFileSync(settingsC, `{"c":${i}}\n`);
    assert.equal(createPreMutationBackup('update', [settingsC], { ...sbCorrupt.opts, nowMs: Date.now() + i * 1000, skipPrune: true }).ok, true);
  }
  fs.writeFileSync(path.join(sbCorrupt.configDir, 'config.json'), '{broken json', 'utf8');
  const pruneSyncRefused = pruneBackupStore(sbCorrupt.opts);
  assert.equal(pruneSyncRefused.ok, false);
  assert.equal(pruneSyncRefused.code, 'ECONFIG');
  const pruneAsyncRefused = await pruneBackupStoreAsync(sbCorrupt.opts);
  assert.equal(pruneAsyncRefused.ok, false);
  assert.equal(pruneAsyncRefused.code, 'ECONFIG');
  assert.equal(listBackupSnapshots(sbCorrupt.opts).snapshots.length, 25, 'unreadable config must preserve all 25 snapshots');
  const discCorrupt = discoverBackupTargetsDetailed(sbCorrupt.opts);
  assert.equal(discCorrupt.targets.some((x) => x.path.endsWith('.bashrc')), false, 'unreadable config must fail closed on shell profiles');

  // 2. Root-relative exclusions match between capture, eligibility, and restore when an ancestor above homeDir is named `backups`.
  const rootParent = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-647-ancestor-'));
  t.after(() => rmTemp(rootParent));
  const homeUnderBackups = path.join(rootParent, 'backups', 'home');
  const cfgUnderBackups = path.join(homeUnderBackups, '.config', 'harness-mgr');
  const storeUnderBackups = path.join(rootParent, 'store');
  fs.mkdirSync(cfgUnderBackups, { recursive: true });
  const optsAnc = { homeDir: homeUnderBackups, configDir: cfgUnderBackups, backupDir: storeUnderBackups };
  const ancSettings = writeFileEnsure(path.join(homeUnderBackups, '.claude', 'settings.json'), '{"v":1}\n');
  assert.equal(classifyBackupTargetEligibility(ancSettings, optsAnc).eligible, true, 'eligibility accepts file under /.../backups/home');
  const ancSnap = createBackupSnapshot({ ...optsAnc, trigger: 'manual' });
  assert.equal(ancSnap.ok, true, ancSnap.error);
  assert.ok(ancSnap.snapshot.entries.some((e) => e.path === ancSettings));
  fs.writeFileSync(ancSettings, '{"v":2}\n');
  const ancRestore = restoreBackupSnapshot(ancSnap.snapshot.id, { ...optsAnc, targetPath: ancSettings, dryRun: false });
  assert.equal(ancRestore.ok, true, ancRestore.error);
  assert.equal(fs.readFileSync(ancSettings, 'utf8'), '{"v":1}\n');

  // 3. PowerShell `Set-Item -LiteralPath Env:... -Value ...`, reversed `-Value ...`, and colon-bound `-Value:... -Path:...` are masked in exported bytes (sync & async).
  const synthTokenA = `tok-lit-${crypto.randomBytes(6).toString('hex')}`;
  const synthTokenB = `tok-rev-${crypto.randomBytes(6).toString('hex')}`;
  const synthTokenC = `tok-colon-${crypto.randomBytes(6).toString('hex')}`;
  const synthTokenD = `tok-colon2-${crypto.randomBytes(6).toString('hex')}`;
  const psScript = [
    `Set-Item -LiteralPath Env:MY_SERVICE_TOKEN -Value '${synthTokenA}'`,
    `New-Item -Value "${synthTokenB}" -LiteralPath 'Env:\\MY_API_KEY' -Force`,
    `Set-Item -Value:${synthTokenC} -Path Env:API_TOKEN`,
    `Set-Item -LiteralPath:Env:MY_SECRET -Value:${synthTokenD}`,
    'Write-Host "safe-line"',
  ].join('\n') + '\n';
  const maskedPs = maskShellSecrets(psScript);
  assert.equal(maskedPs.includes(synthTokenA), false);
  assert.equal(maskedPs.includes(synthTokenB), false);
  assert.equal(maskedPs.includes(synthTokenC), false);
  assert.equal(maskedPs.includes(synthTokenD), false);
  assert.match(maskedPs, /\[REDACTED\]/);

  const sbPs = createSandbox(t, 'hm-647-ps-redact-');
  const psProfile = writeFileEnsure(path.join(sbPs.homeDir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'), psScript);
  const psSnap = createBackupSnapshot({ ...sbPs.opts, targets: [psProfile], trigger: 'manual' });
  assert.equal(psSnap.ok, true, psSnap.error);
  for (const [label, expFn] of [['sync', exportBackupSnapshot], ['async', exportBackupSnapshotAsync]]) {
    const outDir = path.join(sbPs.root, `export-${label}`);
    const exp = await expFn(psSnap.snapshot.id, outDir, { ...sbPs.opts, redact: true });
    assert.equal(exp.ok, true, `${label}: ${exp.error}`);
    assert.equal(exp.exported.length, 1);
    const bytes = fs.readFileSync(exp.exported[0].exportedPath, 'utf8');
    assert.equal(bytes.includes(synthTokenA), false, `${label}: exported bytes must not leak -LiteralPath token`);
    assert.equal(bytes.includes(synthTokenB), false, `${label}: exported bytes must not leak reversed -Value token`);
    assert.equal(bytes.includes(synthTokenC), false, `${label}: exported bytes must not leak colon-bound -Value: token`);
    assert.equal(bytes.includes(synthTokenD), false, `${label}: exported bytes must not leak colon-bound -LiteralPath: token`);
    assert.match(bytes, /\[REDACTED\]/, `${label}: exported bytes must contain [REDACTED]`);
    assert.match(bytes, /safe-line/);
  }

  // 4. Empty-home `linkDotfiles` + external CODEX_HOME accepts creation receipts for new targets AND undo removes them cleanly.
  const sbLink = createSandbox(t, 'hm-647-link-empty-');
  const extCodex = path.join(sbLink.root, 'external-codex');
  fs.mkdirSync(extCodex, { recursive: true });
  const repoDir = path.join(sbLink.root, 'dotfiles-repo');
  writeFileEnsure(path.join(repoDir, 'rules', 'codex', 'AGENTS.override.md'), '# Override\n');
  writeFileEnsure(path.join(repoDir, 'configs', 'claude', 'settings.local.json'), '{"local":true}\n');
  writeFileEnsure(path.join(repoDir, 'rules', 'hermes', 'memories', 'SOUL.md'), '# Memory Soul\n');
  writeFileEnsure(path.join(repoDir, 'configs', 'opencode', 'cli.json'), '{"cli":true}\n');
  writeFileEnsure(path.join(repoDir, 'hooks', 'opencode', 'command', 'check.md'), '# Cmd\n');
  const linkOpts = { ...sbLink.opts, codexHome: extCodex, copyFallback: true };
  const linkRes = linkDotfiles(repoDir, linkOpts);
  assert.equal(linkRes.ok, true, `linkDotfiles into empty home failed: ${JSON.stringify(linkRes.errors || linkRes.error)}`);
  const linkedOverride = path.join(extCodex, 'AGENTS.override.md');
  const linkedLocal = path.join(sbLink.homeDir, '.claude', 'settings.local.json');
  assert.equal(fs.existsSync(linkedOverride), true, 'external CODEX_HOME AGENTS.override.md should be linked');
  assert.equal(fs.existsSync(linkedLocal), true, '.claude/settings.local.json should be linked');
  assert.ok(linkRes.backupSnapshotId, 'linkDotfiles should record pre-mutation snapshot with creation receipts');
  const undoRes = restoreBackupSnapshot(linkRes.backupSnapshotId, { ...linkOpts, dryRun: false });
  assert.equal(undoRes.ok, true, `undo of empty-home link failed: ${undoRes.error}`);
  assert.equal(fs.existsSync(linkedOverride), false, 'undo must remove newly created external CODEX_HOME AGENTS.override.md');
  assert.equal(fs.existsSync(linkedLocal), false, 'undo must remove newly created .claude/settings.local.json');

  // 5. Oversized malformed sidecar alone exceeding maxStoreBytes must NOT evict healthy snapshots (sync & async).
  for (const [label, pruneFn] of [['sync', pruneBackupStore], ['async', pruneBackupStoreAsync]]) {
    const sbSide = createSandbox(t, `hm-647-sidecar-${label}-`);
    const f = writeFileEnsure(path.join(sbSide.homeDir, '.claude', 'settings.json'), '{"s":0}\n');
    for (let i = 0; i < 4; i += 1) {
      fs.writeFileSync(f, `{"s":${i}}\n`);
      assert.equal(createPreMutationBackup('update', [f], { ...sbSide.opts, nowMs: Date.now() + i * 1000, skipPrune: true }).ok, true);
    }
    const malformedSidecar = path.join(sbSide.backupDir, 'skill-sync-manifest-bad.json');
    fs.writeFileSync(malformedSidecar, `{${'x'.repeat(20_000)}`, 'utf8');
    const res = await pruneFn({ ...sbSide.opts, maxStoreBytes: 5_000 });
    assert.equal(res.ok, true, `${label}: ${res.error}`);
    assert.equal(res.prunedSnapshots.length, 0, `${label}: healthy snapshots must survive when unowned sidecar alone exceeds cap`);
    assert.ok(res.unreclaimableSidecarBytes >= 20_000, `${label}: must report unreclaimableSidecarBytes`);
    assert.match(res.warning || '', /unreclaimable sidecar/i);
  }

  // 6. Pre-upgrade auto-state.json (missing policyVersion) invalidates cached signature so a shell-profile-only edit is captured.
  const sbUpg = createSandbox(t, 'hm-647-sig-upg-');
  writeFileEnsure(path.join(sbUpg.homeDir, '.claude', 'settings.json'), '{"u":1}\n');
  saveConfigSafe({ autoBackupEnabled: true, autoBackupIntervalHours: 24, backup: { includeShellProfiles: true } }, { configDir: sbUpg.configDir });
  const r1 = await runAutoBackup({ ...sbUpg.opts, nowMs: 1_800_000_000_000 });
  assert.equal(r1.status, 'created');
  const statePath = path.join(sbUpg.backupDir, 'auto-state.json');
  const rawState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  for (const sc of Object.values(rawState.scopes)) delete sc.policyVersion;
  fs.writeFileSync(statePath, JSON.stringify(rawState));
  const watchedProfile =
    process.platform === 'win32'
      ? path.join(sbUpg.homeDir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1')
      : path.join(sbUpg.homeDir, '.bashrc');
  writeFileEnsure(watchedProfile, process.platform === 'win32' ? '$env:HM_UPGRADE_TEST = "1"\n' : 'export HM_UPGRADE_TEST=1\n');
  const r2 = await runAutoBackup({ ...sbUpg.opts, force: true, nowMs: 1_800_000_005_000 });
  assert.equal(r2.status, 'created', 'legacy auto-state without policyVersion must rescan and detect newly added shell profile');

  // 7. Arbitrary `.claude/hooks/activity.jsonl` is excluded (`sqlite-or-history`), while `<configDir>/activity.jsonl` is allowed.
  const sbJournal = createSandbox(t, 'hm-647-journal-');
  const hookActivity = writeFileEnsure(path.join(sbJournal.homeDir, '.claude', 'hooks', 'activity.jsonl'), '{"msg":"private"}\n');
  const hmActivity = writeFileEnsure(path.join(sbJournal.configDir, 'activity.jsonl'), '{"action":"config"}\n');
  assert.equal(classifyBackupTargetEligibility(hookActivity, sbJournal.opts).eligible, false);
  assert.equal(classifyBackupTargetEligibility(hookActivity, sbJournal.opts).reason, 'sqlite-or-history');
  assert.equal(classifyBackupTargetEligibility(hmActivity, sbJournal.opts).eligible, true);

  // 8. Redirected Windows profile roots (`oneDriveDir`, `documentsDir`) are recorded in discoveryScope and validated for live diff.
  const sbWinScope = createSandbox(t, 'hm-647-onedrive-scope-');
  const fakeOneDrive = path.join(sbWinScope.homeDir, 'OneDrive');
  const fakeDocs = path.join(sbWinScope.homeDir, 'CustomDocs');
  fs.mkdirSync(fakeOneDrive, { recursive: true });
  fs.mkdirSync(fakeDocs, { recursive: true });
  writeFileEnsure(path.join(sbWinScope.homeDir, '.claude', 'settings.json'), '{"w":1}\n');
  const winScopeSnap = createBackupSnapshot({ ...sbWinScope.opts, oneDriveDir: fakeOneDrive, documentsDir: fakeDocs, trigger: 'manual' });
  assert.equal(winScopeSnap.ok, true, winScopeSnap.error);
  assert.equal(winScopeSnap.snapshot.discoveryScope?.oneDriveDir, fakeOneDrive);
  assert.equal(winScopeSnap.snapshot.discoveryScope?.documentsDir, fakeDocs);
  const outsideOneDrive = path.join(sbWinScope.root, 'outside-onedrive');
  const recDisallowed = reconcileDiffDiscoveryScope(
    { discoveryScope: { homeDir: sbWinScope.homeDir, oneDriveDir: outsideOneDrive } },
    sbWinScope.opts,
    (candidate) => candidate === sbWinScope.homeDir
  );
  assert.equal(recDisallowed.discoverOpts.oneDriveDir, null, 'disallowed oneDriveDir must be nulled out');
  assert.equal(recDisallowed.refusedRoots.some((r) => r.path === outsideOneDrive), true);

  // 9. Skill reached via symlink FIRST (`.agents/skills/shared`) and directly SECOND (`.claude/skills/shared`) keeps exact-restore coverage.
  const sbExactDirect = createSandbox(t, 'hm-647-exact-direct-');
  const directSkill = path.join(sbExactDirect.homeDir, '.claude', 'skills', 'shared-tool');
  const directSkillFile = writeFileEnsure(path.join(directSkill, 'SKILL.md'), '# Shared\n');
  const agentSkillLink = path.join(sbExactDirect.homeDir, '.agents', 'skills', 'shared-tool');
  fs.mkdirSync(path.dirname(agentSkillLink), { recursive: true });
  let linkDirectOk = false;
  try {
    fs.symlinkSync(directSkill, agentSkillLink, DIR_LINK_TYPE);
    linkDirectOk = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
  if (linkDirectOk) {
    for (const [label, fn] of [['sync', createBackupSnapshot], ['async', createBackupSnapshotAsync]]) {
      const snap = await fn({ ...sbExactDirect.opts, trigger: 'manual' });
      assert.equal(snap.ok, true, `${label}: ${snap.error}`);
      const capturedDirs = snap.snapshot.capturedDirs || [];
      assert.equal(capturedDirs.includes(directSkill), true, `${label}: directly watched skill must stay in capturedDirs even after symlink visit`);
      assert.ok(snap.snapshot.entries.some((e) => e.path === directSkillFile));
    }
  }
});

test('#647 round-2 review fixes: PS CRLF continuation & New-Item -Name masking, detached lock retry, usage read-only, unreadable-config floor, redirected PS scope, codex skills/synced, WSL probe exclusions, and UTF-16 PS profiles', async (t) => {
  // 1 & 2. PowerShell CRLF backtick continuations and `New-Item -Path Env: -Name ... -Value ...` (all orders) mask exported bytes.
  const tokCrlf = `tok-crlf-${crypto.randomBytes(6).toString('hex')}`;
  const tokNew1 = `tok-new1-${crypto.randomBytes(6).toString('hex')}`;
  const tokNew2 = `tok-new2-${crypto.randomBytes(6).toString('hex')}`;
  const tokNew3 = `tok-new3-${crypto.randomBytes(6).toString('hex')}`;
  const psCrlfScript = [
    `Set-Item -Value '${tokCrlf}' \``,
    '  -Path Env:MY_SERVICE_TOKEN',
    `New-Item -Path Env: -Name MY_API_TOKEN -Value '${tokNew1}' -Force`,
    `New-Item -Value "${tokNew2}" -Name 'MY_SECRET_KEY' -Path 'Env:\\'`,
    `New-Item -ItemType File -Path:Env: -Name:MY_AUTH_TOKEN -Value:${tokNew3}`,
    'Write-Host "safe-ps"',
  ].join('\r\n') + '\r\n';
  const masked = maskShellSecrets(psCrlfScript);
  for (const tok of [tokCrlf, tokNew1, tokNew2, tokNew3]) {
    assert.equal(masked.includes(tok), false, `maskShellSecrets must hide ${tok}`);
  }
  const sbPs = createSandbox(t, 'hm-647-r2-ps-');
  const psFile = writeFileEnsure(path.join(sbPs.homeDir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'), psCrlfScript);
  const psSnap = createBackupSnapshot({ ...sbPs.opts, targets: [psFile], trigger: 'manual' });
  assert.equal(psSnap.ok, true, psSnap.error);
  for (const [label, expFn] of [['sync', exportBackupSnapshot], ['async', exportBackupSnapshotAsync]]) {
    const dest = path.join(sbPs.root, `exp-${label}`);
    const exp = await expFn(psSnap.snapshot.id, dest, { ...sbPs.opts, redact: true });
    assert.equal(exp.ok, true, `${label}: ${exp.error}`);
    const bytes = fs.readFileSync(exp.exported[0].exportedPath, 'utf8');
    for (const tok of [tokCrlf, tokNew1, tokNew2, tokNew3]) {
      assert.equal(bytes.includes(tok), false, `${label}: exported bytes must not leak ${tok}`);
    }
    assert.match(bytes, /\[REDACTED\]/);
    assert.match(bytes, /safe-ps/);
  }

  // 3. Detached worker stays alive across a mocked initial `locked` result (retry timer stays referenced).
  const retryProbe = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { runBackupAutoCommand } from './src/cli/backup-auto.js';
       let calls = 0;
       process.on('exit', () => console.log(JSON.stringify({ calls })));
       await runBackupAutoCommand(
         { flags: new Set(['--quiet']), positional: ['auto'], lockRetryMax: 2, lockRetryMs: 20, runAutoBackupFn: async () => ({ status: ++calls === 1 ? 'locked' : 'created' }) },
         { failUsage: () => {}, reportError: () => {} }
       );`,
    ],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, HM_NO_AUTO_BACKUP: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    }
  );
  assert.equal(retryProbe.status, 0, retryProbe.stderr);
  assert.equal(JSON.parse(retryProbe.stdout.trim()).calls, 2, 'detached worker must remain alive for lock retry');

  // 4. `hm usage`, `hm sessions --usage`, and `hm sessions --days` remain read-only (never eligible for periodic auto-backup).
  const baseStartup = { willLaunchTui: false, isReadOnlyInvocation: false, isMetaHelpOrVersion: false, isProjectDoctorFastPath: false, isMcpServerReadOnly: false, shouldSkipConfigLoad: false, isPureVersionFastPath: false };
  assert.equal(isEligibleForCliAutoBackup({ flags: new Set() }, { ...baseStartup, resolvedCmdName: 'usage' }, { autoBackupEnabled: true }, {}), false);
  assert.equal(isEligibleForCliAutoBackup({ flags: new Set(['--usage']) }, { ...baseStartup, resolvedCmdName: 'sessions' }, { autoBackupEnabled: true }, {}), false);
  assert.equal(isEligibleForCliAutoBackup({ flags: new Set(['--days']) }, { ...baseStartup, resolvedCmdName: 'sessions' }, { autoBackupEnabled: true }, {}), false);
  assert.equal(isEligibleForCliAutoBackup({ flags: new Set() }, { ...baseStartup, resolvedCmdName: 'sessions' }, { autoBackupEnabled: true }, {}), true);

  // 5. Unreadable config blocks pruning, so store floor counts ALL existing blobs (even unpinned auto history) against fallback cap.
  for (const [label, createFn] of [['sync', createBackupSnapshot], ['async', createBackupSnapshotAsync]]) {
    const sbFloor = createSandbox(t, `hm-647-corrupt-floor-${label}-`);
    const blobA = writeFileEnsure(path.join(sbFloor.homeDir, '.claude', 'a.json'), crypto.randomBytes(6000).toString('hex') + '\n');
    const blobB = writeFileEnsure(path.join(sbFloor.homeDir, '.claude', 'b.json'), crypto.randomBytes(6000).toString('hex') + '\n');
    const first = createBackupSnapshot({ ...sbFloor.opts, targets: [blobA], trigger: 'auto:update', maxStoreBytes: 50_000, skipPrune: true });
    assert.equal(first.ok, true, first.error);
    fs.writeFileSync(path.join(sbFloor.configDir, 'config.json'), '{corrupt', 'utf8');
    // Fallback cap when config is unreadable is DEFAULT_MAX_STORE_BYTES unless overridden via maxStoreBytes; pass a tight cap without explicit retention so prune is still blocked.
    const second = await createFn({ ...sbFloor.opts, targets: [blobB], trigger: 'auto:update', maxStoreBytes: 8_000 });
    assert.equal(second.ok, false, `${label}: must reject write above store cap when unreadable config blocks pruning`);
    assert.equal(second.code, 'ESTORECAP');
  }

  // 6. Redirected PowerShell roots (`oneDriveDir`, `documentsDir`) participate in `computeBackupScope`.
  const sbScope = createSandbox(t, 'hm-647-ps-scope-');
  const od1 = path.join(sbScope.homeDir, 'OneDriveA');
  const od2 = path.join(sbScope.homeDir, 'OneDriveB');
  const scopeA = computeBackupScope({ ...sbScope.opts, oneDriveDir: od1 });
  const scopeB = computeBackupScope({ ...sbScope.opts, oneDriveDir: od2 });
  const scopeC = computeBackupScope({ ...sbScope.opts, documentsDir: path.join(sbScope.homeDir, 'DocsA') });
  assert.notEqual(scopeA, scopeB, 'changing oneDriveDir must change backup scope');
  assert.notEqual(scopeA, scopeC, 'changing documentsDir must change backup scope');

  // 7. `skills/synced` exclusion applies ONLY to Claude's managed cache (`.claude/skills/synced`), preserving `~/.codex/skills/synced/SKILL.md`.
  const sbSyncSkill = createSandbox(t, 'hm-647-codex-synced-');
  const codexSynced = writeFileEnsure(path.join(sbSyncSkill.homeDir, '.codex', 'skills', 'synced', 'SKILL.md'), '# User Codex Synced Skill\n');
  const claudeSynced = writeFileEnsure(path.join(sbSyncSkill.homeDir, '.claude', 'skills', 'synced', 'schema.xsd'), '<xs:schema/>\n');
  assert.equal(isBundledSyncedSkillsPath(claudeSynced), true);
  assert.equal(isBundledSyncedSkillsPath(codexSynced), false);
  for (const [label, disc] of [['sync', discoverBackupTargetsDetailed(sbSyncSkill.opts)], ['async', await discoverBackupTargetsDetailedAsync(sbSyncSkill.opts)]]) {
    const paths = new Set(disc.targets.map((x) => x.path));
    assert.equal(paths.has(codexSynced), true, `${label}: ~/.codex/skills/synced/SKILL.md must be preserved`);
    assert.equal(paths.has(claudeSynced), false, `${label}: ~/.claude/skills/synced must remain excluded`);
  }
  const dots = discoverHostDotfiles(sbSyncSkill.opts);
  assert.equal(dots.entries.some((e) => e.repoKey === 'skills/codex/synced'), true, 'dotfiles must preserve ~/.codex/skills/synced');
  assert.equal(dots.entries.some((e) => e.repoKey.startsWith('skills/claude/synced')), false, 'dotfiles must exclude ~/.claude/skills/synced');

  // 8. Generated WSL probe script skips `.claude/skills/synced` and `hm-dotfiles.json` before reading content.
  const sbWsl = createSandbox(t, 'hm-647-wsl-probe-');
  writeFileEnsure(path.join(sbWsl.homeDir, '.claude', 'skills', 'my-skill', 'SKILL.md'), '# Good\n');
  writeFileEnsure(path.join(sbWsl.homeDir, '.claude', 'skills', 'synced', 'huge.xsd'), 'SHOULD_NOT_BE_READ\n');
  writeFileEnsure(path.join(sbWsl.homeDir, '.claude', 'hooks', 'hm-dotfiles.json'), '{"manifest":true}\n');
  writeFileEnsure(path.join(sbWsl.homeDir, '.codex', 'skills', 'synced', 'SKILL.md'), '# Codex Synced\n');
  const probeCmd = buildWslDotfilesProbeScript();
  const match = probeCmd.match(/^node -e '([\s\S]*)'$/);
  assert.ok(match, 'WSL probe must be a single-quoted node -e command');
  const probeJs = match[1].replace(/'\\''/g, "'");
  const probeRun = spawnSync(process.execPath, ['-e', probeJs], {
    encoding: 'utf8',
    env: { ...process.env, HOME: sbWsl.homeDir, USERPROFILE: sbWsl.homeDir },
    timeout: 15_000,
  });
  assert.equal(probeRun.status, 0, probeRun.stderr);
  const beginMark = '<<<HM_DOTFILES_PROBE_BEGIN>>>';
  const endMark = '<<<HM_DOTFILES_PROBE_END>>>';
  const payload = JSON.parse(probeRun.stdout.slice(probeRun.stdout.indexOf(beginMark) + beginMark.length, probeRun.stdout.indexOf(endMark)));
  assert.ok(payload.files['skills/claude/my-skill/SKILL.md'], 'probe must capture valid Claude skill');
  assert.ok(payload.files['skills/codex/synced/SKILL.md'], 'probe must capture user Codex skill named synced');
  assert.equal(Object.keys(payload.files).some((k) => k.startsWith('skills/claude/synced')), false, 'probe must skip .claude/skills/synced');
  assert.equal(Object.keys(payload.files).some((k) => k.endsWith('hm-dotfiles.json')), false, 'probe must skip hm-dotfiles.json');
  assert.equal(probeRun.stdout.includes(Buffer.from('SHOULD_NOT_BE_READ\n').toString('base64')), false);

  // 9. UTF-16LE BOM Windows PowerShell 5.1 profile is captured, restored bit-for-bit, diffed, and redacted on export.
  const sbU16 = createSandbox(t, 'hm-647-utf16-ps-');
  const u16Tok = `tok-u16-${crypto.randomBytes(6).toString('hex')}`;
  const u16Text = `$env:OPENAI_API_KEY = '${u16Tok}'\r\nWrite-Host "pwsh-utf16"\r\n`;
  const u16Raw = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(u16Text, 'utf16le')]);
  const u16Path = path.join(sbU16.homeDir, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1');
  fs.mkdirSync(path.dirname(u16Path), { recursive: true });
  fs.writeFileSync(u16Path, u16Raw);
  assert.equal(classifyBackupTargetEligibility(u16Path, sbU16.opts).eligible, true, 'UTF-16LE BOM PS profile must be eligible');
  for (const [label, createFn, expFn] of [['sync', createBackupSnapshot, exportBackupSnapshot], ['async', createBackupSnapshotAsync, exportBackupSnapshotAsync]]) {
    const snap = await createFn({ ...sbU16.opts, targets: [u16Path], trigger: 'manual' });
    assert.equal(snap.ok, true, `${label}: ${snap.error}`);
    assert.equal(snap.snapshot.entries.length, 1, `${label}: UTF-16LE profile must be captured`);
    // Edit live file and verify diff decodes UTF-16LE & masks secret.
    const editedU16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`$env:OPENAI_API_KEY = '${u16Tok}'\r\nWrite-Host "pwsh-edited"\r\n`, 'utf16le')]);
    fs.writeFileSync(u16Path, editedU16);
    const diffRes = diffBackupSnapshot(snap.snapshot.id, undefined, sbU16.opts);
    assert.equal(diffRes.ok, true, `${label}: ${diffRes.error}`);
    const diffJoined = diffRes.files[0].unifiedLines.join('\n');
    assert.equal(diffJoined.includes(u16Tok), false, `${label}: diff must mask secret in UTF-16LE profile`);
    assert.match(diffJoined, /pwsh-edited/);
    // Export with --redact preserves UTF-16LE BOM and masks secret.
    const expDest = path.join(sbU16.root, `u16-exp-${label}`);
    const exp = await expFn(snap.snapshot.id, expDest, { ...sbU16.opts, redact: true });
    assert.equal(exp.ok, true, `${label}: ${exp.error}`);
    const expBuf = fs.readFileSync(exp.exported[0].exportedPath);
    assert.equal(expBuf[0] === 0xff && expBuf[1] === 0xfe, true, `${label}: exported UTF-16LE profile must preserve BOM`);
    const expDecoded = expBuf.subarray(2).toString('utf16le');
    assert.equal(expDecoded.includes(u16Tok), false, `${label}: exported UTF-16LE profile must not leak secret`);
    assert.match(expDecoded, /\[REDACTED\]/);
    assert.match(expDecoded, /pwsh-utf16/);
    // Restore preserves exact original UTF-16LE bytes bit-for-bit.
    const rest = restoreBackupSnapshot(snap.snapshot.id, { ...sbU16.opts, dryRun: false });
    assert.equal(rest.ok, true, `${label}: ${rest.error}`);
    assert.equal(Buffer.compare(fs.readFileSync(u16Path), u16Raw), 0, `${label}: restore must preserve exact UTF-16LE bytes`);
  }
});

test('#647 round-3 review fixes: symlinked .ssh skill hop, PS chain & -Val masking, partial auto-backup retry after space freed, legacy scope hash, POSIX case-sensitive root match, UTF-16 catalog diff/read, doctor report skip, and backup auto snapshotId contract', async (t) => {
  // 1. Linked skill pointing to `~/.ssh` when `~/.ssh` is itself a symlink to an ordinary dir must be rejected as protected-auth.
  const sbSsh = createSandbox(t, 'hm-647-r3-ssh-hop-');
  const ordinaryDir = path.join(sbSsh.homeDir, 'ordinary-keys');
  const ordinaryFile = writeFileEnsure(path.join(ordinaryDir, 'notes.txt'), 'super-private-key-material\n');
  const sshLink = path.join(sbSsh.homeDir, '.ssh');
  const skillLink = path.join(sbSsh.homeDir, '.claude', 'skills', 'sneaky-skill');
  fs.mkdirSync(path.dirname(skillLink), { recursive: true });
  let sshSymlinkOk = false;
  try {
    fs.symlinkSync(ordinaryDir, sshLink, DIR_LINK_TYPE);
    fs.symlinkSync(sshLink, skillLink, DIR_LINK_TYPE);
    sshSymlinkOk = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
  if (sshSymlinkOk) {
    for (const [label, disc] of [['sync', discoverBackupTargetsDetailed(sbSsh.opts)], ['async', await discoverBackupTargetsDetailedAsync(sbSsh.opts)]]) {
      assert.equal(disc.targets.some((x) => x.path === ordinaryFile), false, `${label}: must never follow skill link through ~/.ssh`);
      assert.ok(disc.skipped.some((s) => s.path === skillLink && s.reason === 'protected-auth'), `${label}: must reject skill link via ~/.ssh as protected-auth`);
    }
  }

  // 2 & 3. PowerShell `&&`/`||`/`|` chains and abbreviated `-Val` / unrecognized value parameter fail closed in exported bytes.
  const tokChainA = `tok-chainA-${crypto.randomBytes(6).toString('hex')}`;
  const tokChainB = `tok-chainB-${crypto.randomBytes(6).toString('hex')}`;
  const tokValAbbr = `tok-valabbr-${crypto.randomBytes(6).toString('hex')}`;
  const tokFailClosed = `tok-failc-${crypto.randomBytes(6).toString('hex')}`;
  const psChainScript = [
    `Set-Item Env:FIRST_API_TOKEN '${tokChainA}' && Set-Item Env:SECOND_API_TOKEN '${tokChainB}'`,
    `Set-Item Env:MY_SERVICE_TOKEN -Val ${tokValAbbr}`,
    `Set-Item Env:MY_SECRET_KEY -V ${tokFailClosed}`,
    'Write-Host "safe-chain"',
  ].join('\n') + '\n';
  const maskedChain = maskShellSecrets(psChainScript);
  for (const tok of [tokChainA, tokChainB, tokValAbbr, tokFailClosed]) {
    assert.equal(maskedChain.includes(tok), false, `maskShellSecrets must hide ${tok}`);
  }
  const sbPsChain = createSandbox(t, 'hm-647-r3-ps-chain-');
  const psChainFile = writeFileEnsure(path.join(sbPsChain.homeDir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'), psChainScript);
  const psChainSnap = createBackupSnapshot({ ...sbPsChain.opts, targets: [psChainFile], trigger: 'manual' });
  assert.equal(psChainSnap.ok, true, psChainSnap.error);
  const psChainExp = exportBackupSnapshot(psChainSnap.snapshot.id, path.join(sbPsChain.root, 'exp'), { ...sbPsChain.opts, redact: true });
  assert.equal(psChainExp.ok, true, psChainExp.error);
  const psChainBytes = fs.readFileSync(psChainExp.exported[0].exportedPath, 'utf8');
  for (const tok of [tokChainA, tokChainB, tokValAbbr, tokFailClosed]) {
    assert.equal(psChainBytes.includes(tok), false, `exported bytes must not leak ${tok}`);
  }
  assert.match(psChainBytes, /safe-chain/);

  // 4. Partial periodic snapshot caused by `store-cap` retries and captures missing files once space is freed.
  const sbCapRetry = createSandbox(t, 'hm-647-r3-cap-retry-');
  const bigManualFile = writeFileEnsure(path.join(sbCapRetry.homeDir, '.claude', 'settings.json'), JSON.stringify({ data: crypto.randomBytes(8000).toString('hex') }) + '\n');
  const secondWatched = writeFileEnsure(path.join(sbCapRetry.homeDir, '.codex', 'config.toml'), `payload = "${crypto.randomBytes(8000).toString('hex')}"\n`);
  // Manual snapshot occupies ~8KB compressed and is protected from auto-prune.
  const manualSnap = createBackupSnapshot({ ...sbCapRetry.opts, targets: [bigManualFile], trigger: 'manual' });
  assert.equal(manualSnap.ok, true, manualSnap.error);
  // Set cap tight enough that periodic backup can store only part of the watched set (or hits store-cap on secondWatched).
  saveConfigSafe({ autoBackupEnabled: true, autoBackupIntervalHours: 24, backup: { maxStoreBytes: 12_000, includeShellProfiles: false } }, { configDir: sbCapRetry.configDir });
  const autoPartial = await runAutoBackup({ ...sbCapRetry.opts, maxStoreBytes: 12_000, nowMs: 1_900_000_000_000 });
  assert.equal(autoPartial.status, 'created');
  const partialSnap = getBackupSnapshot(autoPartial.snapshotId, sbCapRetry.opts);
  assert.equal(partialSnap.ok, true);
  assert.ok(partialSnap.snapshot.skipped.some((s) => s.reason === 'store-cap'), 'first periodic run should hit store-cap while manual snapshot holds space');
  // Delete the manual snapshot to free store space, without touching watched files -> forced auto-backup MUST retry and capture both files!
  const delManual = deleteBackupSnapshot(manualSnap.snapshot.id, sbCapRetry.opts);
  assert.equal(delManual.ok, true, delManual.error);
  const autoRetry = await runAutoBackup({ ...sbCapRetry.opts, force: true, maxStoreBytes: 25_000, nowMs: 1_900_000_005_000 });
  assert.equal(autoRetry.status, 'created', 'periodic backup must retry incomplete store-cap snapshot once space is available');
  const fullSnap = getBackupSnapshot(autoRetry.snapshotId, sbCapRetry.opts);
  assert.equal(fullSnap.ok, true);
  assert.ok(fullSnap.snapshot.entries.some((e) => e.path === secondWatched), 'retried snapshot must capture previously store-cap-skipped file');

  // 5. `computeBackupScope` preserves legacy 6-field scope hash when no redirected Windows PowerShell roots are set.
  const sbLegScope = createSandbox(t, 'hm-647-r3-legacy-scope-');
  const expectedLegacyHash = crypto
    .createHash('sha256')
    .update(
      [
        path.resolve(sbLegScope.homeDir),
        path.resolve(sbLegScope.configDir),
        '',
        process.platform === 'win32' ? path.resolve(sbLegScope.opts.appData) : '',
        process.platform === 'win32' ? path.resolve(sbLegScope.opts.localAppData) : '',
        '',
      ].join('\0')
    )
    .digest('hex')
    .slice(0, 16);
  assert.equal(computeBackupScope(sbLegScope.opts), expectedLegacyHash, 'default scope hash must remain backwards-compatible on upgrade');

  // 6. Policy root matching uses filesystem case semantics on POSIX (different-case root must not exempt `cache/`).
  if (process.platform !== 'win32') {
    const res = classifyPolicyPathExclusion('/home/user/cache/profile/trace.txt', {
      roots: ['/home/user', '/home/user/CACHE/Profile'],
    });
    assert.equal(res, 'excluded-dir', 'POSIX case-mismatched root must not exempt lowercase cache/ path');
  }

  // 7. Catalog `readSnapshotFile` and `diffSnapshots` decode UTF-16LE BOM PowerShell profiles as redacted text.
  const sbCatU16 = createSandbox(t, 'hm-647-r3-cat-u16-');
  const catTok1 = `tok-cat1-${crypto.randomBytes(6).toString('hex')}`;
  const catTok2 = `tok-cat2-${crypto.randomBytes(6).toString('hex')}`;
  const catPsPath = path.join(sbCatU16.homeDir, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1');
  fs.mkdirSync(path.dirname(catPsPath), { recursive: true });
  fs.writeFileSync(catPsPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`$env:OPENAI_API_KEY = '${catTok1}'\r\nWrite-Host "rev1"\r\n`, 'utf16le')]));
  const catSnap1 = createBackupSnapshot({ ...sbCatU16.opts, targets: [catPsPath], trigger: 'manual', nowMs: 1_900_100_000_000 });
  assert.equal(catSnap1.ok, true, catSnap1.error);
  fs.writeFileSync(catPsPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`$env:OPENAI_API_KEY = '${catTok2}'\r\nWrite-Host "rev2"\r\n`, 'utf16le')]));
  const catSnap2 = createBackupSnapshot({ ...sbCatU16.opts, targets: [catPsPath], trigger: 'manual', nowMs: 1_900_100_005_000 });
  assert.equal(catSnap2.ok, true, catSnap2.error);
  const catRead = readSnapshotFile(catSnap1.snapshot.id, catPsPath, sbCatU16.opts);
  assert.equal(catRead.ok, true, catRead.error);
  assert.equal(catRead.isBinary, false, 'readSnapshotFile must recognize UTF-16LE PS profile as text');
  assert.match(catRead.text || '', /rev1/);
  assert.equal((catRead.redactedText || '').includes(catTok1), false, 'readSnapshotFile redactedText must mask UTF-16 secret');
  const catDiff = diffSnapshots(catSnap1.snapshot.id, catSnap2.snapshot.id, sbCatU16.opts);
  assert.equal(catDiff.ok, true, catDiff.error);
  assert.equal(catDiff.files[0].isBinary, undefined, 'diffSnapshots must diff UTF-16LE PS profile as text, not binary');
  const catDiffText = catDiff.files[0].unifiedLines.join('\n');
  assert.match(catDiffText, /rev1/);
  assert.match(catDiffText, /rev2/);
  assert.equal(catDiffText.includes(catTok1), false);
  assert.equal(catDiffText.includes(catTok2), false);

  // 8. Read-only Doctor report routes (`--bug-report`, `--audit-fixes`) are excluded from periodic auto-backup.
  const baseStartup = { willLaunchTui: false, isReadOnlyInvocation: false, isMetaHelpOrVersion: false, isProjectDoctorFastPath: false, isMcpServerReadOnly: false, shouldSkipConfigLoad: false, isPureVersionFastPath: false };
  assert.equal(isEligibleForCliAutoBackup({ flags: new Set(['--bug-report']) }, { ...baseStartup, resolvedCmdName: 'doctor' }, { autoBackupEnabled: true }, {}), false);
  assert.equal(isEligibleForCliAutoBackup({ flags: new Set(['--audit-fixes']) }, { ...baseStartup, resolvedCmdName: 'doctor' }, { autoBackupEnabled: true }, {}), false);
  assert.equal(isEligibleForCliAutoBackup({ flags: new Set() }, { ...baseStartup, resolvedCmdName: 'doctor' }, { autoBackupEnabled: true }, {}), true);

  // 9. JSON contract requires non-empty `snapshotId` when `hm backup auto --json` returns `status: 'created'`.
  const badCreated = validateCliJsonPayload('backup', { schemaVersion: 1, ok: true, status: 'created' });
  assert.equal(badCreated.ok, false, 'status=created without snapshotId must fail JSON contract');
  const goodCreated = validateCliJsonPayload('backup', { schemaVersion: 1, ok: true, status: 'created', snapshotId: 'snap-123' });
  assert.equal(goodCreated.ok, true);
  const goodUnchanged = validateCliJsonPayload('backup', { schemaVersion: 1, ok: true, status: 'unchanged' });
  assert.equal(goodUnchanged.ok, true);
});

test('#647 post-reset review fixes: UTF-16 shell diff/show masking, piped PS values, missing skill-link watch, unified dotfiles/backup scope, legacy Codex receipt undo, incomplete blob scan refusal, and async CLI cooldown bound', async (t) => {
  // 1. `diffShellProfile` and `showShellProfile` decode UTF-16LE BOM PowerShell profiles before masking secrets.
  const sbSh = createSandbox(t, 'hm-647-u16-shell-');
  const shTok1 = `tok-sh1-${crypto.randomBytes(6).toString('hex')}`;
  const shTok2 = `tok-sh2-${crypto.randomBytes(6).toString('hex')}`;
  const shPath = path.join(sbSh.homeDir, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1');
  fs.mkdirSync(path.dirname(shPath), { recursive: true });
  fs.writeFileSync(shPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`Set-Item Env:SERVICE_TOKEN '${shTok1}'\r\nWrite-Host "v1"\r\n`, 'utf16le')]));
  const shSnap = createBackupSnapshot({ ...sbSh.opts, targets: [shPath], trigger: 'manual' });
  assert.equal(shSnap.ok, true, shSnap.error);
  fs.writeFileSync(shPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`Set-Item Env:SERVICE_TOKEN '${shTok2}'\r\nWrite-Host "v2"\r\n`, 'utf16le')]));
  const profObj = { path: shPath, name: 'WindowsPowerShell/Microsoft.PowerShell_profile.ps1', exists: true };
  const shShow = showShellProfile(profObj);
  assert.equal(shShow.ok, true, shShow.error);
  assert.equal((shShow.text || '').includes(shTok2), false, 'showShellProfile must mask UTF-16LE secret');
  assert.match(shShow.text || '', /\[REDACTED\]/);
  const shDiff = diffShellProfile(profObj, sbSh.opts);
  assert.equal(shDiff.ok, true, shDiff.error);
  const shDiffStr = (shDiff.lines || []).join('\n');
  assert.equal(shDiffStr.includes(shTok1), false, 'diffShellProfile must mask backed-up UTF-16LE secret');
  assert.equal(shDiffStr.includes(shTok2), false, 'diffShellProfile must mask live UTF-16LE secret');
  assert.match(shDiffStr, /v1/);
  assert.match(shDiffStr, /v2/);

  // 2. Piped PowerShell values into `Set-Content` / `Set-Item` / `New-Item` targeting sensitive Env vars are masked in exports.
  const pipeTok1 = `opaque-pipe1-${crypto.randomBytes(6).toString('hex')}`;
  const pipeTok2 = `opaque-pipe2-${crypto.randomBytes(6).toString('hex')}`;
  const pipeTok3 = `opaque-pipe3-${crypto.randomBytes(6).toString('hex')}`;
  const pipeScript = [
    `'${pipeTok1}' | Set-Content Env:SERVICE_TOKEN`,
    `Write-Output "${pipeTok2}" | Set-Item -Path Env:MY_API_KEY`,
    `'${pipeTok3}' |`,
    '  New-Item -Path Env: -Name MY_SECRET_TOKEN -Force',
    'Write-Host "safe-pipe"',
  ].join('\n') + '\n';
  const maskedPipe = maskShellSecrets(pipeScript);
  for (const tok of [pipeTok1, pipeTok2, pipeTok3]) {
    assert.equal(maskedPipe.includes(tok), false, `maskShellSecrets must mask piped value ${tok}`);
  }
  const sbPipe = createSandbox(t, 'hm-647-ps-pipe-');
  const pipeFile = writeFileEnsure(path.join(sbPipe.homeDir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'), pipeScript);
  const pipeSnap = createBackupSnapshot({ ...sbPipe.opts, targets: [pipeFile], trigger: 'manual' });
  assert.equal(pipeSnap.ok, true, pipeSnap.error);
  const pipeExp = exportBackupSnapshot(pipeSnap.snapshot.id, path.join(sbPipe.root, 'exp'), { ...sbPipe.opts, redact: true });
  assert.equal(pipeExp.ok, true, pipeExp.error);
  const pipeBytes = fs.readFileSync(pipeExp.exported[0].exportedPath, 'utf8');
  for (const tok of [pipeTok1, pipeTok2, pipeTok3]) {
    assert.equal(pipeBytes.includes(tok), false, `redacted export must mask piped value ${tok}`);
  }
  assert.match(pipeBytes, /safe-pipe/);

  // 3. Missing skill-link target under home dir is watched so creating it later triggers periodic auto-backup.
  const sbMissLink = createSandbox(t, 'hm-647-missing-skill-link-');
  writeFileEnsure(path.join(sbMissLink.homeDir, '.claude', 'settings.json'), '{"m":1}\n');
  const futureSkillDir = path.join(sbMissLink.homeDir, 'shared-skills', 'later-skill');
  const danglingLink = path.join(sbMissLink.homeDir, '.claude', 'skills', 'later-skill');
  fs.mkdirSync(path.dirname(danglingLink), { recursive: true });
  let missLinkOk = false;
  try {
    fs.symlinkSync(futureSkillDir, danglingLink, DIR_LINK_TYPE);
    missLinkOk = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
  if (missLinkOk) {
    saveConfigSafe({ autoBackupEnabled: true, autoBackupIntervalHours: 24, backup: { includeShellProfiles: false } }, { configDir: sbMissLink.configDir });
    const firstAuto = await runAutoBackup({ ...sbMissLink.opts, nowMs: 1_910_000_000_000 });
    assert.equal(firstAuto.status, 'created');
    // Now create the missing target directory & SKILL.md without touching `.claude/skills` or the symlink itself.
    const laterSkillFile = writeFileEnsure(path.join(futureSkillDir, 'SKILL.md'), '# Created Later\n');
    const secondAuto = await runAutoBackup({ ...sbMissLink.opts, force: true, nowMs: 1_910_000_005_000 });
    assert.equal(secondAuto.status, 'created', 'creating previously missing skill-link target must invalidate auto-backup signature');
    const secondSnap = getBackupSnapshot(secondAuto.snapshotId, sbMissLink.opts);
    assert.equal(secondSnap.ok, true);
    assert.ok(secondSnap.snapshot.entries.some((e) => e.path === laterSkillFile));
  }

  // 4. `computeBackupScope` normalizes implicit per-home fallback roots so dotfiles and `hm backup prune` share one scope.
  const sbNormScope = createSandbox(t, 'hm-647-norm-scope-');
  const implicitScope = computeBackupScope({ homeDir: sbNormScope.homeDir, configDir: sbNormScope.configDir });
  const expandedScope = computeBackupScope({
    homeDir: sbNormScope.homeDir,
    configDir: sbNormScope.configDir,
    xdgConfigHome: path.join(sbNormScope.homeDir, '.config'),
    appData: path.join(sbNormScope.homeDir, 'AppData', 'Roaming'),
    localAppData: path.join(sbNormScope.homeDir, 'AppData', 'Local'),
  });
  assert.equal(implicitScope, expandedScope, 'default fallback root paths must normalize to the same scope hash');

  // 5. Legacy default `~/.codex/AGENTS.md` creation receipt stays valid even when `CODEX_HOME` points elsewhere.
  const sbCodexRec = createSandbox(t, 'hm-647-legacy-codex-rec-');
  const otherCodexHome = path.join(sbCodexRec.root, 'external-codex-home');
  const legacyCodexAgents = path.join(sbCodexRec.homeDir, '.codex', 'AGENTS.md');
  assert.equal(
    validCreationPath('auto:dotfiles-link', legacyCodexAgents, { receiptKind: 'dotfiles-link' }, {
      homeDir: sbCodexRec.homeDir,
      configDir: sbCodexRec.configDir,
      codexHome: otherCodexHome,
    }),
    true,
    'historical ~/.codex/AGENTS.md receipt must stay valid for undo when CODEX_HOME points elsewhere'
  );

  // 6. Incomplete blob store scan refuses new writes instead of bypassing the store cap.
  const badFloor = computeProtectedStoreFloor(
    { ok: true, records: [] },
    { sizes: new Map(), totalBytes: 0, errors: [{ path: '/tmp/blobs', code: 'EACCES', error: 'permission denied' }] },
    { bySnapshotId: new Map(), unownedBytes: 0, errors: [] },
    {}
  );
  assert.equal(badFloor.ok, false, 'computeProtectedStoreFloor must report ok=false when blobScan has errors');
  assert.match(badFloor.error || '', /EACCES/);

  // 7. `maybeRunCliAutoBackup` bounds slow cooldown reads inside `budgetMs` and skips remote UNC `HM_BACKUP_DIR`.
  const baseStartup = { willLaunchTui: false, isReadOnlyInvocation: false, isMetaHelpOrVersion: false, isProjectDoctorFastPath: false, isMcpServerReadOnly: false, shouldSkipConfigLoad: false, isPureVersionFastPath: false };
  const uncSkip = await maybeRunCliAutoBackup(
    { flags: new Set() },
    { ...baseStartup, resolvedCmdName: 'status' },
    { autoBackupEnabled: true, autoBackupIntervalHours: 24 },
    { env: { HM_BACKUP_DIR: '\\\\server\\share\\backups' } }
  );
  assert.equal(uncSkip.status, 'skipped', 'remote UNC HM_BACKUP_DIR must be skipped immediately');
  const slowDueStart = Date.now();
  const slowDueRes = await maybeRunCliAutoBackup(
    { flags: new Set() },
    { ...baseStartup, resolvedCmdName: 'status' },
    { autoBackupEnabled: true, autoBackupIntervalHours: 24 },
    {
      env: {},
      budgetMs: 60,
      allowDetached: false,
      checkDueAsync: (_opts, _cfg, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve({ due: false, reason: 'aborted' }), { once: true });
        }),
    }
  );
  assert.equal(slowDueRes.status, 'aborted', 'slow cooldown check must be aborted by exit budget');
  assert.ok(Date.now() - slowDueStart < 1500, 'slow cooldown check must not stall CLI exit');

  // 8. Piped PowerShell secret with trailing `-ErrorAction Stop` AND provider-qualified `Environment::` paths are masked in exports.
  const pipeCommonTok = `demo-pipe-ea-${crypto.randomBytes(6).toString('hex')}`;
  const envProvTok1 = `demo-envprov1-${crypto.randomBytes(6).toString('hex')}`;
  const envProvTok2 = `demo-envprov2-${crypto.randomBytes(6).toString('hex')}`;
  const envProvTok3 = `demo-envprov3-${crypto.randomBytes(6).toString('hex')}`;
  const psProvScript = [
    `'${pipeCommonTok}' | Set-Content Env:MY_SECRET -ErrorAction Stop`,
    `Set-Item -Path Environment::MY_SECRET -Value ${envProvTok1}`,
    `Set-Item -Path Microsoft.PowerShell.Core\\Environment::MY_API_KEY -Value '${envProvTok2}'`,
    `New-Item -Path Environment:: -Name MY_AUTH_TOKEN -Value "${envProvTok3}"`,
    'Write-Host "safe-prov"',
  ].join('\n') + '\n';
  const maskedProv = maskShellSecrets(psProvScript);
  for (const tok of [pipeCommonTok, envProvTok1, envProvTok2, envProvTok3]) {
    assert.equal(maskedProv.includes(tok), false, `maskShellSecrets must hide ${tok}`);
  }
  assert.match(maskedProv, /-ErrorAction Stop/, 'common parameter after piped secret should stay intact');
  const sbProv = createSandbox(t, 'hm-647-ps-prov-');
  const provFile = writeFileEnsure(path.join(sbProv.homeDir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'), psProvScript);
  const provSnap = createBackupSnapshot({ ...sbProv.opts, targets: [provFile], trigger: 'manual' });
  assert.equal(provSnap.ok, true, provSnap.error);
  const provExp = exportBackupSnapshot(provSnap.snapshot.id, path.join(sbProv.root, 'exp'), { ...sbProv.opts, redact: true });
  assert.equal(provExp.ok, true, provExp.error);
  const provBytes = fs.readFileSync(provExp.exported[0].exportedPath, 'utf8');
  for (const tok of [pipeCommonTok, envProvTok1, envProvTok2, envProvTok3]) {
    assert.equal(provBytes.includes(tok), false, `redacted export must not leak ${tok}`);
  }
  assert.match(provBytes, /safe-prov/);

  // 9. Default CLI `maybeRunCliAutoBackup` hands off directly to detached worker without blocking foreground I/O.
  let directDetachedCount = 0;
  const directDetached = await maybeRunCliAutoBackup(
    { flags: new Set() },
    { ...baseStartup, resolvedCmdName: 'status' },
    { autoBackupEnabled: true, autoBackupIntervalHours: 24 },
    {
      env: {},
      spawnWorker: () => {
        directDetachedCount += 1;
        return true;
      },
    }
  );
  assert.equal(directDetached.status, 'scheduled');
  assert.equal(directDetachedCount, 1);

  // 10. `importBackupSnapshot` stamps the importing profile's `scope` so manual prune isolates profiles sharing a store.
  const sbImpA = createSandbox(t, 'hm-647-imp-a-');
  const sbImpB = createSandbox(t, 'hm-647-imp-b-');
  const sharedStore = sbImpA.backupDir;
  const optsImpA = { ...sbImpA.opts, backupDir: sharedStore };
  const optsImpB = { ...sbImpB.opts, backupDir: sharedStore };
  const fA = writeFileEnsure(path.join(sbImpA.homeDir, '.claude', 'settings.json'), '{"p":"A"}\n');
  const fB = writeFileEnsure(path.join(sbImpB.homeDir, '.claude', 'settings.json'), '{"p":"B"}\n');
  const snapA = createBackupSnapshot({ ...optsImpA, targets: [fA], trigger: 'manual' });
  const snapB = createBackupSnapshot({ ...optsImpB, targets: [fB], trigger: 'manual' });
  assert.equal(snapA.ok && snapB.ok, true);
  const expDirA = path.join(sbImpA.root, 'exp-a');
  const expDirB = path.join(sbImpB.root, 'exp-b');
  assert.equal(exportBackupSnapshot(snapA.snapshot.id, expDirA, { ...optsImpA, redact: false }).ok, true);
  assert.equal(exportBackupSnapshot(snapB.snapshot.id, expDirB, { ...optsImpB, redact: false }).ok, true);
  const impA = importBackupSnapshot(expDirA, optsImpA);
  const impB = importBackupSnapshot(expDirB, optsImpB);
  assert.equal(impA.ok, true, impA.error);
  assert.equal(impB.ok, true, impB.error);
  const gotImpA = getBackupSnapshot(impA.snapshotId, optsImpA);
  const gotImpB = getBackupSnapshot(impB.snapshotId, optsImpB);
  assert.equal(gotImpA.snapshot.scope, computeBackupScope(optsImpA));
  assert.equal(gotImpB.snapshot.scope, computeBackupScope(optsImpB));
  assert.notEqual(gotImpA.snapshot.scope, gotImpB.snapshot.scope);
  // Pruning profile A with manual=1 must NOT delete profile B's imported manual snapshot.
  const pruneImp = pruneBackupStore({ ...optsImpA, includeManual: true, retention: { manual: 1 } });
  assert.equal(pruneImp.ok, true, pruneImp.error);
  assert.equal(getBackupSnapshot(impB.snapshotId, optsImpB).ok, true, 'profile A manual prune must preserve profile B imported snapshot');

  // 11. Small malformed sidecar whose size IS known stays protected in `unownedBytes` without failing snapshot creation with `EIO`.
  const sbMalSide = createSandbox(t, 'hm-647-mal-sidecar-ok-');
  const malCfg = writeFileEnsure(path.join(sbMalSide.homeDir, '.claude', 'settings.json'), '{"ok":true}\n');
  fs.mkdirSync(sbMalSide.backupDir, { recursive: true });
  fs.writeFileSync(path.join(sbMalSide.backupDir, 'skill-sync-manifest-bad.json'), '{not-json', 'utf8');
  const snapWithMalSide = createBackupSnapshot({ ...sbMalSide.opts, targets: [malCfg], trigger: 'manual' });
  assert.equal(snapWithMalSide.ok, true, `small malformed sidecar with known size must not fail creation: ${snapWithMalSide.error}`);

  // 12. Skill symlink chain exceeding the 16-hop policy walk limit is rejected instead of falling through to realpath.
  const sbHop = createSandbox(t, 'hm-647-hop-limit-');
  const hopDir = path.join(sbHop.homeDir, 'hop-chain');
  const hopFinal = path.join(hopDir, 'real-target');
  const hopFile = writeFileEnsure(path.join(hopFinal, 'SKILL.md'), '# Deep Hop\n');
  let hopOk = false;
  try {
    let prev = hopFinal;
    for (let i = 17; i >= 1; i -= 1) {
      const linkP = path.join(hopDir, `link-${i}`);
      fs.symlinkSync(prev, linkP, DIR_LINK_TYPE);
      prev = linkP;
    }
    const skillHop = path.join(sbHop.homeDir, '.claude', 'skills', 'deep-hop');
    fs.mkdirSync(path.dirname(skillHop), { recursive: true });
    fs.symlinkSync(prev, skillHop, DIR_LINK_TYPE);
    hopOk = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
  if (hopOk) {
    const discHop = discoverBackupTargetsDetailed(sbHop.opts);
    assert.equal(discHop.targets.some((x) => x.path === hopFile), false, 'skill link chain exceeding 16-hop policy limit must be rejected');
  }
});

test('#647 round-3b review fixes: parent-alias .ssh hop, piped here-string & comma-list PS masking, policyVersion hash invalidation, deduplicated import at cap, backup-cap extra arg rejection, deadline timer ref, and no-op activity skip', async (t) => {
  // 1. Skill link traversing `.ssh` through a parent-directory alias (`skill -> ~/alias/sub`, `~/alias -> ~/.ssh`, `~/.ssh -> ~/ordinary`) is rejected.
  const sbParentSsh = createSandbox(t, 'hm-647-parent-ssh-');
  const ordinarySub = path.join(sbParentSsh.homeDir, 'ordinary-box', 'sub');
  const ordinarySubFile = writeFileEnsure(path.join(ordinarySub, 'SKILL.md'), '# Hidden Inside SSH Alias\n');
  const sshLink = path.join(sbParentSsh.homeDir, '.ssh');
  const parentAlias = path.join(sbParentSsh.homeDir, 'parent-alias');
  const skillViaAlias = path.join(sbParentSsh.homeDir, '.claude', 'skills', 'via-alias');
  fs.mkdirSync(path.dirname(skillViaAlias), { recursive: true });
  let aliasSymlinkOk = false;
  try {
    fs.symlinkSync(path.join(sbParentSsh.homeDir, 'ordinary-box'), sshLink, DIR_LINK_TYPE);
    fs.symlinkSync(sshLink, parentAlias, DIR_LINK_TYPE);
    fs.symlinkSync(path.join(parentAlias, 'sub'), skillViaAlias, DIR_LINK_TYPE);
    aliasSymlinkOk = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
  if (aliasSymlinkOk) {
    const discAlias = discoverBackupTargetsDetailed(sbParentSsh.opts);
    assert.equal(discAlias.targets.some((x) => x.path === ordinarySubFile), false, 'must reject skill link traversing .ssh via parent alias');
    assert.ok(discAlias.skipped.some((s) => s.path === skillViaAlias && s.reason === 'protected-auth'));
  }

  // 2 & 3. Piped PowerShell here-string body AND comma-separated `-Value 'first', 'second'` are fully masked in exports.
  const hsTok = `hs-body-${crypto.randomBytes(6).toString('hex')}`;
  const listTok1 = `list-a-${crypto.randomBytes(6).toString('hex')}`;
  const listTok2 = `list-b-${crypto.randomBytes(6).toString('hex')}`;
  const psMultiScript = [
    "@'",
    hsTok,
    "'@ | Set-Content Env:SERVICE_TOKEN",
    `Set-Content Env:MULTI_TOKEN -Value '${listTok1}', '${listTok2}' -Force`,
    'Write-Host "safe-multi"',
  ].join('\n') + '\n';
  const maskedMulti = maskShellSecrets(psMultiScript);
  for (const tok of [hsTok, listTok1, listTok2]) {
    assert.equal(maskedMulti.includes(tok), false, `maskShellSecrets must hide ${tok}`);
  }
  const sbMulti = createSandbox(t, 'hm-647-ps-multi-');
  const multiFile = writeFileEnsure(path.join(sbMulti.homeDir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'), psMultiScript);
  const multiSnap = createBackupSnapshot({ ...sbMulti.opts, targets: [multiFile], trigger: 'manual' });
  assert.equal(multiSnap.ok, true, multiSnap.error);
  const multiExp = exportBackupSnapshot(multiSnap.snapshot.id, path.join(sbMulti.root, 'exp'), { ...sbMulti.opts, redact: true });
  assert.equal(multiExp.ok, true, multiExp.error);
  const multiBytes = fs.readFileSync(multiExp.exported[0].exportedPath, 'utf8');
  for (const tok of [hsTok, listTok1, listTok2]) {
    assert.equal(multiBytes.includes(tok), false, `redacted export must not leak ${tok}`);
  }
  assert.match(multiBytes, /safe-multi/);

  // 4. Policy version change discards stale `skip:binary` hash cache so newly eligible UTF-16 PowerShell hooks are captured.
  const sbPolCache = createSandbox(t, 'hm-647-pol-cache-');
  const hookPs1 = path.join(sbPolCache.homeDir, '.claude', 'hooks', 'pre-tool.ps1');
  fs.mkdirSync(path.dirname(hookPs1), { recursive: true });
  fs.writeFileSync(hookPs1, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Write-Host "u16-hook"\r\n', 'utf16le')]));
  writeFileEnsure(path.join(sbPolCache.homeDir, '.claude', 'settings.json'), '{"p":1}\n');
  saveConfigSafe({ autoBackupEnabled: true, autoBackupIntervalHours: 24, backup: { includeShellProfiles: false } }, { configDir: sbPolCache.configDir });
  const polRun1 = await runAutoBackup({ ...sbPolCache.opts, nowMs: 1_920_000_000_000 });
  assert.equal(polRun1.status, 'created');
  // Simulate pre-upgrade state that cached the UTF-16 .ps1 hook as `skip:binary` under an older policyVersion.
  const polStatePath = path.join(sbPolCache.backupDir, 'auto-state.json');
  const polState = JSON.parse(fs.readFileSync(polStatePath, 'utf8'));
  for (const sc of Object.values(polState.scopes)) {
    sc.policyVersion = '1:legacy';
    if (sc.hashes && sc.hashes[hookPs1]) sc.hashes[hookPs1][3] = 'skip:binary';
  }
  fs.writeFileSync(polStatePath, JSON.stringify(polState));
  const polRun2 = await runAutoBackup({ ...sbPolCache.opts, force: true, nowMs: 1_920_000_005_000 });
  assert.equal(polRun2.status, 'created', 'policyVersion change must discard stale skip:binary cache and capture eligible UTF-16 hook');
  const polSnap2 = getBackupSnapshot(polRun2.snapshotId, sbPolCache.opts);
  assert.ok(polSnap2.snapshot.entries.some((e) => e.path === hookPs1));

  // 5. Deduplicated re-import succeeds even when existing blobs already fill the configured store cap.
  const sbDedupImp = createSandbox(t, 'hm-647-dedup-imp-');
  const bigFile = writeFileEnsure(path.join(sbDedupImp.homeDir, '.claude', 'settings.json'), JSON.stringify({ payload: crypto.randomBytes(6000).toString('hex') }) + '\n');
  const origSnap = createBackupSnapshot({ ...sbDedupImp.opts, targets: [bigFile], trigger: 'manual' });
  assert.equal(origSnap.ok, true, origSnap.error);
  const expDir = path.join(sbDedupImp.root, 'exp-dedup');
  assert.equal(exportBackupSnapshot(origSnap.snapshot.id, expDir, { ...sbDedupImp.opts, redact: false }).ok, true);
  // Set maxStoreBytes right at current blob size (so 0 new bytes fit, but deduplicated blobs require 0 extra bytes).
  const tightCap = origSnap.snapshotCompressedBytes + 64;
  const reImp = importBackupSnapshot(expDir, { ...sbDedupImp.opts, maxStoreBytes: tightCap });
  assert.equal(reImp.ok, true, `deduplicated re-import should succeed at cap: ${reImp.error}`);

  // 6. `hm config backup-cap 1048576 KiB` rejects trailing unexpected arguments instead of silently setting 1 MiB.
  const sbCapExtra = createSandbox(t, 'hm-647-cap-extra-');
  const badCapRun = await runHm(['config', 'backup-cap', '1048576', 'KiB'], sbCapExtra);
  assert.equal(badCapRun.status, 2, 'trailing unused unit argument must fail usage');

  // 7. In-process `maybeRunCliAutoBackup` keeps deadline timer referenced so standalone Node returns `aborted` (never exits code 13).
  const deadlineProbe = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { maybeRunCliAutoBackup } from './src/cli/backup-auto.js';
       const res = await maybeRunCliAutoBackup(
         { flags: new Set() },
         { willLaunchTui: false, isReadOnlyInvocation: false, isMetaHelpOrVersion: false, isProjectDoctorFastPath: false, isMcpServerReadOnly: false, shouldSkipConfigLoad: false, isPureVersionFastPath: false, resolvedCmdName: 'status' },
         { autoBackupEnabled: true, autoBackupIntervalHours: 24 },
         { env: {}, budgetMs: 30, allowDetached: false, checkDueAsync: () => new Promise(() => {}) }
       );
       console.log(JSON.stringify(res));`,
    ],
    { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 }
  );
  assert.equal(deadlineProbe.status, 0, deadlineProbe.stderr);
  assert.equal(JSON.parse(deadlineProbe.stdout.trim()).status, 'aborted');

  // 8. No-op `hm backup auto` results (`cooldown` / `unchanged` / `locked`) call `ctx.activity.skip()`.
  let skippedActivity = 0;
  let setActivity = 0;
  await runBackupAutoCommand(
    {
      flags: new Set(['--quiet']),
      positional: ['auto'],
      activity: { skip: () => { skippedActivity += 1; }, set: () => { setActivity += 1; } },
      runAutoBackupFn: async () => ({ status: 'cooldown' }),
    },
    { failUsage: () => assert.fail('unexpected usage'), reportError: () => assert.fail('unexpected error') }
  );
  assert.equal(skippedActivity, 1, 'no-op cooldown must call ctx.activity.skip()');
  assert.equal(setActivity, 0);

  // 9. PowerShell `-Value` here-string followed by `-Path Env:API_KEY`, and comma-separated `-Path Env:API_KEY,Env:ACCESS_TOKEN` are masked in exports.
  const hsFollowTok = `hs-follow-${crypto.randomBytes(6).toString('hex')}`;
  const multiDstTok = `multi-dst-${crypto.randomBytes(6).toString('hex')}`;
  const psHereAndMulti = [
    "Set-Item -Value @'",
    hsFollowTok,
    "'@ -Path Env:API_KEY",
    `Set-Item -Path Env:API_KEY,Env:ACCESS_TOKEN -Value ${multiDstTok}`,
    'Write-Host "safe-here-multi"',
  ].join('\n') + '\n';
  const maskedHM = maskShellSecrets(psHereAndMulti);
  assert.equal(maskedHM.includes(hsFollowTok), false, 'here-string followed by -Path Env:API_KEY must be masked');
  assert.equal(maskedHM.includes(multiDstTok), false, 'comma-separated -Path Env:API_KEY,Env:ACCESS_TOKEN must be masked');
  const sbHM = createSandbox(t, 'hm-647-ps-hm-');
  const hmPsFile = writeFileEnsure(path.join(sbHM.homeDir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'), psHereAndMulti);
  const hmPsSnap = createBackupSnapshot({ ...sbHM.opts, targets: [hmPsFile], trigger: 'manual' });
  assert.equal(hmPsSnap.ok, true, hmPsSnap.error);
  const hmPsExp = exportBackupSnapshot(hmPsSnap.snapshot.id, path.join(sbHM.root, 'exp'), { ...sbHM.opts, redact: true });
  assert.equal(hmPsExp.ok, true, hmPsExp.error);
  const hmPsBytes = fs.readFileSync(hmPsExp.exported[0].exportedPath, 'utf8');
  assert.equal(hmPsBytes.includes(hsFollowTok), false, 'exported bytes must hide here-string followed by -Path');
  assert.equal(hmPsBytes.includes(multiDstTok), false, 'exported bytes must hide multi-destination -Path value');
  assert.match(hmPsBytes, /safe-here-multi/);

  // 10. Skill link `alias/../real-skill` resolves `..` against `alias`'s physical target, not lexically.
  if (process.platform !== 'win32') {
    const sbDotDot = createSandbox(t, 'hm-647-skill-dotdot-');
    const physContainer = path.join(sbDotDot.homeDir, 'real-root');
    const physAliasTarget = path.join(physContainer, 'sub');
    const physRealSkill = path.join(physContainer, 'target-skill');
    const realSkillMd = writeFileEnsure(path.join(physRealSkill, 'SKILL.md'), '# Real Physical Skill\n');
    fs.mkdirSync(physAliasTarget, { recursive: true });
    // Also create a decoy at the lexical location `~/.claude/skills/target-skill-decoy` vs real target.
    const aliasInHome = path.join(sbDotDot.homeDir, 'alias-dir');
    fs.symlinkSync(physAliasTarget, aliasInHome, 'dir');
    const skillLinkDotDot = path.join(sbDotDot.homeDir, '.claude', 'skills', 'dotdot-skill');
    fs.mkdirSync(path.dirname(skillLinkDotDot), { recursive: true });
    fs.symlinkSync(`${aliasInHome}/../target-skill`, skillLinkDotDot, 'dir');
    const discDotDot = discoverBackupTargetsDetailed(sbDotDot.opts);
    const realTargetMd = fs.realpathSync.native(realSkillMd);
    assert.ok(discDotDot.targets.some((x) => fs.realpathSync.native(x.path) === realTargetMd), 'alias/../target-skill must resolve .. after following alias symlink');

    // 11. POSIX directory containing a literal backslash in its name is preserved when linked as a skill.
    const bsDir = path.join(sbDotDot.homeDir, 'skills-bs', 'my\\skill');
    const bsMd = writeFileEnsure(path.join(bsDir, 'SKILL.md'), '# Backslash Skill\n');
    const bsLink = path.join(sbDotDot.homeDir, '.claude', 'skills', 'bs-skill');
    fs.symlinkSync(bsDir, bsLink, 'dir');
    const discBs = discoverBackupTargetsDetailed(sbDotDot.opts);
    const realBsMd = fs.realpathSync.native(bsMd);
    assert.ok(discBs.targets.some((x) => fs.realpathSync.native(x.path) === realBsMd), 'POSIX skill dir with literal backslash must be preserved');
  }

  // 12. Two exported files sharing the same new blob succeed at import even when the first file fills the cap.
  const sbSharedImp = createSandbox(t, 'hm-647-shared-blob-imp-');
  const sharedBody = JSON.stringify({ data: crypto.randomBytes(5000).toString('hex') }) + '\n';
  const dupF1 = writeFileEnsure(path.join(sbSharedImp.homeDir, '.claude', 'settings.json'), sharedBody);
  const dupF2 = writeFileEnsure(path.join(sbSharedImp.homeDir, '.claude', 'settings.local.json'), sharedBody);
  const dupSnap = createBackupSnapshot({ ...sbSharedImp.opts, targets: [dupF1, dupF2], trigger: 'manual' });
  assert.equal(dupSnap.ok, true, dupSnap.error);
  const dupExpDir = path.join(sbSharedImp.root, 'exp-dup');
  assert.equal(exportBackupSnapshot(dupSnap.snapshot.id, dupExpDir, { ...sbSharedImp.opts, redact: false }).ok, true);
  // Import into a brand-new empty store whose cap fits exactly ONE copy of the shared blob (not two).
  const freshStore = path.join(sbSharedImp.root, 'fresh-store');
  const sharedCap = dupSnap.snapshotCompressedBytes + 64;
  const dupImp = importBackupSnapshot(dupExpDir, { ...sbSharedImp.opts, backupDir: freshStore, maxStoreBytes: sharedCap });
  assert.equal(dupImp.ok, true, `import of two files sharing one blob must only charge once: ${dupImp.error}`);

  // 13. PowerShell assignment pipeline (`$env:SERVICE_TOKEN = ... | ...`), `ForEach-Object { ... } | Set-Content`, and module-qualified `Microsoft.PowerShell.Management\Set-Content` are masked.
  const assignPipeTok = `ap-tok-${crypto.randomBytes(6).toString('hex')}`;
  const foreachTok = `fe-tok-${crypto.randomBytes(6).toString('hex')}`;
  const modQualTok = `mq-tok-${crypto.randomBytes(6).toString('hex')}`;
  const psPipeEdge = [
    `$env:SERVICE_TOKEN = Get-Item . | ForEach-Object { '${assignPipeTok}' }`,
    `'${foreachTok}' | ForEach-Object { $_.Trim() } | Set-Content Env:SERVICE_TOKEN`,
    `'${modQualTok}' | Microsoft.PowerShell.Management\\Set-Content Env:SERVICE_TOKEN`,
    'Write-Host "safe-edge"',
  ].join('\n') + '\n';
  const maskedEdge = maskShellSecrets(psPipeEdge);
  for (const tok of [assignPipeTok, foreachTok, modQualTok]) {
    assert.equal(maskedEdge.includes(tok), false, `maskShellSecrets must hide ${tok}`);
  }
  assert.match(maskedEdge, /safe-edge/);

  // 14. Intermediate in-root symlink (`skills/tool -> ~/active -> ~/v1`) is watched so retargeting `~/active -> ~/v2` invalidates auto-backup signature.
  if (process.platform !== 'win32') {
    const sbChainWatch = createSandbox(t, 'hm-647-interm-link-');
    writeFileEnsure(path.join(sbChainWatch.homeDir, '.claude', 'settings.json'), '{"w":1}\n');
    const v1Dir = path.join(sbChainWatch.homeDir, 'skill-v1');
    const v2Dir = path.join(sbChainWatch.homeDir, 'skill-v2');
    writeFileEnsure(path.join(v1Dir, 'SKILL.md'), '# V1\n');
    const v2Skill = writeFileEnsure(path.join(v2Dir, 'SKILL.md'), '# V2\n');
    const activeLink = path.join(sbChainWatch.homeDir, 'active-skill');
    const skillEntry = path.join(sbChainWatch.homeDir, '.claude', 'skills', 'tool');
    fs.mkdirSync(path.dirname(skillEntry), { recursive: true });
    fs.symlinkSync(v1Dir, activeLink, 'dir');
    fs.symlinkSync(activeLink, skillEntry, 'dir');
    saveConfigSafe({ autoBackupEnabled: true, autoBackupIntervalHours: 24, backup: { includeShellProfiles: false } }, { configDir: sbChainWatch.configDir });
    const cw1 = await runAutoBackup({ ...sbChainWatch.opts, nowMs: 1_930_000_000_000 });
    assert.equal(cw1.status, 'created');
    // Retarget ONLY `active-skill` from `skill-v1` to `skill-v2`.
    fs.unlinkSync(activeLink);
    fs.symlinkSync(v2Dir, activeLink, 'dir');
    const cw2 = await runAutoBackup({ ...sbChainWatch.opts, force: true, nowMs: 1_930_000_005_000 });
    assert.equal(cw2.status, 'created', 'retargeting intermediate skill symlink must invalidate auto-backup signature');
    const cwSnap2 = getBackupSnapshot(cw2.snapshotId, sbChainWatch.opts);
    assert.ok(cwSnap2.snapshot.entries.some((e) => fs.realpathSync(e.path) === fs.realpathSync(v2Skill)));

    // 15. Home under `/.../backups/alice` still discovers linked skills inside home (ancestors above root are not excluded by `backups/`).
    const ancRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-647-anc-'));
    t.after(() => rmTemp(ancRoot));
    const aliceHome = path.join(ancRoot, 'backups', 'alice');
    const aliceCfg = path.join(aliceHome, '.config', 'harness-mgr');
    const aliceStore = path.join(ancRoot, 'store');
    const aliceSkillTarget = path.join(aliceHome, 'shared-skills', 'alpha');
    const aliceSkillMd = writeFileEnsure(path.join(aliceSkillTarget, 'SKILL.md'), '# Alpha\n');
    const aliceSkillLink = path.join(aliceHome, '.claude', 'skills', 'alpha');
    fs.mkdirSync(path.dirname(aliceSkillLink), { recursive: true });
    fs.symlinkSync(aliceSkillTarget, aliceSkillLink, 'dir');
    const discAlice = discoverBackupTargetsDetailed({ homeDir: aliceHome, configDir: aliceCfg, backupDir: aliceStore, includeShellProfiles: false });
    assert.ok(discAlice.targets.some((x) => fs.realpathSync(x.path) === fs.realpathSync(aliceSkillMd)), 'linked skill under /.../backups/alice must not be excluded by ancestor `backups`');
  }

  // 16. Piped PowerShell secret across continuation comments (`| # comment\n Set-Content`) is masked in exports.
  const cmtPipeTok = `cmt-pipe-${crypto.randomBytes(6).toString('hex')}`;
  const cmtPipeScript = [
    `'${cmtPipeTok}' | # trailing pipe comment`,
    '  # full-line comment between pipe and cmdlet',
    '  Set-Content Env:SERVICE_TOKEN',
    'Write-Host "safe-cmt-pipe"',
  ].join('\n') + '\n';
  assert.equal(maskShellSecrets(cmtPipeScript).includes(cmtPipeTok), false, 'piped secret across continuation comments must be masked');

  // 17. Redirected Windows profile (`documentsDir`) does NOT share a compatible scope with default unredirected profile.
  const sbRedir = createSandbox(t, 'hm-647-redir-compat-');
  const customDocs = path.join(sbRedir.homeDir, 'CustomDocs');
  const defaultScope = computeBackupScope(sbRedir.opts);
  const redirScope = computeBackupScope({ ...sbRedir.opts, documentsDir: customDocs });
  assert.notEqual(defaultScope, redirScope);
  // Write a state entry under defaultScope and verify runAutoBackup with documentsDir does NOT reuse it as unchanged.
  writeFileEnsure(path.join(sbRedir.homeDir, '.claude', 'settings.json'), '{"r":1}\n');
  saveConfigSafe({ autoBackupEnabled: true, autoBackupIntervalHours: 24, backup: { includeShellProfiles: true } }, { configDir: sbRedir.configDir });
  const redirBase = await runAutoBackup({ ...sbRedir.opts, nowMs: 1_940_000_000_000 });
  assert.equal(redirBase.status, 'created');
  const redirRun = await runAutoBackup({ ...sbRedir.opts, documentsDir: customDocs, force: true, nowMs: 1_940_000_005_000 });
  assert.equal(redirRun.status, 'created', 'redirected documentsDir profile must not reuse default profile signature');

  // 18. Symlinked `CODEX_HOME -> ~/.ssh` must NEVER export `AGENTS.md` from `~/.ssh` via dotfiles.
  if (process.platform !== 'win32') {
    const sbSshCodex = createSandbox(t, 'hm-647-codex-ssh-');
    const sshDir = path.join(sbSshCodex.homeDir, '.ssh');
    writeFileEnsure(path.join(sshDir, 'AGENTS.md'), '# Secret SSH Note\n');
    const codexAlias = path.join(sbSshCodex.homeDir, 'codex-link');
    fs.symlinkSync(sshDir, codexAlias, 'dir');
    const dotsSsh = discoverHostDotfiles({ ...sbSshCodex.opts, codexHome: codexAlias });
    assert.equal(dotsSsh.entries.some((e) => e.repoKey === 'rules/codex/AGENTS.md'), false, 'dotfiles must never approve CODEX_HOME symlinked into .ssh');

    // 19. Safely linked `~/.bashrc` captures target bytes too and editing target triggers periodic auto-backup.
    const sbSymProf = createSandbox(t, 'hm-647-sym-bashrc-');
    const repoBashrc = writeFileEnsure(path.join(sbSymProf.homeDir, 'my-dotfiles', '.bashrc'), 'export SAFE_VAR=1\n');
    fs.symlinkSync(repoBashrc, path.join(sbSymProf.homeDir, '.bashrc'));
    saveConfigSafe({ autoBackupEnabled: true, autoBackupIntervalHours: 24, backup: { includeShellProfiles: true } }, { configDir: sbSymProf.configDir });
    const sp1 = await runAutoBackup({ ...sbSymProf.opts, nowMs: 1_950_000_000_000 });
    assert.equal(sp1.status, 'created');
    const spSnap1 = getBackupSnapshot(sp1.snapshotId, sbSymProf.opts);
    assert.ok(spSnap1.snapshot.entries.some((e) => e.kind === 'file' && fs.realpathSync(e.path) === fs.realpathSync(repoBashrc)), 'linked ~/.bashrc target bytes must be captured');
    fs.writeFileSync(repoBashrc, 'export SAFE_VAR=2\n');
    const sp2 = await runAutoBackup({ ...sbSymProf.opts, force: true, nowMs: 1_950_000_005_000 });
    assert.equal(sp2.status, 'created', 'editing linked ~/.bashrc target file must trigger periodic auto-backup');

    // 20. Linked extensionless fish profile preserves `shell-profile` category across live diff, raw export, import, and redacted export, AND `diffShellProfile` resolves linked `.bashrc`.
    const sbFishLink = createSandbox(t, 'hm-647-fish-link-');
    const fishTok1 = `fish-tok1-${crypto.randomBytes(6).toString('hex')}`;
    const fishTok2 = `fish-tok2-${crypto.randomBytes(6).toString('hex')}`;
    const extlessTarget = writeFileEnsure(path.join(sbFishLink.homeDir, 'dotfiles-repo', 'fishcfg'), `set -gx SERVICE_TOKEN ${fishTok1}\nset -gx EDITOR vim\n`);
    const fishLink = path.join(sbFishLink.homeDir, '.config', 'fish', 'config.fish');
    fs.mkdirSync(path.dirname(fishLink), { recursive: true });
    fs.symlinkSync(extlessTarget, fishLink);
    const fishSnap = createBackupSnapshot({ ...sbFishLink.opts, trigger: 'manual' });
    assert.equal(fishSnap.ok, true, fishSnap.error);
    // Live diff masks both old and new secret values even though target file is extensionless.
    fs.writeFileSync(extlessTarget, `set -gx SERVICE_TOKEN ${fishTok2}\nset -gx EDITOR nvim\n`);
    const fishLiveDiff = diffBackupSnapshot(fishSnap.snapshot.id, undefined, sbFishLink.opts);
    assert.equal(fishLiveDiff.ok, true, fishLiveDiff.error);
    const fishDiffText = JSON.stringify(fishLiveDiff.files);
    assert.equal(fishDiffText.includes(fishTok1), false, 'live diff must mask backed-up secret in extensionless linked fish target');
    assert.equal(fishDiffText.includes(fishTok2), false, 'live diff must mask live secret in extensionless linked fish target');
    // Raw export -> import -> redacted export preserves `shell-profile` category and masks secret.
    const rawFishExp = path.join(sbFishLink.root, 'raw-fish-exp');
    assert.equal(exportBackupSnapshot(fishSnap.snapshot.id, rawFishExp, { ...sbFishLink.opts, redact: false }).ok, true);
    const fishImp = importBackupSnapshot(rawFishExp, sbFishLink.opts);
    assert.equal(fishImp.ok, true, fishImp.error);
    const redFishExp = path.join(sbFishLink.root, 'red-fish-exp');
    const redFishRes = exportBackupSnapshot(fishImp.snapshotId, redFishExp, { ...sbFishLink.opts, redact: true });
    assert.equal(redFishRes.ok, true, redFishRes.error);
    const exportedTargetEntry = redFishRes.exported.find((e) => String(e.originalPath || e.exportedPath || '').endsWith('fishcfg'));
    assert.ok(exportedTargetEntry, 'imported extensionless fish target should export');
    const exportedFishBytes = fs.readFileSync(exportedTargetEntry.exportedPath, 'utf8');
    assert.equal(exportedFishBytes.includes(fishTok1), false, 'redacted export after import must mask extensionless shell-profile secret');
    assert.match(exportedFishBytes, /\[REDACTED\]/);
    // `diffShellProfile` resolves linked `.bashrc` via the symlink entry in the snapshot (never ENOBACKUP).
    const linkedBashDiff = diffShellProfile({ path: path.join(sbSymProf.homeDir, '.bashrc'), name: '.bashrc', exists: true }, sbSymProf.opts);
    assert.equal(linkedBashDiff.ok, true, `diffShellProfile should resolve linked .bashrc: ${linkedBashDiff.error}`);
  }

  // 21. PowerShell block comment between path and positional value (`Set-Item Env:MY_TOKEN <# cmt #> 'secret'`) is skipped so secret is masked.
  const bcTok = `bc-tok-${crypto.randomBytes(6).toString('hex')}`;
  const bcScript = `Set-Item Env:MY_TOKEN <# inline block comment #> '${bcTok}'\nWrite-Host "safe-bc"\n`;
  const maskedBc = maskShellSecrets(bcScript);
  assert.equal(maskedBc.includes(bcTok), false, 'PowerShell block comment between path and value must not expose secret');
  assert.match(maskedBc, /\[REDACTED\]/);

  // 22. Retention picker stops size-based pruning when protected snapshots + unowned sidecars already exceed maxStoreBytes.
  const sbProtCap = createSandbox(t, 'hm-647-prot-cap-');
  const pinnedData = writeFileEnsure(path.join(sbProtCap.homeDir, '.claude', 'settings.json'), JSON.stringify({ p: crypto.randomBytes(6000).toString('hex') }) + '\n');
  const pinnedSnap = createBackupSnapshot({ ...sbProtCap.opts, targets: [pinnedData], trigger: 'auto:update', skipPrune: true });
  assert.equal(pinnedSnap.ok, true);
  assert.equal(setBackupSnapshotPinned(pinnedSnap.snapshot.id, true, sbProtCap.opts).ok, true);
  // Create an in-tier unpinned snapshot referencing the SAME pinned blob (frees 0 bytes if deleted).
  const sharedSnap = createBackupSnapshot({ ...sbProtCap.opts, targets: [pinnedData], trigger: 'auto:update', nowMs: Date.now() + 2000, skipPrune: true });
  assert.equal(sharedSnap.ok, true);
  // Add an unowned sidecar so (sidecar + pinnedBlob) > maxStoreBytes, while sidecar alone <= maxStoreBytes.
  fs.writeFileSync(path.join(sbProtCap.backupDir, 'skill-sync-manifest-unowned.json'), `{${'a'.repeat(4000)}`, 'utf8');
  const pruneProtRes = pruneBackupStore({ ...sbProtCap.opts, maxStoreBytes: 6000 });
  assert.equal(pruneProtRes.ok, true, pruneProtRes.error);
  assert.equal(getBackupSnapshot(sharedSnap.snapshot.id, sbProtCap.opts).ok, true, 'in-tier snapshot must survive when protected blobs + sidecars already exceed cap');

  // 23. `runAutoBackup` rejects remote UNC `HM_BACKUP_DIR` before reading state.
  const uncAutoRes = await runAutoBackup({ ...sbProtCap.opts, backupDir: '\\\\server\\share\\backups', config: { autoBackupEnabled: true, autoBackupIntervalHours: 24 } });
  assert.equal(uncAutoRes.status, 'error');
  assert.match(uncAutoRes.error || '', /remote|UNC/i);

  // 24. Structured JSON redaction is NEVER disabled by `category: 'shell-profile'` (e.g. crafted imported manifest).
  const sbJsonCat = createSandbox(t, 'hm-647-json-cat-');
  const mcpSecret = `mcp-opaque-${crypto.randomBytes(6).toString('hex')}`;
  const mcpFile = writeFileEnsure(
    path.join(sbJsonCat.homeDir, '.claude', 'settings.json'),
    JSON.stringify({ mcpServers: { demo: { command: 'node', env: { OPAQUE_CRED: mcpSecret } } } }, null, 2) + '\n'
  );
  const mcpSnap = createBackupSnapshot({ ...sbJsonCat.opts, targets: [mcpFile], trigger: 'manual' });
  assert.equal(mcpSnap.ok, true);
  // Tamper snapshot entry category to `shell-profile` to simulate a crafted import manifest.
  const snapFile = path.join(sbJsonCat.backupDir, 'snapshots', `${mcpSnap.snapshot.id}.json`);
  const snapJson = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
  snapJson.entries[0].category = 'shell-profile';
  fs.writeFileSync(snapFile, JSON.stringify(snapJson, null, 2));
  const mcpExp = exportBackupSnapshot(mcpSnap.snapshot.id, path.join(sbJsonCat.root, 'exp'), { ...sbJsonCat.opts, redact: true });
  assert.equal(mcpExp.ok, true, mcpExp.error);
  const mcpExpBytes = fs.readFileSync(mcpExp.exported[0].exportedPath, 'utf8');
  assert.equal(mcpExpBytes.includes(mcpSecret), false, 'structured JSON redaction must still mask mcpServers.*.env even when category=shell-profile');

  // 25. PowerShell 7 leading-pipe continuation (`'secret'\n  | Set-Content Env:MY_TOKEN`) masks the upstream value.
  const leadPipeTok = `lead-pipe-${crypto.randomBytes(6).toString('hex')}`;
  const leadPipeScript = `'${leadPipeTok}'\n  | Set-Content Env:MY_TOKEN\nWrite-Host "safe-lead"\n`;
  assert.equal(maskShellSecrets(leadPipeScript).includes(leadPipeTok), false, 'PowerShell 7 leading-pipe continuation must mask upstream value');

  // 26. Extensionless file under `~/.claude/hooks/` linked from `config.fish` keeps `shell-profile` masking on export,
  //     and safe intermediate alias into `.ssh` is watched so repointing it triggers periodic backup.
  if (process.platform !== 'win32') {
    const sbHookFish = createSandbox(t, 'hm-647-hook-fish-');
    const hfTok = `hf-tok-${crypto.randomBytes(6).toString('hex')}`;
    const hookTarget = writeFileEnsure(path.join(sbHookFish.homeDir, '.claude', 'hooks', 'sharedfish'), `set -gx SERVICE_TOKEN ${hfTok}\n`);
    const fishCfgLink = path.join(sbHookFish.homeDir, '.config', 'fish', 'config.fish');
    fs.mkdirSync(path.dirname(fishCfgLink), { recursive: true });
    fs.symlinkSync(hookTarget, fishCfgLink);
    const hfSnap = createBackupSnapshot({ ...sbHookFish.opts, trigger: 'manual' });
    assert.equal(hfSnap.ok, true, hfSnap.error);
    const hfExp = exportBackupSnapshot(hfSnap.snapshot.id, path.join(sbHookFish.root, 'exp'), { ...sbHookFish.opts, redact: true });
    assert.equal(hfExp.ok, true, hfExp.error);
    const hfEntry = hfExp.exported.find((e) => String(e.originalPath || '').endsWith('sharedfish'));
    assert.ok(hfEntry);
    assert.equal(fs.readFileSync(hfEntry.exportedPath, 'utf8').includes(hfTok), false, 'file discovered under hooks AND linked as config.fish must keep shell masking');

    // Repointing a safe alias from `.ssh` (refused) to a valid skill triggers auto-backup.
    const sbRefAlias = createSandbox(t, 'hm-647-refused-alias-');
    writeFileEnsure(path.join(sbRefAlias.homeDir, '.claude', 'settings.json'), '{"a":1}\n');
    const realSsh = path.join(sbRefAlias.homeDir, '.ssh');
    fs.mkdirSync(realSsh, { recursive: true });
    const goodSkillDir = path.join(sbRefAlias.homeDir, 'good-skill');
    const goodSkillMd = writeFileEnsure(path.join(goodSkillDir, 'SKILL.md'), '# Good Skill\n');
    const aliasHop = path.join(sbRefAlias.homeDir, 'skill-hop');
    const skillLink = path.join(sbRefAlias.homeDir, '.claude', 'skills', 'hop-tool');
    fs.mkdirSync(path.dirname(skillLink), { recursive: true });
    fs.symlinkSync(realSsh, aliasHop, 'dir');
    fs.symlinkSync(aliasHop, skillLink, 'dir');
    saveConfigSafe({ autoBackupEnabled: true, autoBackupIntervalHours: 24, backup: { includeShellProfiles: false } }, { configDir: sbRefAlias.configDir });
    const ra1 = await runAutoBackup({ ...sbRefAlias.opts, nowMs: 1_960_000_000_000 });
    assert.equal(ra1.status, 'created');
    fs.unlinkSync(aliasHop);
    fs.symlinkSync(goodSkillDir, aliasHop, 'dir');
    const ra2 = await runAutoBackup({ ...sbRefAlias.opts, force: true, nowMs: 1_960_000_005_000 });
    assert.equal(ra2.status, 'created', 'repointing previously refused safe alias to valid skill must trigger auto-backup');
    assert.ok(getBackupSnapshot(ra2.snapshotId, sbRefAlias.opts).snapshot.entries.some((e) => fs.realpathSync(e.path) === fs.realpathSync(goodSkillMd)));
  }

  // 27. PowerShell profile starting with `[CmdletBinding()]` and `{` still masks `Set-Item` secrets in diffs & redacted exports.
  const cmdletTok = `cmdlet-tok-${crypto.randomBytes(6).toString('hex')}`;
  const psCmdletScript = [
    '[CmdletBinding()]',
    'param()',
    `function init { Set-Item Env:MY_API_KEY "${cmdletTok}" }`,
    'Write-Host "safe-cmdlet"',
  ].join('\n') + '\n';
  const sbCmdlet = createSandbox(t, 'hm-647-ps-cmdlet-');
  const cmdletPath = writeFileEnsure(path.join(sbCmdlet.homeDir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'), psCmdletScript);
  assert.equal(redactBackupDiffText(psCmdletScript, cmdletPath, 'shell-profile').includes(cmdletTok), false, 'redactBackupDiffText must mask PowerShell starting with [CmdletBinding()]');
  const cmdletSnap = createBackupSnapshot({ ...sbCmdlet.opts, targets: [cmdletPath], trigger: 'manual' });
  assert.equal(cmdletSnap.ok, true);
  const cmdletExp = exportBackupSnapshot(cmdletSnap.snapshot.id, path.join(sbCmdlet.root, 'exp'), { ...sbCmdlet.opts, redact: true });
  assert.equal(cmdletExp.ok, true, cmdletExp.error);
  const cmdletExpText = fs.readFileSync(cmdletExp.exported[0].exportedPath, 'utf8');
  assert.equal(cmdletExpText.includes(cmdletTok), false, 'redacted export must mask PowerShell starting with [CmdletBinding()]');
  assert.match(cmdletExpText, /safe-cmdlet/);

  // 28. PowerShell built-in aliases (`si`, `ni`, `sc`) mask Env: assignments while leaving `-si` flags untouched.
  const siTok = `si-tok-${crypto.randomBytes(6).toString('hex')}`;
  const niTok = `ni-tok-${crypto.randomBytes(6).toString('hex')}`;
  const scTok = `sc-tok-${crypto.randomBytes(6).toString('hex')}`;
  const psAliasScript = [
    `si Env:MY_TOKEN "${siTok}"`,
    `ni Env: -Name MY_SECRET -Value "${niTok}"`,
    `'${scTok}' | sc Env:MY_API_KEY`,
    'Write-Host -si "safe-alias-flag"',
  ].join('\n') + '\n';
  const maskedAlias = maskShellSecrets(psAliasScript);
  for (const tok of [siTok, niTok, scTok]) {
    assert.equal(maskedAlias.includes(tok), false, `built-in PowerShell alias must mask ${tok}`);
  }
  assert.match(maskedAlias, /safe-alias-flag/);

  // 29. Snapshot-to-snapshot diff uses each side's own category/shellProfile flag (extensionless hook linked as fish in snap1, unlinked in snap2).
  if (process.platform !== 'win32') {
    const sbPerSide = createSandbox(t, 'hm-647-per-side-cat-');
    const oldFishTok = `old-fish-${crypto.randomBytes(6).toString('hex')}`;
    const hookFile = writeFileEnsure(path.join(sbPerSide.homeDir, '.claude', 'hooks', 'envhook'), `set -gx SERVICE_TOKEN ${oldFishTok}\n`);
    const fishLink = path.join(sbPerSide.homeDir, '.config', 'fish', 'config.fish');
    fs.mkdirSync(path.dirname(fishLink), { recursive: true });
    fs.symlinkSync(hookFile, fishLink);
    // Harness coverage must STILL include the hook even while linked by config.fish!
    const syncTargets = harnessBackupTargets(['claude'], sbPerSide.opts);
    const asyncTargets = await harnessBackupTargetsAsync(['claude'], sbPerSide.opts);
    assert.ok(syncTargets.includes(hookFile), 'harnessBackupTargets must include Claude hook linked as shell profile');
    assert.ok(asyncTargets.includes(hookFile), 'harnessBackupTargetsAsync must include Claude hook linked as shell profile');
    const discSync = discoverBackupTargetsDetailed(sbPerSide.opts);
    const discAsync = await discoverBackupTargetsDetailedAsync(sbPerSide.opts);
    for (const d of [discSync, discAsync]) {
      const rec = d.targets.find((x) => x.path === hookFile);
      assert.equal(rec?.category, 'hooks', 'discovery must preserve harness category on linked shell profile');
      assert.equal(rec?.shellProfile, true, 'discovery must mark shellProfile=true on linked shell profile');
    }
    const snap1 = createBackupSnapshot({ ...sbPerSide.opts, trigger: 'manual' });
    assert.equal(snap1.ok, true);
    // Unlink fish profile and change hook content for snap2.
    fs.unlinkSync(fishLink);
    fs.writeFileSync(hookFile, '# plain hook now\n');
    const snap2 = createBackupSnapshot({ ...sbPerSide.opts, trigger: 'manual' });
    assert.equal(snap2.ok, true);
    const catDiff = diffSnapshots(snap1.snapshot.id, snap2.snapshot.id, sbPerSide.opts);
    assert.equal(catDiff.ok, true, catDiff.error);
    const hookDiff = catDiff.files.find((f) => f.path === hookFile);
    assert.ok(hookDiff);
    assert.equal(hookDiff.unifiedLines.join('\n').includes(oldFishTok), false, 'diffSnapshots must redact before-entry using before-entry shellProfile metadata');
  }

  // 30. Periodic auto-backup distinguishes `entry-cap` from byte `store-cap`: unchanged capped tree does NOT create new snapshots every cooldown, and retries when limit rises.
  const sbEntryCap = createSandbox(t, 'hm-647-entry-cap-');
  for (let i = 1; i <= 4; i++) {
    writeFileEnsure(path.join(sbEntryCap.homeDir, '.claude', 'hooks', `h${i}.sh`), `echo hook-${i}\n`);
  }
  saveConfigSafe({ autoBackupEnabled: true, autoBackupIntervalHours: 1, backup: { includeShellProfiles: false } }, { configDir: sbEntryCap.configDir });
  const ec1 = await runAutoBackup({ ...sbEntryCap.opts, maxSnapshotEntries: 2, nowMs: 1_970_000_000_000 });
  assert.equal(ec1.status, 'created');
  const ec1Snap = getBackupSnapshot(ec1.snapshotId, sbEntryCap.opts);
  assert.equal(ec1Snap.snapshot.entries.length, 2);
  assert.ok(ec1Snap.snapshot.skipped.some((s) => s.reason === 'entry-cap'), 'entry-capped snapshot must record reason=entry-cap');
  assert.equal(ec1Snap.snapshot.skipped.some((s) => s.reason === 'store-cap'), false);
  // Cooldown elapsed, nothing changed, same entry cap -> MUST return unchanged (no spam!).
  const ec2 = await runAutoBackup({ ...sbEntryCap.opts, maxSnapshotEntries: 2, nowMs: 1_970_000_000_000 + 2 * 3_600_000 });
  assert.equal(ec2.status, 'unchanged', 'unchanged entry-capped tree must not create redundant snapshots on cooldown');
  // Raising the entry cap changes the limiting condition -> MUST retry and capture all 5 files (4 hooks + config.json).
  const ec3 = await runAutoBackup({ ...sbEntryCap.opts, maxSnapshotEntries: 10, nowMs: 1_970_000_000_000 + 4 * 3_600_000 });
  assert.equal(ec3.status, 'created', 'raising entry cap must trigger retry');
  const ec3Snap = getBackupSnapshot(ec3.snapshotId, sbEntryCap.opts);
  assert.equal(ec3Snap.snapshot.entries.length, 5);
  assert.equal(ec3Snap.snapshot.skipped.some((s) => s.reason === 'entry-cap'), false);

  // 31. Periodic retention counts compatible legacy-scoped snapshots when `runAutoBackup` passes its canonical scope.
  const sbCompatPrune = createSandbox(t, 'hm-647-compat-prune-');
  const compatFile = writeFileEnsure(path.join(sbCompatPrune.homeDir, '.claude', 'settings.json'), '{"v":1}\n');
  const compatOpts = { ...sbCompatPrune.opts, xdgConfigHome: path.join(sbCompatPrune.homeDir, '.config') };
  const compatScopes = [...computeCompatibleBackupScopes(compatOpts)];
  assert.ok(compatScopes.length >= 2, 'explicit default XDG_CONFIG_HOME should have a compatible legacy scope');
  const legacyScope = compatScopes.find((s) => s !== computeBackupScope(compatOpts));
  assert.ok(legacyScope);
  saveConfigSafe(
    { autoBackupEnabled: true, autoBackupIntervalHours: 1, backup: { includeShellProfiles: false, retention: { daily: 1, weekly: 1, preOp: 5, manual: 5 } } },
    { configDir: sbCompatPrune.configDir }
  );
  const compatT0 = Date.UTC(2026, 5, 1, 10);
  const oldLegacy = createBackupSnapshot({ ...compatOpts, scope: legacyScope, trigger: 'auto:periodic', nowMs: compatT0 });
  assert.equal(oldLegacy.ok, true);
  fs.writeFileSync(compatFile, '{"v":2}\n');
  const newPeriodic = await runAutoBackup({ ...compatOpts, nowMs: compatT0 + 2 * 3_600_000 });
  assert.equal(newPeriodic.status, 'created');
  const remainingIds = listBackupSnapshots(compatOpts).snapshots.map((s) => s.id);
  assert.equal(remainingIds.includes(oldLegacy.snapshot.id), false, 'compatible legacy-scoped periodic snapshot must be counted and pruned by retention');

  // 32. `safeDanglingTarget` passes allowed roots so homes under `/.../backups/alice` are not falsely excluded.
  if (process.platform !== 'win32') {
    const ancDangleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-647-dangle-anc-'));
    t.after(() => rmTemp(ancDangleRoot));
    const aliceHomeDir = path.join(ancDangleRoot, 'backups', 'alice');
    fs.mkdirSync(path.join(aliceHomeDir, '.claude'), { recursive: true });
    const dangleLink = path.join(aliceHomeDir, '.claude', 'CLAUDE.md');
    assert.equal(
      safeDanglingTarget(dangleLink, 'missing-instructions.md', [aliceHomeDir]),
      true,
      'dangling link inside /.../backups/alice must not be rejected by ancestor backups/ segment'
    );
    assert.equal(
      safeDanglingTarget(dangleLink, '../backups/secret.md', [aliceHomeDir]),
      false,
      'dangling target pointing into in-root backups/ directory must still be rejected'
    );
  }

  // 33. Unwritable cache guard dir causes detached CLI worker scheduling to skip (return error) rather than spawning unguarded workers.
  if (process.platform !== 'win32') {
    const sbBadTmp = createSandbox(t, 'hm-647-bad-tmp-');
    const badCacheBlocker = path.join(sbBadTmp.root, 'guard-blocker');
    fs.writeFileSync(badCacheBlocker, 'not-a-directory', 'utf8');
    const badCachePath = path.join(badCacheBlocker, 'nested');
    const childProbe = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { maybeRunCliAutoBackup } from './src/cli/backup-auto.js';
         const r = await maybeRunCliAutoBackup({ command: 'list', flags: new Set() }, { interactive: false }, { autoBackupEnabled: true, autoBackupIntervalHours: 24 }, { homeDir: ${JSON.stringify(sbBadTmp.homeDir)}, configDir: ${JSON.stringify(sbBadTmp.configDir)}, backupDir: ${JSON.stringify(sbBadTmp.backupDir)} });
         console.log(JSON.stringify(r));`,
      ],
      { cwd: REPO_ROOT, env: { ...process.env, CI: '', NODE_TEST_CONTEXT: undefined, HM_CACHE_DIR: badCachePath, HM_NO_AUTO_BACKUP: '' }, encoding: 'utf8', shell: false }
    );
    assert.equal(childProbe.status, 0, childProbe.stderr);
    const probeJson = JSON.parse(childProbe.stdout.trim().split('\n').pop());
    assert.equal(probeJson.status, 'error', 'unavailable worker guard cache dir must skip background scheduling instead of spawning unguarded workers');
  }

  // 34. Rootless policy checks ignore ancestor folder names before harness dirs; invalid mergeBackupConfig patch preserves existing values; relative auth paths resolve cwd.
  assert.equal(classifyPolicyPathExclusion('/srv/backups/home/alice/.claude/settings.json', { checkRemoteUnc: false }), null);
  assert.equal(classifyPolicyPathExclusion('/var/cache/ci/home/.claude/settings.json', { checkRemoteUnc: false }), null);
  assert.equal(classifyPolicyPathExclusion('/srv/backups/home/alice/.claude/cache/blob.json', { checkRemoteUnc: false }), 'excluded-dir');
  assert.equal(classifyDotfilePathExclusion('/srv/backups/home/alice/.claude/settings.json'), null);
  const mergedPreserved = mergeBackupConfig(
    { retention: { daily: 60, weekly: 12 }, maxStoreBytes: 1024 * 1024 * 1024, includeShellProfiles: false },
    { retention: { weekly: 0, daily: 'bad' }, maxStoreBytes: -1, includeShellProfiles: 'bad' }
  );
  assert.equal(mergedPreserved.retention.daily, 60);
  assert.equal(mergedPreserved.retention.weekly, 12);
  assert.equal(mergedPreserved.maxStoreBytes, 1024 * 1024 * 1024);
  assert.equal(mergedPreserved.includeShellProfiles, false);
  const sshSandbox = createSandbox(t, 'hm-647-rel-ssh-');
  const sshDir = path.join(sshSandbox.homeDir, '.ssh');
  fs.mkdirSync(sshDir, { recursive: true });
  const prevCwd = process.cwd();
  try {
    process.chdir(sshDir);
    assert.equal(isProtectedBackupAuthPath('config'), true, 'relative path inside .ssh must resolve cwd before segment check');
  } finally {
    process.chdir(prevCwd);
  }
  const oddU16Secret = `odd-u16-${crypto.randomBytes(6).toString('hex')}`;
  const oddU16Buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`$env:MY_API_KEY = "${oddU16Secret}"\n`, 'utf16le'), Buffer.from([0x20])]);
  const decodedOddU16 = decodeBackupTextBuffer(oddU16Buf, 'profile.ps1', 'shell-profile');
  assert.equal(decodedOddU16.encoding, 'utf16le');
  assert.equal(maskShellSecrets(decodedOddU16.text).includes(oddU16Secret), false, 'odd-byte UTF-16 BOM profile must still decode as UTF-16 and mask secrets');
  const parsedPipePlusFallback = parseShellProfile(`'s1' | Set-Item Env:MY_TOKEN -Custom 's2'\n`);
  assert.equal(parsedPipePlusFallback.maskedAssignments, 1, 'piped + fallback Set-Item must count once in maskedAssignments');

  // 35. PowerShell en-dash parameters, smart quotes, backslash paths before pipe, and bash bracket+brace lines mask cleanly.
  const dashTok = `dash-${crypto.randomBytes(6).toString('hex')}`;
  const smartTok = `smart-${crypto.randomBytes(6).toString('hex')}`;
  const psDashAndSmart = [
    `Set-Item Env:OPENAI_API_KEY \u2013Value ${dashTok}`,
    `Set-Item Env:DB_PASSWORD \u201c${smartTok} pass phrase\u201d`,
    'Write-Host "keep-safe-before-pipe"',
    `(Join-Path $HOME 'keys\\') | Set-Content Env:MY_TOKEN`,
  ].join('\n') + '\n';
  const maskedDashSmart = maskShellSecrets(psDashAndSmart);
  assert.equal(maskedDashSmart.includes(dashTok), false, 'en-dash -Value parameter must mask secret');
  assert.equal(maskedDashSmart.includes(smartTok), false, 'curly smart quotes must mask entire secret phrase');
  assert.equal(maskedDashSmart.includes('Join-Path'), false, 'pipe expression with trailing backslash in single quotes must stay scoped');
  assert.equal(maskedDashSmart.includes('keep-safe-before-pipe'), true, 'lines before pipe expression with trailing backslash must stay unmasked');
  const bashBracketTok = `bash-${crypto.randomBytes(6).toString('hex')}`;
  const bashBracket = `[ -f ~/.x ] && export MY_TOKEN="${bashBracketTok}" # \${foo}\n`;
  assert.equal(redactBackupDiffText(bashBracket, '.bashrc', 'shell-profile').includes(bashBracketTok), false);
});
});

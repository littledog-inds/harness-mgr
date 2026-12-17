// Comprehensive unit, CLI, and TUI tests for GitHub Issue #687:
// - `hm doctor --all` grouped sweep (`--json` supported)
// - CLI `hm doctor --fix --batch --group <tier1|mcp|skills|path|hooks|lsp|all>` under 1 confirmation & 1 #259 backup
// - TUI Doctor multi-select (`Space`, `a`, `g` -> `f`) under 1 confirmation & 1 #259 backup
// - Work-safe offline export bundle (`hm doctor export -o <path>` & TUI `E`) with strict enterprise redaction & self-check
// - Personal-machine offline import (`hm doctor import <bundle>` / `hm errors import <bundle>`) with analysis, local merge & deduplicated #675 upload

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DOCTOR_FIX_GROUPS,
  DOCTOR_GROUP_IDS,
  collectBatchBackupTargets,
  createSingleBackupDoctorBatch,
  filterDoctorItemsByGroup,
  groupDoctorItemsForSummary,
  itemMatchesDoctorGroup,
  normalizeDoctorGroup,
  runDoctorAllSweep,
} from '../../src/doctor-batch.js';
import {
  BUNDLE_TYPE,
  BUNDLE_VERSION,
  analyzeImportedBundle,
  buildOfflineDoctorBundle,
  collectEnterpriseRedactionContext,
  formatOfflineDoctorBundleMarkdown,
  mergeImportedBundleErrors,
  readAndParseDoctorBundle,
  redactEnterpriseText,
  uploadImportedBundleItems,
  verifyBundleRedaction,
  writeOfflineDoctorBundle,
} from '../../src/doctor-bundle.js';
import { applyDoctorFix, planDoctorFixes } from '../../src/doctor-fixers.js';
import { readErrorJournal, recordError } from '../../src/error-journal.js';
import { parseCliArgs } from '../../src/cli/shared.js';
import { runDoctorAllCli, runDoctorBatchFixCli } from '../../src/cli/doctor-all.js';
import { runDoctorExportCli, runDoctorImportCli } from '../../src/cli/doctor-bundle.js';
import { cmdErrors } from '../../src/cli/errors.js';
import { createInitialTuiState, getVisibleTabs } from '../../src/tui/state.js';
import { buildDoctorMasterPanel } from '../../src/tui/doctor.js';
import { countDoctorBatchSelected, getSelectedDoctorBatchItems, isDoctorItemBatchSelectable } from '../../src/tui/doctor-batch.js';
import { createDoctorBatchActions } from '../../src/tui/actions/doctor-batch.js';
import { handleDoctorTabKeypress } from '../../src/tui/keypress/doctor-tab.js';
import { handleGlobalShortcutKeypress, handleViewKeypress } from '../../src/tui/keypress/global.js';
import { buildFooter, getFooterPrimaryVerb } from '../../src/tui/render-panels.js';
import { stripAnsi } from '../../src/ansi.js';
import { analyzeStartup } from '../../src/cli/dispatch.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN_HM = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempDir(prefix = 'hm-687-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTemp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort temp cleanup.
  }
}

function runCli(args, envExtra = {}, cwd = REPO_ROOT) {
  const env = {
    ...process.env,
    NO_COLOR: '1',
    HM_OFFLINE: '1',
    HM_NO_WELCOME: '1',
    HM_DISABLE_HOST_DISCOVERY: '1',
    ...envExtra,
  };
  try {
    const stdout = execFileSync(process.execPath, [BIN_HM, ...args], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
}

async function captureConsole(fn) {
  const logs = [];
  const errs = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExit = process.exitCode;
  process.exitCode = 0;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => errs.push(a.join(' '));
  try {
    await fn();
    const exitCode = process.exitCode || 0;
    return { stdout: logs.join('\n'), stderr: errs.join('\n'), exitCode };
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = origExit;
  }
}

// 1. Unit tests: group normalization, classification & filtering ─────────────────────────────────

test('#687 unit: normalizeDoctorGroup and itemMatchesDoctorGroup cover all canonical groups', () => {
  assert.deepEqual([...DOCTOR_GROUP_IDS], ['tier1', 'mcp', 'skills', 'path', 'hooks', 'lsp', 'all']);
  assert.equal(DOCTOR_FIX_GROUPS.length, 7);
  assert.equal(normalizeDoctorGroup('tier1'), 'tier1');
  assert.equal(normalizeDoctorGroup('TIER-1'), 'tier1');
  assert.equal(normalizeDoctorGroup('safe-auto'), 'tier1');
  assert.equal(normalizeDoctorGroup('mcp'), 'mcp');
  assert.equal(normalizeDoctorGroup('skills'), 'skills');
  assert.equal(normalizeDoctorGroup('path'), 'path');
  assert.equal(normalizeDoctorGroup('hooks'), 'hooks');
  assert.equal(normalizeDoctorGroup('lsp'), 'lsp');
  assert.equal(normalizeDoctorGroup('all'), 'all');
  assert.equal(normalizeDoctorGroup('bogus'), null);
  assert.equal(normalizeDoctorGroup(''), null);

  const items = [
    { key: 'h1', kind: 'hook-crlf', severity: 'warn', fixTier: 'safe-auto', title: 'CRLF hook', path: '/tmp/h.sh' },
    { key: 'm1', kind: 'mcp-windows', severity: 'warn', fixTier: 'confirm-with-diff', title: 'Bare npx', path: '/tmp/.mcp.json' },
    { key: 's1', kind: 'skill-duplicate', severity: 'warn', fixTier: 'confirm-with-diff', title: 'Dup skill', skill: { paths: ['/a', '/b'] } },
    { key: 'p1', kind: 'path', severity: 'warn', fixTier: 'safe-auto', title: 'Off PATH', addPathDir: '/tmp/bin' },
    { key: 'l1', kind: 'lsp-unwired', severity: 'warn', fixTier: 'confirm-with-diff', title: 'Unwired pyright', lsp: { id: 'pyright' }, missingHarnesses: ['claude'] },
    { key: 'c1', kind: 'config-secret', severity: 'error', fixTier: 'manual-guided', title: 'Secret in config', path: '/tmp/cfg.json' },
  ];

  assert.deepEqual(filterDoctorItemsByGroup(items, 'tier1', { fixableOnly: true }).map((i) => i.key), ['h1', 'p1']);
  assert.deepEqual(filterDoctorItemsByGroup(items, 'mcp', { fixableOnly: true }).map((i) => i.key), ['m1']);
  assert.deepEqual(filterDoctorItemsByGroup(items, 'skills', { fixableOnly: true }).map((i) => i.key), ['s1']);
  assert.deepEqual(filterDoctorItemsByGroup(items, 'path', { fixableOnly: true }).map((i) => i.key), ['p1']);
  assert.deepEqual(filterDoctorItemsByGroup(items, 'hooks', { fixableOnly: true }).map((i) => i.key), ['h1']);
  assert.deepEqual(filterDoctorItemsByGroup(items, 'lsp', { fixableOnly: true }).map((i) => i.key), ['l1']);
  assert.deepEqual(filterDoctorItemsByGroup(items, 'all', { fixableOnly: true }).map((i) => i.key), ['h1', 'm1', 's1', 'p1', 'l1']);
  assert.equal(itemMatchesDoctorGroup(items[5], 'all', { fixableOnly: true }), false);

  const summary = groupDoctorItemsForSummary(items);
  assert.equal(summary.total, 6);
  assert.equal(summary.bySeverity.error, 1);
  assert.equal(summary.bySeverity.warn, 5);
  assert.equal(summary.byGroup.hooks, 1);
  assert.equal(summary.byGroup.mcp, 1);
  assert.equal(summary.byGroup.skills, 1);
  assert.equal(summary.byGroup.path, 1);
  assert.equal(summary.byGroup.lsp, 1);
});

// 2. Unit test: Single #259 pre-mutation backup for a multi-file, multi-kind Doctor fix batch ────

test('#687 unit: createSingleBackupDoctorBatch creates ONE #259 backup shared across all fixes in batch and aborts fail-closed on backup failure', async () => {
  const tmp = makeTempDir('hm-687-batch-');
  try {
    const homeDir = path.join(tmp, 'home');
    const backupDir = path.join(tmp, 'backups');
    const configDir = path.join(tmp, 'config');
    const hookA = path.join(homeDir, '.claude', 'hooks', 'pre.sh');
    const hookB = path.join(homeDir, '.claude', 'hooks', 'post.sh');
    fs.mkdirSync(path.dirname(hookA), { recursive: true });
    fs.mkdirSync(backupDir, { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(hookA, '#!/bin/sh\r\necho a\r\n', 'utf8');
    fs.writeFileSync(hookB, '#!/bin/sh\r\necho b\r\n', 'utf8');

    const diag = {
      items: [
        { key: 'hook-crlf:a', kind: 'hook-crlf', severity: 'warn', fixTier: 'safe-auto', title: 'CRLF in pre.sh', path: hookA },
        { key: 'hook-crlf:b', kind: 'hook-crlf', severity: 'warn', fixTier: 'safe-auto', title: 'CRLF in post.sh', path: hookB },
      ],
    };

    const planned = await planDoctorFixes(diag, { cwd: tmp });
    assert.equal(planned.planned.length, 2, 'Both hook-crlf items must be planned');

    // Fail-closed test: backup failure prevents any mutation.
    const failBatch = await createSingleBackupDoctorBatch(planned.planned, {
      group: 'hooks',
      cwd: tmp,
      homeDir,
      configDir,
      backupDir,
      createBackup: async () => ({ ok: false, error: 'disk full' }),
    });
    assert.equal(failBatch.ok, false);
    assert.match(failBatch.error || '', /disk full/i);
    assert.equal(fs.readFileSync(hookA, 'utf8').includes('\r\n'), true, 'hookA untouched after failed backup');

    // Real single-backup execution: createBackup called ONCE for both files!
    const backupCalls = [];
    const batch = await createSingleBackupDoctorBatch(planned.planned, {
      group: 'hooks',
      cwd: tmp,
      homeDir,
      configDir,
      backupDir,
      createBackup: async (action, paths) => {
        backupCalls.push({ action, paths: [...paths] });
        return {
          ok: true,
          snapshot: {
            id: 'snap-single-batch-001',
            entries: paths.map((p) => ({ path: p })),
            skipped: [],
          },
        };
      },
    });
    assert.equal(batch.ok, true);
    assert.equal(batch.backupId, 'snap-single-batch-001');
    assert.equal(backupCalls.length, 1, 'Batch backup must be called ONCE');
    assert.equal(backupCalls[0].paths.length, 2, 'Single backup must capture both hook files');

    const results = [];
    for (const plan of planned.planned) {
      const res = await applyDoctorFix(plan, {
        cwd: tmp,
        homeDir,
        configDir,
        backupDir,
        batches: batch.batches,
        deferPostVerify: true,
        createBackup: async () => {
          throw new Error('Individual fixer must NOT create a second backup when batch backup covers target!');
        },
      });
      results.push(res);
    }

    assert.equal(results.every((r) => r.ok && r.status === 'applied'), true);
    assert.deepEqual([...new Set(results.map((r) => r.backupId))], ['snap-single-batch-001'], 'Every fix must share the single backupId');
    assert.equal(fs.readFileSync(hookA, 'utf8').includes('\r\n'), false, 'hookA normalized to LF');
    assert.equal(fs.readFileSync(hookB, 'utf8').includes('\r\n'), false, 'hookB normalized to LF');
  } finally {
    rmTemp(tmp);
  }
});

// 3. Unit test: Unified batch sweep (`runDoctorAllSweep`) ────────────────────────────────────────

test('#687 unit: runDoctorAllSweep consolidates standard diagnostics, live probes, native doctors, and project audit', async () => {
  const harnesses = [
    {
      id: 'claude',
      name: 'Claude Code',
      installed: true,
      inPath: true,
      installedVersion: '2.1.0',
      health: 'ok',
      source: 'native',
      arch: process.arch,
      doctorAction: { label: 'claude doctor', cmd: 'claude', args: ['doctor'] },
    },
  ];
  const sweep = await runDoctorAllSweep({
    harnesses,
    diagnostics: {
      items: [{ key: 'hook-crlf:1', kind: 'hook-crlf', severity: 'warn', fixTier: 'safe-auto', title: 'CRLF hook' }],
      summary: { total: 1, errors: 0, warnings: 1, info: 0, byKind: { 'hook-crlf': 1 }, byTier: { 'safe-auto': 1, 'confirm-with-diff': 0, 'manual-guided': 0 } },
    },
    runDoctorLiveProbes: async () => ({
      enabled: true,
      allowWorkspaceMcp: false,
      mcpServers: [{ name: 'ctx', harnessId: 'claude', status: 'healthy', toolCount: 3, latencyMs: 12 }],
      auth: [{ harnessId: 'claude', name: 'Claude Code', tokenStatus: 'valid', severity: 'info', conflicts: [] }],
      items: [],
      summary: { mcp: { probed: 1, healthy: 1, failed: 0, timedOut: 0 }, auth: { checked: 1 } },
    }),
    runNativeDoctor: async (_h, onLine) => {
      onLine('Claude doctor: all checks ok', false);
      return { ok: true, code: 0 };
    },
    runProjectDoctorAudit: async () => ({
      cwd: '/tmp/project',
      items: [{ key: 'gitignore-leak:1', kind: 'gitignore-leak', severity: 'error', title: 'Missing .env in .gitignore' }],
      summary: { total: 1, errors: 1, warnings: 0, info: 0 },
    }),
  });

  assert.equal(sweep.summary.total, 2, 'Consolidated items include standard + unique project audit items');
  assert.equal(sweep.summary.errors, 1);
  assert.equal(sweep.summary.warnings, 1);
  assert.equal(sweep.summary.liveProbesEnabled, true);
  assert.equal(sweep.summary.nativeDoctorsRun, 1);
  assert.equal(sweep.summary.nativeDoctorsPassed, 1);
  assert.equal(sweep.summary.projectAuditFindings, 1);
  assert.equal(sweep.nativeDoctors[0].lines[0], 'Claude doctor: all checks ok');
});

// 4. Unit test: Strict enterprise/work-laptop redaction + pre-save self-check + export->import ───

test('#687 unit: strict enterprise redaction strips secrets, usernames, hostnames, home/workspace paths, work repos, and emails with explicit self-check', () => {
  const tmp = makeTempDir('hm-687-redact-');
  try {
    const workRepoDir = path.join(tmp, 'acme-payments-core');
    fs.mkdirSync(path.join(workRepoDir, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(workRepoDir, '.git', 'config'),
      '[remote "origin"]\n\turl = git@github.com:acme-corp/acme-payments-core.git\n',
      'utf8'
    );

    const fakeUser = 'jsmith_corp';
    const fakeHost = 'CORP-LPT-98765.internal.acme.corp';
    const fakeHome = process.platform === 'win32' ? `C:\\Users\\${fakeUser}` : `/Users/${fakeUser}`;
    const fakeToken = ['sk', 'proj', 'SuperSecretWorkToken1234567890'].join('-');
    const fakeGhPat = ['ghp', 'WorkLaptopPatToken0123456789ABCDEF'].join('_');
    const fakeJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJqc21pdGgifQ', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.');
    const fakePem = ['-----BEGIN ', 'RSA PRIVATE ', 'KEY-----\nMIIEpAIBAAKCAQEA1234567890\n-----END ', 'RSA PRIVATE ', 'KEY-----'].join('');

    const built = buildOfflineDoctorBundle({
      homeDir: fakeHome,
      cwd: workRepoDir,
      username: fakeUser,
      hostname: fakeHost,
      appVersion: '3.0.0',
      diagnostics: {
        items: [
          {
            key: 'mcp-broken:corp',
            kind: 'mcp-broken',
            severity: 'error',
            fixTier: 'manual-guided',
            title: `Broken MCP in ${workRepoDir}/.mcp.json for ${fakeUser} on ${fakeHost}`,
            detail: `Failed calling https://gitlab.corp.example/acme-corp/acme-payments-core with Bearer ${fakeToken}, token=${fakeGhPat}, jwt=${fakeJwt}, owner=alice@acme-corp.example, repo=git@github.com:acme-corp/acme-payments-core.git`,
            path: `${fakeHome}/.claude/settings.json`,
          },
        ],
      },
      harnesses: [
        { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '2.1.0', health: 'ok', source: `${fakeHome}/.local/bin`, arch: 'arm64', inPath: true },
      ],
      nativeDoctors: [
        {
          id: 'claude',
          name: 'Claude Code',
          command: 'claude doctor',
          ok: false,
          skipped: false,
          exitCode: 1,
          lines: [
            `User: ${fakeUser} Host: ${fakeHost}`,
            `CORP_SECRET_ENDPOINT=https://secret.internal.corp/api`,
            `Other win path: C:\\Users\\colleague_bob\\work\\acme-payments-core`,
            fakePem,
          ],
          truncated: false,
        },
      ],
      errorEntries: [
        {
          id: 'deadbeef',
          fingerprint: 'deadbeef12345678',
          kind: 'cli-failure',
          source: 'cli',
          code: 'EACCES',
          message: `Permission denied reading ${workRepoDir}/secret.json for ${fakeUser} (${fakeToken})`,
          subcommand: 'doctor',
          stack: [`at read (${fakeHome}/src/acme-payments-core/index.js:12:3)`],
          count: 3,
          firstSeen: '2026-12-15T10:00:00.000Z',
          lastSeen: '2026-12-16T01:00:00.000Z',
          appVersion: '3.0.0',
          platform: 'darwin',
          state: 'new',
        },
      ],
    });

    assert.equal(built.redactionSelfCheck.passed, true, `Self-check must pass: ${built.redactionSelfCheck.summary}`);
    assert.equal(built.redactionSelfCheck.totalLeaks, 0);
    assert.match(built.redactionSelfCheck.summary, /PASSED/i);

    const forbidden = [
      fakeUser,
      'CORP-LPT-98765',
      'internal.acme.corp',
      fakeHome,
      workRepoDir,
      'acme-payments-core',
      'acme-corp',
      fakeToken,
      fakeGhPat,
      fakeJwt,
      'MIIEpAIBAAKCAQEA1234567890',
      'alice@acme-corp.example',
      'colleague_bob',
      'secret.internal.corp',
    ];
    for (const needle of forbidden) {
      assert.equal(built.jsonText.toLowerCase().includes(needle.toLowerCase()), false, `JSON bundle leaked "${needle}"`);
    }

    // Markdown export also passes self-check with zero leaks and round-trips through readAndParseDoctorBundle!
    const md = formatOfflineDoctorBundleMarkdown(built.bundle, built.ctx);
    assert.equal(md.redactionSelfCheck.passed, true, `MD self-check must pass: ${md.redactionSelfCheck.summary}`);
    for (const needle of forbidden) {
      assert.equal(md.markdownText.toLowerCase().includes(needle.toLowerCase()), false, `MD bundle leaked "${needle}"`);
    }

    // Fail-closed test: writeOfflineDoctorBundle refuses to write if self-check failed!
    const refusedPath = path.join(tmp, 'must-not-exist.json');
    const refused = writeOfflineDoctorBundle(refusedPath, built.jsonText, { passed: false, summary: 'Simulated leak' });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'REDACTION_SELF_CHECK_FAILED');
    assert.equal(fs.existsSync(refusedPath), false);

    // Atomic 0600 write + JSON and MD import round-trip!
    const jsonOut = path.join(tmp, 'bundle.json');
    const mdOut = path.join(tmp, 'bundle.md');
    const wJson = writeOfflineDoctorBundle(jsonOut, built.jsonText, built.redactionSelfCheck);
    const wMd = writeOfflineDoctorBundle(mdOut, md.markdownText, md.redactionSelfCheck);
    assert.equal(wJson.ok, true);
    assert.equal(wMd.ok, true);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(jsonOut).mode & 0o777, 0o600, 'Exported JSON bundle must have 0600 permissions');
      assert.equal(fs.statSync(mdOut).mode & 0o777, 0o600, 'Exported MD bundle must have 0600 permissions');
    }

    const impJson = readAndParseDoctorBundle(jsonOut);
    assert.equal(impJson.ok, true);
    assert.equal(impJson.format, 'json');
    assert.equal(impJson.bundle.bundleType, BUNDLE_TYPE);
    assert.equal(impJson.bundle.bundleVersion, BUNDLE_VERSION);
    assert.equal(impJson.bundle.findings.length, 1);
    assert.equal(impJson.bundle.errorJournal.entries.length, 1);

    const impMd = readAndParseDoctorBundle(mdOut);
    assert.equal(impMd.ok, true);
    assert.equal(impMd.format, 'md');
    assert.equal(impMd.bundle.findings.length, 1);
    assert.equal(impMd.bundle.errorJournal.entries.length, 1);

    const analysis = analyzeImportedBundle(impJson.bundle);
    assert.equal(analysis.totalFindings, 1);
    assert.equal(analysis.unfiledErrors.length, 1);
    assert.equal(analysis.failedNativeDoctors.length, 1);
    assert.match(analysis.agentPrompt, /mcp-broken/);

    // Verify self-check catches leaks when raw sensitive text is checked directly
    const dirtyCtx = collectEnterpriseRedactionContext({ homeDir: fakeHome, cwd: workRepoDir, username: fakeUser, hostname: fakeHost });
    const dirtyCheck = verifyBundleRedaction(`Leaked ${fakeToken} for ${fakeUser} at ${fakeHost} in acme-payments-core`, dirtyCtx);
    assert.equal(dirtyCheck.passed, false);
    assert.equal(dirtyCheck.checks.secrets.clean, false);
    assert.equal(dirtyCheck.checks.usernames.clean, false);
    assert.equal(dirtyCheck.checks.hostnames.clean, false);
    assert.equal(dirtyCheck.checks.workRepoNames.clean, false);

    // Public hm repo URL stays intact
    assert.equal(
      redactEnterpriseText('See https://github.com/littledog-inds/harness-mgr for docs', dirtyCtx),
      'See https://github.com/littledog-inds/harness-mgr for docs'
    );
  } finally {
    rmTemp(tmp);
  }
});

// 5. Unit test: Offline import -> local #675 merge + deduplicated GitHub issue upload ────────────

test('#687 unit: mergeImportedBundleErrors deduplicates local journal and uploadImportedBundleItems deduplicates via #675 uploader', async () => {
  const tmp = makeTempDir('hm-687-upload-');
  try {
    const configDir = path.join(tmp, 'config');
    fs.mkdirSync(configDir, { recursive: true });

    const { bundle } = buildOfflineDoctorBundle({
      homeDir: tmp,
      cwd: tmp,
      diagnostics: {
        items: [{ key: 'mcp-broken:1', kind: 'mcp-broken', severity: 'error', fixTier: 'manual-guided', title: 'Broken MCP server' }],
      },
      errorEntries: [
        {
          id: '11223344',
          fingerprint: '1122334455667788',
          kind: 'cli-failure',
          source: 'cli',
          code: 'ENOENT',
          message: 'Binary missing during doctor scan',
          subcommand: 'doctor',
          stack: [],
          count: 2,
          firstSeen: '2026-12-15T00:00:00.000Z',
          lastSeen: '2026-12-15T01:00:00.000Z',
          appVersion: '3.0.0',
          platform: 'linux',
          state: 'new',
        },
        {
          id: 'aabbccdd',
          fingerprint: 'aabbccddeeff0011',
          kind: 'exception',
          source: 'tui',
          code: 'ERR_CRASH',
          message: 'Unexpected state in doctor view',
          subcommand: 'doctor',
          stack: [],
          count: 1,
          firstSeen: '2026-12-15T02:00:00.000Z',
          lastSeen: '2026-12-15T02:00:00.000Z',
          appVersion: '3.0.0',
          platform: 'linux',
          state: 'new',
        },
      ],
    });

    // Merge twice -> second merge updates counts without creating duplicates
    const m1 = mergeImportedBundleErrors(bundle, { configDir });
    assert.equal(m1.ok, true);
    assert.equal(m1.added, 2);
    const m2 = mergeImportedBundleErrors(bundle, { configDir });
    assert.equal(m2.ok, true);
    assert.equal(m2.added, 0);
    assert.equal(m2.merged, 2);
    assert.equal(readErrorJournal({ configDir }).entries.length, 2);

    // Dry-run upload produces zero submits
    const dryRes = await uploadImportedBundleItems(bundle, { dryRun: true, doctorFindings: bundle.findings });
    assert.equal(dryRes.errorResults.length, 2);
    assert.equal(dryRes.errorResults.every((r) => r.action === 'would-create'), true);
    assert.equal(dryRes.findingResults[0].action, 'would-create');

    // Live upload with mocked gh: first error links to existing open issue, second error creates new issue!
    const createdDrafts = [];
    const upRes = await uploadImportedBundleItems(bundle, {
      configDir,
      persist: true,
      doctorFindings: bundle.findings,
      runGh: async (args) => {
        const q = args.join(' ');
        if (q.includes('hm-error:1122334455667788')) {
          return {
            ok: true,
            stdout: JSON.stringify([
              { number: 901, url: 'https://github.com/littledog-inds/harness-mgr/issues/901', state: 'OPEN', body: '<!-- hm-error:1122334455667788 -->' },
            ]),
          };
        }
        return { ok: true, stdout: '[]' };
      },
      submit: async (draft) => {
        createdDrafts.push(draft);
        return { ok: true, issueUrl: `https://github.com/littledog-inds/harness-mgr/issues/${950 + createdDrafts.length}` };
      },
    });

    assert.equal(upRes.errorResults[0].action, 'linked');
    assert.equal(upRes.errorResults[0].issueNumber, 901);
    assert.equal(upRes.errorResults[1].action, 'created');
    assert.equal(upRes.errorResults[1].issueNumber, 951);
    assert.equal(upRes.findingResults[0].action, 'created');
    assert.equal(upRes.findingResults[0].issueNumber, 952);
  } finally {
    rmTemp(tmp);
  }
});

// 6. CLI integration tests: --all, --fix --batch --group, export, doctor import, errors import ───

test('#687 CLI: parseCliArgs parses --batch, --group, --upload, --merge, and CLI rejects invalid flags', () => {
  const parsed = parseCliArgs(['doctor', '--fix', '--batch', '--group', 'hooks', '--dry-run']);
  assert.equal(parsed.cmd, 'doctor');
  assert.equal(parsed.flags.has('--fix'), true);
  assert.equal(parsed.flags.has('--batch'), true);
  assert.equal(parsed.flags.has('--group'), true);
  assert.equal(parsed.cliGroup, 'hooks');

  // Invalid group fails fast with exit code 2
  const badGroup = runCli(['doctor', '--fix', '--batch', '--group', 'not-a-group']);
  assert.equal(badGroup.status, 2);
  assert.match(badGroup.stderr, /Invalid `--group`/i);

  // --batch without --fix fails fast with exit code 2
  const batchNoFix = runCli(['doctor', '--batch']);
  assert.equal(batchNoFix.status, 2);
  assert.match(batchNoFix.stderr, /requires `--fix`/i);

  // --all with --fix fails fast with exit code 2
  const allConflict = runCli(['doctor', '--all', '--fix']);
  assert.equal(allConflict.status, 2);

  // export without -o fails fast with exit code 2
  const exportNoOut = runCli(['doctor', 'export']);
  assert.equal(exportNoOut.status, 2);
});

test('#687 CLI: hm doctor --all --json, --fix --batch --group, export -> doctor import & errors import end-to-end', async () => {
  const tmp = makeTempDir('hm-687-cli-');
  try {
    const configDir = path.join(tmp, 'config');
    const backupDir = path.join(tmp, 'backups');
    const hookA = path.join(tmp, 'hook-a.sh');
    const hookB = path.join(tmp, 'hook-b.sh');
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(hookA, '#!/bin/sh\r\necho one\r\n', 'utf8');
    fs.writeFileSync(hookB, '#!/bin/sh\r\necho two\r\n', 'utf8');

    // Seed one #675 error in the isolated journal
    recordError(new Error('Simulated doctor crash for #687 export test'), {
      kind: 'cli-failure',
      source: 'cli',
      subcommand: 'doctor',
      configDir,
      enabled: true,
    });

    const diag = {
      items: [
        { key: 'hook-crlf:a', kind: 'hook-crlf', severity: 'warn', fixTier: 'safe-auto', title: 'CRLF hook A', path: hookA },
        { key: 'hook-crlf:b', kind: 'hook-crlf', severity: 'warn', fixTier: 'safe-auto', title: 'CRLF hook B', path: hookB },
      ],
      summary: { total: 2, errors: 0, warnings: 2, info: 0, byKind: { 'hook-crlf': 2 }, byTier: { 'safe-auto': 2, 'confirm-with-diff': 0, 'manual-guided': 0 } },
    };

    // 1. `hm doctor --all --json` via runDoctorAllCli
    const allOut = await captureConsole(() =>
      runDoctorAllCli(
        { flags: new Set(['--all', '--json']), positional: [], appVersion: '3.0.0' },
        {
          diagnostics: diag,
          harnesses: [],
          targetCwd: tmp,
          effectiveFormat: 'json',
          runDoctorLiveProbes: async () => ({ enabled: true, mcpServers: [], auth: [], items: [], summary: { mcp: { probed: 0, healthy: 0, failed: 0, timedOut: 0 }, auth: {} } }),
          runNativeDoctor: async () => ({ ok: true, code: 0 }),
          runProjectDoctorAudit: async () => ({ cwd: tmp, items: [], summary: { total: 0, errors: 0, warnings: 0, info: 0 } }),
        }
      )
    );
    const allJson = JSON.parse(allOut.stdout);
    assert.equal(allJson.mode, 'all');
    assert.equal(allJson.summary.total, 2);
    assert.equal(allJson.summary.liveProbesEnabled, true);

    // 2. `hm doctor --fix --batch --group hooks --dry-run --json`
    const dryBatch = await captureConsole(() =>
      runDoctorBatchFixCli(
        { flags: new Set(['--fix', '--batch', '--group', '--dry-run', '--json']), cliGroup: 'hooks', positional: [] },
        { diagnostics: diag, harnesses: [], targetCwd: tmp, effectiveFormat: 'json', dryRun: true, assumeYes: false }
      )
    );
    const dryJson = JSON.parse(dryBatch.stdout);
    assert.equal(dryJson.batch, true);
    assert.equal(dryJson.group, 'hooks');
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.summary.planned, 2);

    // 3. `hm doctor --fix --batch --group hooks` non-interactive without --yes refuses with exitCode 2
    await assert.rejects(
      () =>
        runDoctorBatchFixCli(
          { flags: new Set(['--fix', '--batch', '--group', '--no-input']), cliGroup: 'hooks', positional: [], noInput: true },
          { diagnostics: diag, harnesses: [], targetCwd: tmp, effectiveFormat: 'text', dryRun: false, assumeYes: false }
        ),
      (err) => err?.exitCode === 2 && err?.code === 'INTERACTION_DISABLED'
    );

    // 4. `hm doctor --fix --batch --group hooks --yes --json` applies both under 1 backup
    let backupInvocations = 0;
    const applyBatch = await captureConsole(() =>
      runDoctorBatchFixCli(
        { flags: new Set(['--fix', '--batch', '--group', '--yes', '--json']), cliGroup: 'hooks', positional: [], appVersion: '3.0.0' },
        {
          diagnostics: diag,
          harnesses: [],
          targetCwd: tmp,
          homeDir: tmp,
          configDir,
          backupDir,
          effectiveFormat: 'json',
          dryRun: false,
          assumeYes: true,
          offline: true,
          createBackup: async (_act, paths) => {
            backupInvocations++;
            return { ok: true, snapshot: { id: 'cli-single-snap-1', entries: paths.map((p) => ({ path: p })), skipped: [] } };
          },
        }
      )
    );
    const applyJson = JSON.parse(applyBatch.stdout);
    assert.equal(applyJson.ok, true);
    assert.equal(applyJson.batch, true);
    assert.equal(applyJson.backupId, 'cli-single-snap-1');
    assert.deepEqual(applyJson.summary.backupIds, ['cli-single-snap-1']);
    assert.equal(applyJson.summary.applied, 2);
    assert.equal(backupInvocations, 1, 'CLI batch fix must create exactly ONE #259 backup');

    // 5. `hm doctor export -o <bundle.json> --json`
    const bundlePath = path.join(tmp, 'work-bundle.json');
    const expOut = await captureConsole(() =>
      runDoctorExportCli(
        { flags: new Set(['-o', '--json']), cliSavePath: bundlePath, positional: ['export'], appVersion: '3.0.0' },
        { diagnostics: diag, harnesses: [], nativeDoctors: [], targetCwd: tmp, configDir, homeDir: tmp }
      )
    );
    const expJson = JSON.parse(expOut.stdout);
    assert.equal(expJson.ok, true);
    assert.equal(expJson.redactionSelfCheck.passed, true);
    assert.equal(expJson.summary.unfiledErrors, 1);

    // 6. `hm doctor import <bundle> --json`
    const impDocOut = await captureConsole(() =>
      runDoctorImportCli(
        { flags: new Set(['--json']), positional: ['import', bundlePath] },
        { configDir }
      )
    );
    const impDocJson = JSON.parse(impDocOut.stdout);
    assert.equal(impDocJson.ok, true);
    assert.equal(impDocJson.analysis.totalFindings, 2);
    assert.equal(impDocJson.analysis.unfiledErrors.length, 1);

    // 7. `hm errors import <bundle> --upload --dry-run --json`
    const impErrOut = await captureConsole(() =>
      cmdErrors(
        { flags: new Set(['--upload', '--dry-run', '--json']), positional: ['import', bundlePath] },
        { configDir }
      )
    );
    const impErrJson = JSON.parse(impErrOut.stdout);
    assert.equal(impErrJson.ok, true);
    assert.equal(impErrJson.mode, 'errors');
    assert.equal(impErrJson.upload.dryRun, true);
    assert.equal(impErrJson.upload.errorResults.length, 1);
    assert.equal(impErrJson.upload.errorResults[0].action, 'would-create');
  } finally {
    rmTemp(tmp);
  }
});

// 7. TUI tests: Space toggle, S select-all fixable, g group picker, f single-backup batch, E export

test('#687 TUI: Doctor tab Space/S/g multi-select, f single-confirmation single-backup batch fix, and E work-safe offline export', async () => {
  const tmp = makeTempDir('hm-687-tui-');
  try {
    const hookA = path.join(tmp, 'tui-hook-a.sh');
    const hookB = path.join(tmp, 'tui-hook-b.sh');
    fs.writeFileSync(hookA, '#!/bin/sh\r\necho a\r\n', 'utf8');
    fs.writeFileSync(hookB, '#!/bin/sh\r\necho b\r\n', 'utf8');

    const items = [
      { key: 'hook-crlf:a', kind: 'hook-crlf', severity: 'warn', fixTier: 'safe-auto', title: 'CRLF hook A', path: hookA },
      { key: 'hook-crlf:b', kind: 'hook-crlf', severity: 'warn', fixTier: 'safe-auto', title: 'CRLF hook B', path: hookB },
      { key: 'config-secret:1', kind: 'config-secret', severity: 'error', fixTier: 'manual-guided', title: 'Secret in .mcp.json', path: path.join(tmp, '.mcp.json') },
    ];

    const state = createInitialTuiState({
      tab: 2,
      config: { viewMode: 'full', icons: 'ascii' },
      harnesses: [],
      doctorDiagnostics: { items, summary: { total: 3, errors: 1, warnings: 2, info: 0 } },
    });

    const notices = [];
    let modalRuns = 0;
    let backupCalls = 0;
    const core = {
      setNotice: (level, text) => notices.push({ level, text }),
      getActiveItem: () => items[state.selected[2] ?? 0],
      render: () => {},
      refreshAll: async () => {},
      resetTabSelection: () => {},
      invalidateInventory: () => {},
      runInModal: async (_title, fn) => {
        modalRuns++;
        return await fn(() => {}, new AbortController().signal);
      },
    };
    const services = {
      createBackup: async (_act, paths) => {
        backupCalls++;
        return { ok: true, snapshot: { id: 'tui-single-backup-1', entries: paths.map((p) => ({ path: p })), skipped: [] } };
      },
    };
    const actions = {};
    const ctx = { state, runtime: {}, services, core, actions, actionMenu: {} };
    Object.assign(actions, createDoctorBatchActions(ctx));

    // Global handler must NOT steal Space or g on Doctor tab
    assert.equal(await handleGlobalShortcutKeypress(ctx, ' ', { name: 'space' }), false);
    assert.equal(await handleViewKeypress(ctx, 'g', { name: 'g' }), false);

    // Space on fixable item toggles selection
    state.selected[2] = 0;
    assert.equal(await handleDoctorTabKeypress(ctx, ' ', { name: 'space' }), true);
    assert.equal(countDoctorBatchSelected(state), 1);

    // Master panel renders checkbox & [1 sel] chip, and footer verb switches to `fix selected (1)`
    const panelPlain = stripAnsi(buildDoctorMasterPanel(state, 100, 18).join('\n'));
    assert.match(panelPlain, /\[1 sel\]/);
    assert.deepEqual(getFooterPrimaryVerb(state, 'doctor', 1), ['f', 'fix selected (1)']);

    // `S` selects all fixable items (skips manual-guided config-secret)
    assert.equal(await handleDoctorTabKeypress(ctx, 'S', { name: 's', shift: true }), true);
    assert.equal(countDoctorBatchSelected(state), 2);
    assert.deepEqual(getSelectedDoctorBatchItems(state).map((i) => i.key).sort(), ['hook-crlf:a', 'hook-crlf:b']);

    // `g` opens group selector menu with Tier 1 Safe, MCP, Skills, PATH, Hooks, LSP, All Fixable
    assert.equal(await handleDoctorTabKeypress(ctx, 'g', { name: 'g' }), true);
    assert.equal(state.actionMenu?.title, 'Select Doctor Fix Group');
    const labels = state.actionMenu.actions.map((a) => a.label);
    assert.ok(labels.some((l) => /Tier 1 Safe/i.test(l)));
    assert.ok(labels.some((l) => /Hooks \(2 fixable\)/i.test(l)));
    const hooksAction = state.actionMenu.actions.find((a) => a.hint === 'hooks');
    state.actionMenu = null;
    hooksAction.run();
    assert.equal(countDoctorBatchSelected(state), 2);

    // `f` opens ONE confirmation modal for the selected batch
    assert.equal(await handleDoctorTabKeypress(ctx, 'f', { name: 'f' }), true);
    assert.ok(state.confirm, 'f must open ONE confirmation modal for selected batch');
    assert.match(state.confirm.title, /Apply 2 Selected Doctor Fix/i);

    // Confirming executes both fixes under ONE #259 backup and clears selection
    const confirmFn = state.confirm.onConfirm;
    state.confirm = null;
    await confirmFn();
    assert.equal(backupCalls, 1, 'TUI batch fix must create ONE #259 pre-mutation backup');
    assert.equal(modalRuns, 1, 'TUI batch fix must run in ONE modal');
    assert.equal(countDoctorBatchSelected(state), 0, 'Batch selection cleared after execution');
    assert.equal(fs.readFileSync(hookA, 'utf8').includes('\r\n'), false);
    assert.equal(fs.readFileSync(hookB, 'utf8').includes('\r\n'), false);

    // `E` opens work-safe offline export menu and writes strictly redacted 0600 bundle
    assert.equal(await handleDoctorTabKeypress(ctx, 'E', { name: 'E' }), true);
    assert.equal(state.actionMenu?.title, 'Export Work-Safe Offline Bundle');
    const exportPath = path.join(tmp, 'tui-export.json');
    const expRes = actions.exportDoctorBundleAction({ format: 'json', outputPath: exportPath, cwd: tmp, homeDir: tmp, errorEntries: [] });
    assert.equal(expRes.ok, true);
    assert.equal(expRes.redactionSelfCheck.passed, true);
    assert.equal(fs.existsSync(exportPath), true);
    assert.ok(notices.some((n) => n.level === 'ok' && /Redaction self-check PASSED/i.test(n.text)));
  } finally {
    rmTemp(tmp);
  }
});

// 8. Adversarial review regression tests (backup completeness, kindFilter, --select consent, schema keys, idempotent merge)

test('#687 review regressions: batch backup fails closed on missing/skipped entry, kindFilter scopes batch, --select prompts findings, schema keys do not false-positive, merge is idempotent', async () => {
  const tmp = makeTempDir('hm-687-r1-');
  try {
    const hookA = path.join(tmp, 'r1-hook.sh');
    const lockA = path.join(tmp, 'r1-stale.lock');
    fs.writeFileSync(hookA, '#!/bin/sh\r\necho hi\r\n', 'utf8');
    fs.writeFileSync(lockA, '999999', 'utf8');

    const diag = {
      items: [
        { key: 'hook-crlf:a', kind: 'hook-crlf', severity: 'warn', fixTier: 'safe-auto', title: 'CRLF hook', path: hookA },
        { key: 'stale-lock:a', kind: 'stale-lock', severity: 'warn', fixTier: 'safe-auto', title: 'Stale lock', path: lockA, removeLockTarget: { path: lockA } },
      ],
    };

    // 1. Batch backup fails closed when snapshot skips an asset or omits a requested entry
    const planned = await planDoctorFixes(diag, { cwd: tmp, isTrustedStaleLockPath: () => true });
    assert.equal(planned.planned.length, 2);
    const partialRes = await createSingleBackupDoctorBatch(planned.planned, {
      group: 'all',
      cwd: tmp,
      createBackup: async () => ({ ok: true, snapshot: { id: 'snap-partial', entries: [{ path: hookA }], skipped: [] } }),
    });
    assert.equal(partialRes.ok, false, 'Batch backup must fail closed when a target path is missing from snapshot.entries');
    const skippedRes = await createSingleBackupDoctorBatch(planned.planned, {
      group: 'all',
      cwd: tmp,
      createBackup: async () => ({
        ok: true,
        snapshot: { id: 'snap-skipped', entries: [{ path: hookA }, { path: lockA }], skipped: [{ path: lockA, reason: 'store-cap' }] },
      }),
    });
    assert.equal(skippedRes.ok, false, 'Batch backup must fail closed when snapshot.skipped is non-empty');

    // 2. `hm doctor --fix hook-crlf --batch --yes` honors kindFilter and leaves stale-lock untouched
    const scopedOut = await captureConsole(() =>
      runDoctorBatchFixCli(
        { flags: new Set(['--fix', '--batch', '--yes', '--json']), positional: ['hook-crlf'], appVersion: '3.0.0' },
        {
          diagnostics: diag,
          harnesses: [],
          targetCwd: tmp,
          homeDir: tmp,
          kindFilter: 'hook-crlf',
          effectiveFormat: 'json',
          dryRun: false,
          assumeYes: true,
          offline: true,
          isTrustedStaleLockPath: () => true,
          createBackup: async (_act, paths) => ({ ok: true, snapshot: { id: 'snap-kind-1', entries: paths.map((p) => ({ path: p })), skipped: [] } }),
        }
      )
    );
    const scopedJson = JSON.parse(scopedOut.stdout);
    assert.equal(scopedJson.ok, true);
    assert.equal(scopedJson.summary.applied, 1, 'Only hook-crlf should be applied');
    assert.equal(fs.existsSync(lockA), true, 'Unselected stale-lock must remain untouched');

    // 3. Repo named `skills` and username `darwin` do NOT false-positive redaction self-check
    const skillsDir = path.join(tmp, 'skills');
    fs.mkdirSync(path.join(skillsDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(skillsDir, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/anthropics/skills.git\n', 'utf8');
    const schemaSafe = buildOfflineDoctorBundle({
      homeDir: path.join(tmp, 'darwin'),
      cwd: skillsDir,
      username: 'darwin',
      hostname: 'testbox-01',
      platform: 'darwin',
      diagnostics: { items: [{ key: 'mcp-broken:1', kind: 'mcp-broken', severity: 'error', fixTier: 'manual-guided', title: 'Broken MCP server' }] },
      errorEntries: [],
    });
    assert.equal(schemaSafe.redactionSelfCheck.passed, true, `Schema keys/enums must not false-positive: ${schemaSafe.redactionSelfCheck.summary}`);

    // 4. `--upload --select` prompts for Doctor findings too (refusing prompt submits nothing)
    const bundleFile = path.join(tmp, 'select-bundle.json');
    assert.equal(writeOfflineDoctorBundle(bundleFile, schemaSafe.jsonText, schemaSafe.redactionSelfCheck).ok, true);
    const prompts = [];
    let submitCalls = 0;
    await captureConsole(() =>
      runDoctorImportCli(
        { flags: new Set(['--upload', '--select']), positional: ['import', bundleFile], stdin: { isTTY: true }, stdout: { isTTY: true }, stderr: { isTTY: true } },
        {
          config: { bugReportEnabled: true },
          env: {},
          checkGh: async () => ({ authenticated: true, ghCmd: 'gh' }),
          prompt: async (q) => {
            prompts.push(q);
            return false;
          },
          submit: async () => {
            submitCalls++;
            return { ok: true, issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/999' };
          },
        }
      )
    );
    assert.equal(prompts.length, 1, '--select must prompt for the error-severity Doctor finding');
    assert.equal(submitCalls, 0, 'Declining the --select prompt must not submit any GitHub issue');

    // 4b. `--upload --select` refuses under CI env even when streams report TTY
    await assert.rejects(
      () =>
        captureConsole(() =>
          runDoctorImportCli(
            { flags: new Set(['--upload', '--select']), positional: ['import', bundleFile], stdin: { isTTY: true }, stdout: { isTTY: true }, stderr: { isTTY: true } },
            {
              config: { bugReportEnabled: true },
              env: { CI: 'true' },
              checkGh: async () => ({ authenticated: true, ghCmd: 'gh' }),
              prompt: async () => true,
              submit: async () => ({ ok: true, issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/999' }),
            }
          )
        ),
      (err) => err?.code === 'INTERACTION_DISABLED' && err?.exitCode === 2
    );

    // 5. Re-importing the same bundle is idempotent on error count
    const cfgDir = path.join(tmp, 'cfg-idem');
    fs.mkdirSync(cfgDir, { recursive: true });
    const bundleWithErr = buildOfflineDoctorBundle({
      homeDir: tmp,
      cwd: tmp,
      diagnostics: { items: [] },
      errorEntries: [
        {
          id: 'cafebabe',
          fingerprint: 'cafebabe12345678',
          kind: 'cli-failure',
          source: 'cli',
          code: 'EIO',
          message: 'Transient I/O failure',
          subcommand: 'doctor',
          stack: [],
          count: 4,
          firstSeen: '2026-12-15T00:00:00.000Z',
          lastSeen: '2026-12-15T01:00:00.000Z',
          appVersion: '3.0.0',
          platform: 'darwin',
          state: 'new',
        },
      ],
    }).bundle;
    mergeImportedBundleErrors(bundleWithErr, { configDir: cfgDir });
    mergeImportedBundleErrors(bundleWithErr, { configDir: cfgDir });
    assert.equal(readErrorJournal({ configDir: cfgDir }).entries[0].count, 4, 'Repeated merge of same bundle must stay idempotent');
  } finally {
    rmTemp(tmp);
  }
});

test('#687 Round-2 regressions: hm-shadowed safety, dry-run merge, md+--json export, TUI auth/overwrite/footer, worktree .git, signal interception', async () => {
  const tmp = makeTempDir('hm-687-r2-');
  try {
    // 1. TUI excludes hm-shadowed from batch selection
    const hmShadowedItem = {
      key: 'hm-shadowed',
      kind: 'hm-shadowed',
      severity: 'warn',
      fixTier: 'confirm-with-diff',
      title: 'Multiple hm installs on PATH',
      installs: [
        { execPath: path.join(tmp, 'hm-a'), installType: 'npm', isActive: true, version: '2.15.0', removable: true },
        { execPath: path.join(tmp, 'hm-b'), installType: 'npm', isActive: false, version: '2.15.0', removable: true },
      ],
    };
    assert.equal(isDoctorItemBatchSelectable(hmShadowedItem), false, 'hm-shadowed must not be batch-selectable in TUI');

    // 2. CLI `--fix --batch --group path --yes` skips ambiguous hm-shadowed (and explicit `--fix hm-shadowed --batch --yes` throws UNSAFE_HM_SHADOWED_FIX)
    const fakeBinA = path.join(tmp, 'bin-a');
    const fakeBinB = path.join(tmp, 'bin-b');
    fs.mkdirSync(fakeBinA, { recursive: true });
    fs.mkdirSync(fakeBinB, { recursive: true });
    fs.writeFileSync(path.join(fakeBinA, 'hm'), '#!/bin/sh\n', 'utf8');
    fs.writeFileSync(path.join(fakeBinB, 'hm'), '#!/bin/sh\n', 'utf8');
    const ambiguousItem = {
      key: 'hm-shadowed',
      kind: 'hm-shadowed',
      severity: 'warn',
      fixTier: 'confirm-with-diff',
      title: 'Multiple hm installs on PATH',
      installs: [
        { execPath: path.join(fakeBinA, 'hm'), installDir: fakeBinA, installType: 'homebrew', isActive: false, version: '2.15.0' },
        { execPath: path.join(fakeBinB, 'hm'), installDir: fakeBinB, installType: 'npm', isActive: true, version: '2.14.0' },
      ],
    };
    const blanketOut = await captureConsole(() =>
      runDoctorBatchFixCli(
        { flags: new Set(['--fix', '--batch', '--group', '--yes', '--json']), cliGroup: 'path', positional: [] },
        {
          diagnostics: { items: [ambiguousItem] },
          harnesses: [],
          targetCwd: tmp,
          effectiveFormat: 'json',
          dryRun: false,
          assumeYes: true,
          offline: true,
        }
      )
    );
    const blanketJson = JSON.parse(blanketOut.stdout);
    assert.equal(blanketJson.summary.applied, 0, 'Ambiguous hm-shadowed must never auto-apply under blanket --batch --yes');
    assert.equal(blanketJson.skipped.some((s) => s.kind === 'hm-shadowed'), true);

    await assert.rejects(
      () =>
        runDoctorBatchFixCli(
          { flags: new Set(['--fix', '--batch', '--yes', '--json']), positional: ['hm-shadowed'] },
          {
            diagnostics: { items: [ambiguousItem] },
            harnesses: [],
            targetCwd: tmp,
            effectiveFormat: 'json',
            dryRun: true,
            assumeYes: true,
            offline: true,
            kindFilter: 'hm-shadowed',
          }
        ),
      (err) => err?.code === 'UNSAFE_HM_SHADOWED_FIX'
    );

    // 3. `hm doctor export -o report.md --json` writes Markdown to file and JSON summary to stdout
    const mdOutPath = path.join(tmp, 'report.md');
    const mdExpOut = await captureConsole(() =>
      runDoctorExportCli(
        { flags: new Set(['--json']), cliSavePath: mdOutPath, positional: ['export'], appVersion: '3.0.0' },
        {
          diagnostics: { items: [] },
          harnesses: [],
          errorEntries: [],
          targetCwd: tmp,
          homeDir: tmp,
          username: 'jdoe',
          hostname: 'box-01',
        }
      )
    );
    const mdSummary = JSON.parse(mdExpOut.stdout);
    assert.equal(mdSummary.format, 'md', '--json must not override .md output file format');
    assert.match(fs.readFileSync(mdOutPath, 'utf8'), /^# Harness Manager Offline Diagnostic Bundle/m);

    // 4. `hm errors import <bundle> --merge --dry-run` does NOT write errors.jsonl
    const dryCfgDir = path.join(tmp, 'dry-merge-cfg');
    fs.mkdirSync(dryCfgDir, { recursive: true });
    const errBundlePath = path.join(tmp, 'err-bundle.json');
    const builtErr = buildOfflineDoctorBundle({
      homeDir: tmp,
      cwd: tmp,
      diagnostics: { items: [] },
      errorEntries: [
        {
          id: 'deadbeef',
          fingerprint: 'deadbeef87654321',
          kind: 'cli-failure',
          source: 'cli',
          code: 'EACCES',
          message: 'Dry-run merge must not persist',
          subcommand: 'doctor',
          stack: [],
          count: 1,
          firstSeen: '2026-12-15T00:00:00.000Z',
          lastSeen: '2026-12-15T00:00:00.000Z',
          appVersion: '3.0.0',
          platform: 'darwin',
          state: 'new',
        },
      ],
    });
    assert.equal(writeOfflineDoctorBundle(errBundlePath, builtErr.jsonText, builtErr.redactionSelfCheck).ok, true);
    const dryMergeOut = await captureConsole(() =>
      cmdErrors(
        { flags: new Set(['--merge', '--dry-run', '--json']), positional: ['import', errBundlePath], noInput: true },
        { configDir: dryCfgDir }
      )
    );
    const dryMergeJson = JSON.parse(dryMergeOut.stdout);
    assert.equal(dryMergeJson.merge.dryRun, true);
    assert.equal(dryMergeJson.merge.added, 1);
    assert.equal(fs.existsSync(path.join(dryCfgDir, 'errors.jsonl')), false, '--merge --dry-run must NOT write errors.jsonl');

    // 5. TUI export checks authorizeMutation, defaults outside cwd under configDir/exports, and prompts before overwrite
    const state = createInitialTuiState();
    state.tempRevealedTab = 'doctor';
    state.tab = getVisibleTabs(state).findIndex((t) => t.id === 'doctor');
    state.doctorDiagnostics = {
      items: [
        { key: 'hook-crlf:1', kind: 'hook-crlf', severity: 'warn', fixTier: 'safe-auto', title: 'CRLF hook', path: path.join(tmp, 'h.sh') },
      ],
      summary: { total: 1, errors: 0, warnings: 1, info: 0 },
    };
    let authDenied = true;
    const batchActions = createDoctorBatchActions({
      state,
      runtime: {},
      services: { authorizeMutation: () => !authDenied },
      core: {
        setNotice: (kind, text) => { state.notice = { kind, text }; },
        getActiveItem: () => state.doctorDiagnostics.items[0],
        render: () => {},
        runInModal: async () => ({ ok: true }),
        refreshAll: async () => {},
      },
      actions: {},
    });
    const deniedRes = batchActions.exportDoctorBundleAction({ configDir: dryCfgDir, cwd: tmp });
    assert.equal(deniedRes.ok, false);
    assert.equal(deniedRes.code, 'UNAUTHORIZED');

    authDenied = false;
    const defaultExportRes = batchActions.exportDoctorBundleAction({ configDir: dryCfgDir, cwd: tmp, homeDir: tmp, username: 'jdoe', hostname: 'box-01' });
    assert.equal(defaultExportRes.ok, true);
    assert.equal(defaultExportRes.path.startsWith(path.join(dryCfgDir, 'exports')), true, 'Default TUI export must go under configDir/exports, not cwd');

    const overwritePromptRes = batchActions.exportDoctorBundleAction({ outputPath: defaultExportRes.path, configDir: dryCfgDir, cwd: tmp });
    assert.equal(overwritePromptRes.ok, false);
    assert.equal(overwritePromptRes.code, 'FILE_EXISTS');
    assert.ok(state.confirm, 'Existing export file must trigger overwrite confirmation dialog');

    // 6. Real buildFooter shows `fix selected (1)` when a Doctor item is batch-selected
    state.confirm = null;
    state.notice = null;
    batchActions.toggleDoctorBatchSelectCurrent();
    const footerPlain = stripAnsi(buildFooter(state, 100));
    assert.match(footerPlain, /fix selected \(1\)/i, `Doctor footer must show fix selected (1); got: ${footerPlain}`);

    // 7. Signal interception includes `hm doctor --all` and `hm doctor export`
    assert.equal(analyzeStartup(parseCliArgs(['doctor', '--all'])).shouldInterceptSignals, true);
    assert.equal(analyzeStartup(parseCliArgs(['doctor', 'export', '-o', 'out.json'])).shouldInterceptSignals, true);

    // 8. Worktree `.git` pointer file resolves remote org/repo names
    const mainGitDir = path.join(tmp, 'main-repo', '.git');
    const wtGitDir = path.join(mainGitDir, 'worktrees', 'wt1');
    const wtRoot = path.join(tmp, 'my-worktree');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.mkdirSync(wtRoot, { recursive: true });
    fs.writeFileSync(path.join(mainGitDir, 'config'), '[remote "origin"]\n\turl = git@github.com:secret-corp-org/payroll-engine.git\n', 'utf8');
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8');
    fs.writeFileSync(path.join(wtRoot, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');
    const wtCtx = collectEnterpriseRedactionContext({ homeDir: tmp, cwd: wtRoot, username: 'jdoe', hostname: 'box-01' });
    assert.equal(wtCtx.workNames.includes('secret-corp-org'), true, 'Worktree .git pointer must discover remote org');
    assert.equal(wtCtx.workNames.includes('payroll-engine'), true, 'Worktree .git pointer must discover remote repo');
  } finally {
    rmTemp(tmp);
  }
});

test('#687 Round-3 regressions: per-kind batch backup targets, workspace-under-home & Windows JSON redaction, single-bucket summary, sanitized imported self-check', async () => {
  const tmp = makeTempDir('hm-687-r3-');
  try {
    // 1. collectBatchBackupTargets NEVER collects PATH bin dirs or cache-bloat cacheDirs
    const fakeBin = path.join(tmp, 'local-bin');
    const fakeCache = path.join(tmp, 'big-cache');
    const hookFile = path.join(tmp, 'hook.sh');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(fakeCache, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, 'tool'), 'binary', 'utf8');
    fs.writeFileSync(path.join(fakeCache, 'blob.bin'), 'cache', 'utf8');
    fs.writeFileSync(hookFile, '#!/bin/sh\r\necho hi\r\n', 'utf8');

    const collected = await collectBatchBackupTargets(
      [
        { status: 'planned', kind: 'path', targetPath: fakeBin },
        { status: 'planned', kind: 'lsp-off-path', targetPath: fakeBin },
        { status: 'planned', kind: 'cache-bloat', targetPath: fakeCache, cacheDirs: [fakeCache] },
        { status: 'planned', kind: 'hook-crlf', targetPath: hookFile },
      ],
      { homeDir: tmp, cwd: tmp }
    );
    assert.equal(collected.targetPaths.includes(fakeBin), false, 'PATH bin dir must NEVER be added to batch backup targets');
    assert.equal(collected.targetPaths.includes(fakeCache), false, 'cache-bloat dir must NEVER be added to batch backup targets');
    assert.equal(collected.targetPaths.includes(hookFile), true, 'Regular hook file must be included in batch backup targets');

    // 2. Workspace inside homeDir is redacted to <workspace> (NOT ~/clients/acme/payments) and self-check catches ~/clients/acme/payments
    const homeDir = '/Users/alice';
    const wsDir = '/Users/alice/clients/acme/payments';
    const wsCtx = collectEnterpriseRedactionContext({ homeDir, cwd: wsDir, username: 'alice', hostname: 'corp-mac-7' });
    const redactedWs = redactEnterpriseText(`Config error at ${wsDir}/.mcp.json and ~/clients/acme/payments/rules.md`, wsCtx);
    assert.equal(redactedWs.includes('acme'), false, `Parent workspace folder leaked: ${redactedWs}`);
    assert.equal(redactedWs.includes('payments'), false, `Workspace repo folder leaked: ${redactedWs}`);
    assert.equal(redactedWs.includes('<workspace>/.mcp.json'), true);
    assert.equal(redactedWs.includes('<workspace>/rules.md'), true);

    const leakedTildeCheck = verifyBundleRedaction('{"path":"~/clients/acme/payments/.mcp.json"}', wsCtx);
    assert.equal(leakedTildeCheck.passed, false, 'Self-check must catch ~/relative workspace leaks');
    assert.ok(leakedTildeCheck.checks.homeAndWorkspacePaths.leaksFound > 0);

    // 3. Windows JSON-escaped path (`C:\\Users\\alice\\...`) is caught by verifyBundleRedaction
    const winCtx = collectEnterpriseRedactionContext({
      homeDir: 'C:\\Users\\alice',
      cwd: 'C:\\Users\\alice\\clients\\acme\\payments',
      username: 'alice',
      hostname: 'WIN-CORP-9',
    });
    const rawWinJson = JSON.stringify({ findings: [{ path: 'C:\\Users\\alice\\clients\\acme\\payments\\.mcp.json' }] });
    const winCheckWithBundle = verifyBundleRedaction(rawWinJson, winCtx, {
      bundle: { findings: [{ path: 'C:\\Users\\alice\\clients\\acme\\payments\\.mcp.json' }] },
    });
    assert.equal(winCheckWithBundle.passed, false, 'Self-check must catch Windows paths in JSON bundle');
    assert.ok(winCheckWithBundle.checks.homeAndWorkspacePaths.leaksFound > 0);
    const winCheckRaw = verifyBundleRedaction(rawWinJson, winCtx);
    assert.equal(winCheckRaw.passed, false, 'Self-check must catch JSON-escaped Windows paths even without opts.bundle');

    // 4. groupDoctorItemsForSummary assigns lsp-off-path to a single primary group (no double-counting)
    const grouped = groupDoctorItemsForSummary([
      { kind: 'lsp-off-path', severity: 'warn', fixTier: 'safe-auto' },
      { kind: 'hook-crlf', severity: 'warn', fixTier: 'safe-auto' },
    ]);
    const groupSum = Object.values(grouped.byGroup).reduce((a, b) => a + b, 0);
    assert.equal(groupSum, 2, 'byGroup counts must sum to total without double-counting lsp-off-path');

    // 5. readAndParseDoctorBundle sanitizes untrusted redactionSelfCheck fields
    const untrustedBundlePath = path.join(tmp, 'untrusted-selfcheck.json');
    fs.writeFileSync(
      untrustedBundlePath,
      JSON.stringify({
        schemaVersion: 1,
        bundleType: BUNDLE_TYPE,
        bundleVersion: BUNDLE_VERSION,
        generatedAt: '2026-12-16T00:00:00.000Z',
        environment: { hmVersion: '3.0.0', platform: 'darwin', arch: 'arm64', nodeVersion: 'v22.0.0', installedHarnesses: [] },
        summary: { totalFindings: 0 },
        findings: [],
        nativeDoctors: [],
        errorJournal: { totalRecorded: 0, unfiledCount: 0, entries: [] },
        redactionSelfCheck: {
          passed: true,
          checkedAt: '2026-12-16T00:00:00.000Z',
          totalLeaks: 0,
          summary: 'Clean with email leak@corp.internal',
          injectedExtra: 'should-be-dropped',
        },
      }),
      'utf8'
    );
    const parsed = readAndParseDoctorBundle(untrustedBundlePath);
    assert.equal(parsed.ok, true);
    assert.equal('injectedExtra' in parsed.bundle.redactionSelfCheck, false, 'Arbitrary properties on redactionSelfCheck must be dropped');
    assert.equal(parsed.bundle.redactionSelfCheck.summary.includes('leak@corp.internal'), false, 'redactionSelfCheck.summary must be redacted on import');

    // 6. settings.local.json is NOT falsely mangled by CORP_HOST_RE, while corp.internal hosts ARE redacted
    const localSettingsOut = redactEnterpriseText('Config ~/.claude/settings.local.json and https://git.acme.internal/org/repo', wsCtx);
    assert.equal(localSettingsOut.includes('settings.local.json'), true, `settings.local.json must stay intact: ${localSettingsOut}`);
    assert.equal(localSettingsOut.includes('git.acme.internal'), false, `Corporate internal host must still be redacted: ${localSettingsOut}`);

    // 7. createSingleBackupDoctorBatch NEVER pre-sets batches.duplicate.result / batches.repair.result / batches.path.result
    const mixedBatch = await createSingleBackupDoctorBatch(
      [
        { status: 'planned', kind: 'hook-crlf', targetPath: hookFile },
        { status: 'planned', kind: 'duplicate', harnessId: 'claude' },
        { status: 'planned', kind: 'path', targetPath: fakeBin },
      ],
      {
        homeDir: tmp,
        cwd: tmp,
        createBackup: async (_act, paths) => ({ ok: true, snapshot: { id: 'snap-mixed-1', entries: paths.map((p) => ({ path: p })), skipped: [] } }),
      }
    );
    assert.equal(mixedBatch.ok, true);
    assert.equal(mixedBatch.batches.duplicate?.result ?? null, null, 'duplicate batch result must remain null so withDiscoveryFailures runs');
    assert.equal(mixedBatch.batches.path?.result ?? null, null, 'path batch result must remain null so symlinked dotfiles work');

    // 8. `hm doctor export --dry-run` is rejected with exit code 2
    const badExportFlag = runCli(['doctor', 'export', '-o', path.join(tmp, 'never.json'), '--dry-run']);
    assert.equal(badExportFlag.status, 2);
    assert.equal(fs.existsSync(path.join(tmp, 'never.json')), false);

    // 9. Non-cwd work repo paths (`~/work/acme-billing/.mcp.json`), `(project: acme-billing)` labels,
    //    and `~/.claude/projects/-Users-alice-work-acme-billing` slugs are scrubbed & self-checked!
    const foreignCtx = collectEnterpriseRedactionContext({ homeDir: '/Users/alice', cwd: '/Users/alice', username: 'alice', hostname: 'box-1' });
    const foreignBundle = buildOfflineDoctorBundle({
      homeDir: '/Users/alice',
      cwd: '/Users/alice',
      username: 'alice',
      hostname: 'box-1',
      diagnostics: {
        items: [
          {
            key: 'mcp-broken:billing',
            kind: 'mcp-broken',
            severity: 'error',
            fixTier: 'manual-guided',
            title: 'MCP server billing-db (project: acme-billing)',
            detail: 'Failed reading /Users/alice/work/acme-billing/.mcp.json and ~/.claude/projects/-Users-alice-work-acme-billing/memory',
            path: '/Users/alice/work/acme-billing/.mcp.json',
          },
        ],
      },
      errorEntries: [],
    });
    assert.equal(foreignBundle.redactionSelfCheck.passed, true, `Foreign work repo bundle must pass redaction: ${foreignBundle.redactionSelfCheck.summary}`);
    assert.equal(foreignBundle.jsonText.includes('acme-billing'), false, `Foreign work repo leaked: ${foreignBundle.jsonText}`);
    assert.equal(foreignBundle.jsonText.includes('<redacted-path>/.mcp.json'), true);
    assert.equal(foreignBundle.jsonText.includes('(project: <redacted-project>)'), true);
    assert.equal(foreignBundle.jsonText.includes('projects/<redacted-project>'), true);

    assert.equal(verifyBundleRedaction('{"path":"~/work/acme-billing/.mcp.json"}', foreignCtx).passed, false, 'Self-check must catch non-dot ~/work/... path');
    assert.equal(verifyBundleRedaction('{"title":"MCP (project: acme-billing)"}', foreignCtx).passed, false, 'Self-check must catch unredacted (project: ...) label');
    assert.equal(verifyBundleRedaction('{"path":"~/.claude/projects/-Users-alice-work-acme-billing"}', foreignCtx).passed, false, 'Self-check must catch encoded Claude project slug');

    // 10. `--merge --upload` fails precondition (e.g. offline) WITHOUT mutating errors.jsonl
    const atomicCfg = path.join(tmp, 'atomic-merge-cfg');
    fs.mkdirSync(atomicCfg, { recursive: true });
    const offlineBundleFile = path.join(tmp, 'offline-merge-bundle.json');
    const builtAtomic = buildOfflineDoctorBundle({
      homeDir: tmp,
      cwd: tmp,
      diagnostics: { items: [] },
      errorEntries: [
        {
          id: '11223344',
          fingerprint: '11223344aabbccdd',
          kind: 'cli-failure',
          source: 'cli',
          code: 'EIO',
          message: 'Must not merge if upload fails precondition',
          subcommand: 'doctor',
          stack: [],
          count: 1,
          firstSeen: '2026-12-15T00:00:00.000Z',
          lastSeen: '2026-12-15T00:00:00.000Z',
          appVersion: '3.0.0',
          platform: 'darwin',
          state: 'new',
        },
      ],
    });
    assert.equal(writeOfflineDoctorBundle(offlineBundleFile, builtAtomic.jsonText, builtAtomic.redactionSelfCheck).ok, true);
    await assert.rejects(
      () =>
        cmdErrors(
          { flags: new Set(['--merge', '--upload', '--yes', '--json']), positional: ['import', offlineBundleFile], noInput: true },
          { configDir: atomicCfg, env: { HM_OFFLINE: '1' }, config: { bugReportEnabled: true } }
        ),
      (err) => err?.code === 'OFFLINE'
    );
    assert.equal(fs.existsSync(path.join(atomicCfg, 'errors.jsonl')), false, 'Failed --upload precondition must not leave merged entries in errors.jsonl');

    // 11. Generic corporate public-domain URLs & DNS error FQDNs are redacted & self-checked
    const corpUrlBundle = buildOfflineDoctorBundle({
      homeDir: '/Users/alice',
      cwd: '/Users/alice',
      username: 'alice',
      hostname: 'box-1',
      diagnostics: {
        items: [
          {
            key: 'mcp-live-error:corp',
            kind: 'mcp-live-error',
            severity: 'error',
            fixTier: 'manual-guided',
            title: 'MCP probe failed for https://mcp.acmecorp.io/sse',
            detail: 'getaddrinfo ENOTFOUND mcp.acme-corp.com while fetching https://code.acme.com/team/billing-svc (ok: https://github.com/littledog-inds/harness-mgr)',
          },
        ],
      },
      errorEntries: [],
    });
    assert.equal(corpUrlBundle.redactionSelfCheck.passed, true, `Corp URL bundle must pass self-check: ${corpUrlBundle.redactionSelfCheck.summary}`);
    const corpFinding = corpUrlBundle.bundle.findings[0];
    assert.equal(corpFinding.title, 'MCP probe failed for https://[REDACTED_HOST]');
    assert.equal(
      corpFinding.detail,
      'getaddrinfo ENOTFOUND [REDACTED_HOST] while fetching https://[REDACTED_HOST] (ok: https://github.com/littledog-inds/harness-mgr)'
    );
    const serializedUrls = [...corpUrlBundle.jsonText.matchAll(/https?:\/\/[^\s"'`),;]+/gi)]
      .map((m) => m[0])
      .filter((u) => u !== 'https://[REDACTED_HOST]');
    assert.equal(serializedUrls.length, 1, 'Only the allowlisted public repo URL should remain unredacted');
    const parsedAllowedUrl = new URL(serializedUrls[0]);
    assert.equal(parsedAllowedUrl.protocol, 'https:');
    assert.equal(parsedAllowedUrl.hostname, 'github.com');
    assert.equal(parsedAllowedUrl.pathname, '/littledog-inds/harness-mgr');
    assert.equal(/\bacme(?:corp|-corp)?\b/i.test(corpUrlBundle.jsonText), false, 'Corporate domain tokens must be redacted');
    assert.equal(corpUrlBundle.jsonText.includes('billing-svc'), false);

    assert.equal(verifyBundleRedaction('{"detail":"https://mcp.acmecorp.io/sse"}', foreignCtx).passed, false, 'Self-check must catch non-allowlisted URL hosts');
    assert.equal(verifyBundleRedaction('{"detail":"getaddrinfo ENOTFOUND mcp.acme-corp.com"}', foreignCtx).passed, false, 'Self-check must catch bare non-allowlisted DNS FQDNs');

    // 12. `outside-root` skip in batch backup falls back to per-fix backup instead of aborting unrelated fixes
    const fallbackRes = await createSingleBackupDoctorBatch(
      [
        { status: 'planned', kind: 'hook-crlf', targetPath: hookFile },
        { status: 'planned', kind: 'hook-crlf', targetPath: path.join(fakeBin, 'tool') },
      ],
      {
        homeDir: tmp,
        cwd: tmp,
        createBackup: async () => ({
          ok: true,
          snapshot: {
            id: 'snap-fallback-1',
            entries: [{ path: hookFile }],
            skipped: [{ path: path.join(fakeBin, 'tool'), reason: 'outside-root' }],
          },
        }),
      }
    );
    assert.equal(fallbackRes.ok, true, 'outside-root skip must not abort unrelated fixes in the batch');
    assert.equal(fallbackRes.batches.sharedBatchBackup.capturedPaths.size, 1);

    // 13. Upload-only flags (`--select`) without `--upload` are rejected on import
    await assert.rejects(
      () => cmdErrors({ flags: new Set(['--select']), positional: ['import', offlineBundleFile], noInput: true }, { configDir: atomicCfg }),
      (err) => err?.code === 'INVALID_OPTION'
    );
  } finally {
    rmTemp(tmp);
  }
});

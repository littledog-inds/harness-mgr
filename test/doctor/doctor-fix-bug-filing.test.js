import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  collectDoctorFixFailurePackets,
  applyRollbackToFailurePackets,
  formatDoctorFixModalHint,
  groupDoctorFixFailuresByRule,
} from '../../src/doctor/fix-failure-packets.js';
import { buildBugReportDraft } from '../../src/bug-report.js';
import { runDoctorFixCli } from '../../src/cli/doctor.js';
import { validateCliJsonPayload } from '../../src/json-contracts.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { createDoctorFixActions } from '../../src/tui/actions/doctor-fixes.js';
import { openDoctorRollbackModal, maybeOpenTuiDoctorBatchSummary } from '../../src/tui/doctor-verify.js';
import { BugReportController } from '../../src/tui/actions/bug-report.js';
import { handleConfirmModalKeypress } from '../../src/tui/keypress/list-modals.js';
import { handleBugReportModalKeypress } from '../../src/tui/keypress/bug-report-modal.js';
import { handleRunModalKeypress } from '../../src/tui/keypress/run-modal.js';
import { buildConfirmModal, renderBugReportModal, renderLogModal } from '../../src/tui/modals.js';
import { stripAnsi } from '../../src/ansi.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function captureConsole(fn, { captureStdoutStrings = false } = {}) {
  const logs = [];
  const errs = [];
  const origLog = console.log;
  const origErr = console.error;
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  console.log = (...args) => logs.push(args.map((a) => String(a)).join(' '));
  console.error = (...args) => errs.push(args.map((a) => String(a)).join(' '));
  if (captureStdoutStrings) {
    process.stdout.write = (chunk, ...rest) => {
      if (typeof chunk === 'string') {
        logs.push(chunk);
        return true;
      }
      return origStdoutWrite(chunk, ...rest);
    };
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      console.log = origLog;
      console.error = origErr;
      process.stdout.write = origStdoutWrite;
    })
    .then(
      (res) => ({ ok: true, res, stdout: logs.join('\n'), stderr: errs.join('\n') }),
      (err) => ({ ok: false, err, stdout: logs.join('\n'), stderr: errs.join('\n') })
    );
}

test('#1028: collectDoctorFixFailurePackets captures apply, verification-failed, still-detected, and unattributed failures with strict redaction', () => {
  const fakeHome = '/Users/secretperson';
  const apiKey = `sk-ant-api03-${'abcd1234'.repeat(3)}`;
  const ghToken = `ghp_${'abcd1234'.repeat(4)}`;
  const jwt = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'abcd1234'.repeat(5)].join('.');

  const packets = collectDoctorFixFailurePackets(
    {
      failed: [
        {
          plan: {
            kind: 'auth-perms',
            ruleId: 'auth-perms',
            fixTier: 'safe-auto',
            fixAction: 'chmod-0600',
            title: 'Tighten permissions on /Users/secretperson/.claude/credentials.json',
            targetPath: `${fakeHome}/.claude/credentials.json`,
          },
          result: {
            ok: false,
            status: 'failed',
            kind: 'auth-perms',
            error: `EACCES opening ${fakeHome}/.claude/credentials.json with Authorization: Bearer ${apiKey}`,
            stderr: `token=${ghToken}\nurl=https://admin:hunter2@api.example.com/v1?api_key=${apiKey}`,
          },
        },
        {
          plan: { kind: 'stale-lock', title: 'Cancelled fix' },
          result: { ok: false, status: 'cancelled', kind: 'stale-lock' },
        },
      ],
      verificationBatch: {
        ok: false,
        items: [
          {
            kind: 'config-syntax',
            ruleId: 'config-syntax:json',
            fixTier: 'safe-auto',
            fixAction: 'remove-trailing-comma',
            title: 'Passing static fix',
            targetPath: `${fakeHome}/.claude/settings.json`,
            backupId: 'snap-pass',
            verification: { ok: true, verificationStatus: 'verified-static', syntaxOk: true, targetCleared: true },
          },
          {
            kind: 'lsp-unwired',
            ruleId: 'lsp-unwired',
            fixTier: 'safe-auto',
            fixAction: 'wire-lsp',
            title: 'Wire pyright into Claude',
            harness: 'claude',
            serverId: 'pyright',
            targetPath: `${fakeHome}/.claude/plugins/pyright.json`,
            backupId: 'snap-lsp-fail',
            verification: {
              ok: false,
              verificationStatus: 'verification-failed',
              verificationDetail: `LSP pyright handshake failed: invalid jwt ${jwt}`,
              syntaxOk: true,
              targetCleared: true,
              restoreCommand: 'hm backup restore snap-lsp-fail',
              issues: [`LSP pyright crashed reading ${fakeHome}/proj/secret.env`],
              liveChecks: {
                lsp: [{ serverId: 'pyright', status: 'error', error: `stderr: ${apiKey} at C:\\Users\\winuser\\app\\pyright.exe` }],
                mcp: [{ serverId: 'github', harnessId: 'claude', status: 'timeout', error: `MCP auth failed for ${ghToken}` }],
                harnesses: [{ harness: 'claude', status: 'error', error: `claude rejected /home/linuxuser/.claude/settings.json` }],
              },
            },
          },
          {
            kind: 'hook-hygiene',
            ruleId: 'hook-hygiene:missing-timeout-claude',
            fixTier: 'safe-auto',
            fixAction: 'set-hook-timeout',
            title: 'Add timeout to Claude hook',
            harness: 'claude',
            targetPath: `${fakeHome}/.claude/settings.json`,
            backupId: 'snap-hook-still',
            verification: {
              ok: false,
              verificationStatus: 'verification-failed',
              verificationDetail: 'Targeted Doctor finding (hook-hygiene:claude) did not clear after applying fix',
              syntaxOk: true,
              targetCleared: false,
              issues: ['Targeted Doctor finding (hook-hygiene:claude) did not clear after applying fix'],
              liveChecks: { lsp: [], mcp: [], harnesses: [] },
            },
          },
        ],
        summary: {
          total: 3,
          verifiedLive: 0,
          verifiedStatic: 1,
          verificationFailed: 2,
          unattributedNewErrors: [
            { kind: 'config-syntax', key: 'cfg:new', title: `Broken JSON at ${fakeHome}/.codex/config.json` },
          ],
        },
      },
    },
    {
      homeDir: fakeHome,
      appVersion: '2.16.0',
      platform: 'linux',
      arch: 'x64',
      nodeVersion: 'v22.14.0',
      isWsl: true,
      wslDistro: 'Ubuntu-24.04',
    }
  );

  // Cancelled and passing items excluded; 4 failure packets captured.
  assert.equal(packets.length, 4);

  const [applyPkt, verPkt, stillPkt, batchErrPkt] = packets;
  assert.equal(applyPkt.failureStage, 'apply');
  assert.equal(applyPkt.verificationStatus, 'apply-failed');
  assert.equal(applyPkt.ruleId, 'auth-perms');
  assert.equal(applyPkt.fixTier, 'safe-auto');
  assert.equal(applyPkt.fixAction, 'chmod-0600');
  assert.equal(applyPkt.targetPath, '~/.claude/credentials.json');
  assert.equal(applyPkt.rollbackStatus, 'not-available');
  assert.equal(applyPkt.hmVersion, '2.16.0');
  assert.deepEqual(applyPkt.os, {
    platform: 'linux',
    arch: 'x64',
    nodeVersion: 'v22.14.0',
    isWsl: true,
    wslDistro: 'Ubuntu-24.04',
  });

  assert.equal(verPkt.failureStage, 'verification');
  assert.equal(verPkt.verificationStatus, 'verification-failed');
  assert.equal(verPkt.rollbackStatus, 'not-attempted');
  assert.ok(verPkt.verifierOutput.some((l) => l.includes('LSP pyright')));
  assert.ok(verPkt.verifierOutput.some((l) => l.includes('MCP github')));
  assert.ok(verPkt.verifierOutput.some((l) => l.includes('Harness claude')));

  assert.equal(stillPkt.failureStage, 'still-detected');
  assert.equal(stillPkt.verificationStatus, 'still-detected');
  assert.equal(stillPkt.stillDetected, true);
  assert.equal(stillPkt.ruleId, 'hook-hygiene:missing-timeout-claude');

  assert.equal(batchErrPkt.fixAction, 'batch-verify');
  assert.equal(batchErrPkt.verificationStatus, 'verification-failed');

  // Strict secret + cross-platform home path redaction across the ENTIRE serialized packet set.
  const serialized = JSON.stringify(packets);
  for (const forbidden of [apiKey, ghToken, jwt, 'hunter2', 'secretperson', 'winuser', 'linuxuser']) {
    assert.ok(!serialized.includes(forbidden), `Packet leaked sensitive string: ${forbidden}`);
  }

  // Rollback status updates propagate accurately.
  const updated = applyRollbackToFailurePackets(
    packets,
    {
      ok: false,
      mode: 'failed',
      restored: [{ backupId: 'snap-lsp-fail' }],
      failed: [{ backupId: 'snap-hook-still', error: `Permission denied on ${fakeHome}/.claude/settings.json with ${apiKey}` }],
      unrestorable: [],
    },
    { homeDir: fakeHome }
  );
  assert.equal(updated[1].rollbackStatus, 'rolled-back');
  assert.equal(updated[2].rollbackStatus, 'rollback-failed');
  assert.ok(!String(updated[2].rollbackDetail).includes(apiKey));
  assert.ok(!String(updated[2].rollbackDetail).includes('secretperson'));

  // Shared-snapshot per-target rollback matching: only the target that failed gets rollback-failed;
  // the sibling target in the same snapshot that succeeded gets rolled-back.
  const sharedPackets = collectDoctorFixFailurePackets(
    {
      verificationBatch: {
        ok: false,
        items: [
          {
            kind: 'config-syntax',
            ruleId: 'config-syntax:json',
            targetPath: `${fakeHome}/.claude/a.json`,
            targetPaths: [`${fakeHome}/.claude/a.json`],
            backupId: 'snap-shared',
            verification: { ok: false, verificationStatus: 'verification-failed', verificationDetail: 'bad a' },
          },
          {
            kind: 'config-syntax',
            ruleId: 'config-syntax:json',
            targetPath: `${fakeHome}/.claude/b.json`,
            targetPaths: [`${fakeHome}/.claude/b.json`],
            backupId: 'snap-shared',
            verification: { ok: false, verificationStatus: 'verification-failed', verificationDetail: 'bad b' },
          },
        ],
      },
    },
    { homeDir: fakeHome }
  );
  const sharedUpdated = applyRollbackToFailurePackets(
    sharedPackets,
    {
      ok: false,
      mode: 'failed',
      restored: [{ backupId: 'snap-shared', targetPath: `${fakeHome}/.claude/a.json`, restored: [`${fakeHome}/.claude/a.json`] }],
      failed: [{ backupId: 'snap-shared', targetPath: `${fakeHome}/.claude/b.json`, error: 'EACCES on b.json' }],
      unrestorable: [],
    },
    { homeDir: fakeHome }
  );
  assert.equal(sharedUpdated[0].rollbackStatus, 'rolled-back', 'target A restored in shared snapshot must be rolled-back');
  assert.equal(sharedUpdated[1].rollbackStatus, 'rollback-failed', 'target B failed in shared snapshot must be rollback-failed');

  // Grouping by ruleId consolidates multi-target failures under one rule without duplicating rule entries.
  const grouped = groupDoctorFixFailuresByRule([...sharedPackets, applyPkt]);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].ruleId, 'config-syntax:json');
  assert.equal(grouped[0].packets.length, 2);
  assert.equal(grouped[1].ruleId, 'auth-perms');
  assert.equal(grouped[1].packets.length, 1);

  // Skipped/unrestorable rollback target takes precedence over step-level restored success;
  // settings-only restriction is preserved across unrelated batch rollbacks.
  const partialRestorePackets = collectDoctorFixFailurePackets(
    {
      verificationBatch: {
        ok: false,
        items: [
          {
            kind: 'config-syntax',
            ruleId: 'config-syntax:json',
            targetPath: `${fakeHome}/.claude/skipped.json`,
            targetPaths: [`${fakeHome}/.claude/skipped.json`],
            backupId: 'snap-partial',
            verification: { ok: false, verificationStatus: 'verification-failed', verificationDetail: 'bad' },
          },
          {
            kind: 'lsp-broken',
            ruleId: 'lsp-broken',
            targetPath: `${fakeHome}/.claude/lsp.json`,
            backupId: 'snap-lsp-settings',
            result: { settingsBackupOnly: true },
            verification: { ok: false, verificationStatus: 'verification-failed', verificationDetail: 'broken lsp' },
          },
        ],
      },
    },
    { homeDir: fakeHome }
  );
  assert.equal(partialRestorePackets[1].rollbackStatus, 'settings-only');
  const afterPartial = applyRollbackToFailurePackets(
    partialRestorePackets,
    {
      ok: false,
      mode: 'failed',
      restored: [{ backupId: 'snap-partial', targetPath: `${fakeHome}/.claude/skipped.json`, restored: [`${fakeHome}/.claude/other.json`] }],
      failed: [],
      unrestorable: [{ kind: 'config-syntax', path: `${fakeHome}/.claude/skipped.json`, reason: 'Snapshot entry skipped during restore' }],
    },
    { homeDir: fakeHome }
  );
  assert.equal(afterPartial[0].rollbackStatus, 'not-available', 'unrestorable path must beat step-level restored match');
  assert.equal(afterPartial[1].rollbackStatus, 'settings-only', 'settings-only restriction must survive batch rollback');

  // Combined text fix attributes still-detected failures to the specific remaining rule in combinedRules.
  const combinedPackets = collectDoctorFixFailurePackets(
    {
      verificationBatch: {
        ok: false,
        items: [
          {
            kind: 'config-syntax',
            ruleId: 'config-syntax:json',
            targetPath: `${fakeHome}/.claude/settings.json`,
            plan: {
              combinedRules: [
                { kind: 'config-syntax', ruleId: 'config-syntax:json', key: 'cfg:1', fixAction: 'remove-trailing-comma' },
                { kind: 'hook-hygiene', ruleId: 'hook-hygiene:missing-timeout-claude', key: 'hook:2', fixAction: 'set-hook-timeout' },
              ],
            },
            verification: {
              ok: false,
              verificationStatus: 'verification-failed',
              syntaxOk: true,
              targetCleared: false,
              issues: ['Targeted Doctor finding (hook:2) did not clear after applying fix'],
              liveChecks: { lsp: [], mcp: [], harnesses: [] },
            },
          },
        ],
      },
    },
    { homeDir: fakeHome }
  );
  assert.equal(combinedPackets.length, 1);
  assert.equal(combinedPackets[0].ruleId, 'hook-hygiene:missing-timeout-claude');
  assert.equal(combinedPackets[0].fixAction, 'set-hook-timeout');

  // R3: Combined finding key containing parentheses still attributes only the remaining rule.
  const parenKey = 'hook-hygiene:/Users/Jane Smith/proj (2)/settings.json';
  const parenCombined = collectDoctorFixFailurePackets(
    {
      verificationBatch: {
        ok: false,
        items: [
          {
            kind: 'config-syntax',
            ruleId: 'config-syntax:json',
            targetPath: '/Users/Jane Smith/proj (2)/settings.json',
            plan: {
              combinedRules: [
                { kind: 'config-syntax', ruleId: 'config-syntax:json', key: 'cfg:paren', fixAction: 'remove-trailing-comma' },
                { kind: 'hook-hygiene', ruleId: 'hook-hygiene:missing-timeout-claude', key: parenKey, fixAction: 'set-hook-timeout' },
              ],
            },
            verification: {
              ok: false,
              verificationStatus: 'verification-failed',
              syntaxOk: true,
              targetCleared: false,
              issues: [`Targeted Doctor finding (${parenKey}) did not clear after applying fix`],
              liveChecks: { lsp: [], mcp: [], harnesses: [] },
            },
          },
        ],
      },
    },
    { homeDir: '/Users/otheruser' }
  );
  assert.equal(parenCombined.length, 1);
  assert.equal(parenCombined[0].ruleId, 'hook-hygiene:missing-timeout-claude');
  // R3: Complete profile name with spaces (/Users/Jane Smith) is masked with zero surname leak.
  const parenJson = JSON.stringify(parenCombined);
  assert.ok(!parenJson.includes('Jane'), 'must redact first name in spaced profile');
  assert.ok(!parenJson.includes('Smith'), 'must redact surname in spaced profile');

  // R3: Manifest-only unrestorable entry matched via non-enumerable correlation key (never serialized).
  const keyCorrPackets = collectDoctorFixFailurePackets(
    {
      verificationBatch: {
        ok: false,
        items: [
          {
            key: 'state-bloat:claude',
            kind: 'state-bloat',
            ruleId: 'state-bloat',
            targetPath: `${fakeHome}/.claude/state.json`,
            backupId: 'snap-manifest-only',
            verification: { ok: false, verificationStatus: 'verification-failed', verificationDetail: 'bad' },
          },
        ],
      },
    },
    { homeDir: fakeHome }
  );
  assert.equal(Object.keys(keyCorrPackets[0]).includes('__findingKey'), false, 'raw finding key must not serialize');
  const keyCorrAfter = applyRollbackToFailurePackets(
    keyCorrPackets,
    {
      ok: false,
      mode: 'failed',
      restored: [{ backupId: 'snap-manifest-only', targetPath: `${fakeHome}/.claude/state.json`, restored: [`${fakeHome}/.claude/state.json`] }],
      failed: [],
      unrestorable: [{ kind: 'state-bloat', key: 'state-bloat:claude', reason: '2 pruned entry(ies) were manifest-only' }],
    },
    { homeDir: fakeHome }
  );
  assert.equal(keyCorrAfter[0].rollbackStatus, 'not-available', 'manifest-only unrestorable key must prevent false rolled-back');

  // AWS temporary key ID (ASIA...) in targetPath is redacted, and needsRerun is captured as unverified-rerun-required.
  const asiaKey = `ASIA${'1234ABCD'.repeat(2)}`;
  const edgePackets = collectDoctorFixFailurePackets(
    {
      verificationBatch: {
        ok: true,
        items: [
          {
            kind: 'lsp-broken',
            ruleId: 'lsp-broken',
            targetPath: `${fakeHome}/.claude/key-${asiaKey}.json`,
            result: { ok: true, status: 'applied', needsRerun: true },
            verification: { ok: true, checked: false, verificationStatus: null, verificationDetail: 'Prerequisite installed; re-run Doctor fix' },
          },
        ],
      },
    },
    { homeDir: fakeHome }
  );
  assert.equal(edgePackets.length, 1);
  assert.equal(edgePackets[0].verificationStatus, 'unverified-rerun-required');
  assert.equal(edgePackets[0].failureStage, 'unverified');
  assert.ok(!JSON.stringify(edgePackets).includes(asiaKey), 'ASIA temp key ID in targetPath must be redacted');

  // WSL mounted drive profile with spaces (/mnt/c/Users/Jane Smith/...) is redacted in both targetPath and error;
  // 13th target path beyond the 12-item display cap still matches rollback failures.
  const thirteenPaths = Array.from({ length: 13 }, (_, i) => `/mnt/c/Users/Jane Smith/dir/file-${i + 1}.json`);
  const wslMultiPackets = collectDoctorFixFailurePackets(
    {
      verificationBatch: {
        ok: false,
        items: [
          {
            kind: 'state-bloat',
            ruleId: 'state-bloat',
            targetPath: thirteenPaths[0],
            targetPaths: thirteenPaths,
            backupId: 'snap-13',
            verification: {
              ok: false,
              verificationStatus: 'verification-failed',
              verificationDetail: `Failed at ${thirteenPaths[12]}`,
            },
          },
        ],
      },
    },
    { homeDir: '/home/other' }
  );
  const wslJson = JSON.stringify(wslMultiPackets);
  assert.ok(!wslJson.includes('Jane') && !wslJson.includes('Smith'), 'WSL mounted Windows profile name must be fully redacted');
  assert.equal(wslMultiPackets[0].targetPaths.length, 12, 'serialized targetPaths stays capped at 12');
  const wslAfterRollback = applyRollbackToFailurePackets(
    wslMultiPackets,
    {
      ok: false,
      mode: 'failed',
      restored: [{ backupId: 'snap-13', targetPath: thirteenPaths[0], restored: [thirteenPaths[0]] }],
      failed: [{ backupId: 'snap-13', targetPath: thirteenPaths[12], error: 'EACCES on 13th file' }],
      unrestorable: [],
    },
    { homeDir: '/home/other' }
  );
  assert.equal(wslAfterRollback[0].rollbackStatus, 'rollback-failed', '13th target path failure must not be hidden by display cap');

  // Flat apply-failure entry without nested .plan/.result retains stderr, backupId, and error.
  const flatApplyPackets = collectDoctorFixFailurePackets(
    {
      failed: [
        {
          kind: 'auth-perms',
          title: 'Flat apply failure',
          status: 'failed',
          error: 'EACCES flat apply',
          stderr: `flat stderr at ${fakeHome}/.claude/auth.json`,
          backupId: 'snap-flat-1',
        },
      ],
    },
    { homeDir: fakeHome }
  );
  assert.equal(flatApplyPackets.length, 1);
  assert.equal(flatApplyPackets[0].applyError, 'EACCES flat apply');
  assert.equal(flatApplyPackets[0].backupId, 'snap-flat-1');
  assert.ok(flatApplyPackets[0].verifierOutput.some((l) => l.includes('flat stderr') && l.includes('~/.claude/auth.json')));
});

test('#1028: buildBugReportDraft formats consolidated and per-rule Doctor fix failure reports with safe fences and redaction', () => {
  const fakeHome = '/Users/alice';
  const secret = `sk-proj-${'abcd1234'.repeat(3)}`;
  const packets = collectDoctorFixFailurePackets(
    {
      failed: [
        {
          plan: { kind: 'mcp-windows', ruleId: 'mcp-windows', fixTier: 'safe-auto', fixAction: 'wrap-cmd-c', targetPath: `${fakeHome}/.claude.json`, title: 'Wrap npx on Windows' },
          result: { ok: false, status: 'failed', error: `Failed writing with \`\`\`fence\`\`\` and ${secret}` },
        },
      ],
      verificationBatch: {
        ok: false,
        items: [
          {
            kind: 'lsp-unwired',
            ruleId: 'lsp-unwired',
            fixTier: 'safe-auto',
            fixAction: 'wire-lsp',
            targetPath: `${fakeHome}/.config/opencode/opencode.json`,
            verification: {
              ok: false,
              verificationStatus: 'verification-failed',
              verificationDetail: 'Still detected after re-scan',
              syntaxOk: true,
              targetCleared: false,
              issues: ['Targeted Doctor finding did not clear'],
              liveChecks: { lsp: [], mcp: [], harnesses: [] },
            },
          },
        ],
      },
    },
    { homeDir: fakeHome, appVersion: '2.16.0', platform: 'darwin', arch: 'arm64' }
  );

  const consolidated = buildBugReportDraft({
    contextKind: 'doctor',
    doctorFixFailures: packets,
    doctorFixBatchSummary: { applied: 2, verifiedLive: 1, verifiedStatic: 0, verificationFailed: 1 },
    includeDiagnostics: false,
    homeDir: fakeHome,
    appVersion: '2.16.0',
  });
  assert.match(consolidated.title, /Bug \(Doctor Fix\): 2 fix\(es\) failed/);
  assert.match(consolidated.body, /### Doctor Fix Batch Summary/);
  assert.match(consolidated.body, /### Failed Fix Diagnostics \(2\)/);
  assert.match(consolidated.body, /mcp-windows/);
  assert.match(consolidated.body, /lsp-unwired/);
  assert.match(consolidated.body, /still-detected/);
  assert.match(consolidated.body, /````text/); // Safe 4-backtick fence when stderr contains triple backticks
  assert.ok(!consolidated.body.includes(secret), 'Consolidated draft must redact secrets');
  assert.ok(!consolidated.body.includes('/Users/alice'), 'Consolidated draft must redact home path');

  const single = buildBugReportDraft({
    contextKind: 'doctor',
    doctorFixFailures: [packets[1]],
    includeDiagnostics: false,
    homeDir: fakeHome,
    appVersion: '2.16.0',
  });
  assert.match(single.title, /Bug \(Doctor Fix\): lsp-unwired \(still-detected\)/);
  assert.ok(!single.body.includes('mcp-windows'));

  // 12 distinct rules produce "+9 more" (not capped at 10 before counting)
  const twelvePackets = Array.from({ length: 12 }, (_, i) => ({
    ...packets[0],
    ruleId: `rule-${i + 1}`,
    kind: `rule-${i + 1}`,
  }));
  const twelveDraft = buildBugReportDraft({
    contextKind: 'doctor',
    doctorFixFailures: twelvePackets,
    includeDiagnostics: false,
    appVersion: '2.16.0',
  });
  assert.match(twelveDraft.title, /\+9 more/);
});

test('#1028: TUI batch-fix summary [B] handoff, consolidated/per-rule step-through, [d]/[u] toggles, and --offline guard', async () => {
  const packets = collectDoctorFixFailurePackets(
    {
      failed: [
        {
          plan: { kind: 'auth-perms', ruleId: 'auth-perms', fixTier: 'safe-auto', fixAction: 'chmod-0600', title: 'Fix auth perms' },
          result: { ok: false, status: 'failed', error: 'chmod EPERM' },
        },
      ],
      verificationBatch: {
        ok: false,
        items: [
          {
            kind: 'mcp-windows',
            ruleId: 'mcp-windows',
            fixTier: 'safe-auto',
            fixAction: 'wrap-cmd-c',
            title: 'Wrap Windows MCP',
            backupId: 'snap-tui-1',
            targetPaths: ['/tmp/claude.json'],
            verification: {
              ok: false,
              verificationStatus: 'verification-failed',
              verificationDetail: 'MCP handshake failed',
              syntaxOk: true,
              targetCleared: true,
              issues: ['MCP initialize timed out'],
              liveChecks: { lsp: [], mcp: [{ serverId: 'fs', harnessId: 'claude', status: 'error', error: 'timeout' }], harnesses: [] },
            },
          },
        ],
        summary: {
          total: 2,
          verifiedLive: 1,
          verifiedStatic: 0,
          verificationFailed: 1,
          selectiveRollbackSafe: true,
          backupIds: ['snap-tui-1'],
          failedBackupIds: ['snap-tui-1'],
          failedItems: [{ kind: 'mcp-windows', title: 'Wrap Windows MCP', verificationDetail: 'MCP handshake failed' }],
        },
      },
    },
    { appVersion: '2.16.0' }
  );

  // Build minimal TuiSession harness for BugReportController
  const state = createInitialTuiState({ loading: false });
  state.appVersion = '2.16.0';
  state.config = { bugReportEnabled: true, shareEnvironmentId: true, environmentId: '11112222-3333-4444-5555-666677778888' };
  const ghSubmits = [];
  const browserOpens = [];
  const notices = [];
  const session = {
    state,
    appVersion: '2.16.0',
    env: { ...process.env, HM_OFFLINE: '' },
    lifecycle: { exited: false },
    rawServices: { openExternalTarget: (url) => { browserOpens.push(url); return true; } },
    openExternalTarget: (url) => { browserOpens.push(url); return true; },
    screen: { render: () => {}, lastCols: 100, lastRows: 30 },
    notices: {
      setNotice: (level, msg) => notices.push({ level, msg }),
      copyTextToClipboardAsync: async () => true,
      errorInboxActions: { openRecordedErrors: () => {} },
    },
    services: {
      checkGhCliAvailability: async () => ({ available: true, authenticated: true, ghCmd: 'gh' }),
      submitBugReportViaGh: async (draft) => {
        ghSubmits.push({ title: draft.title, body: draft.body });
        return { ok: true, issueUrl: `https://github.com/littledog-inds/harness-mgr/issues/${9000 + ghSubmits.length}` };
      },
    },
  };
  const controller = new BugReportController(session);
  const runtime = { lastHitMap: { confirmMaxScroll: 0, bugReportMaxScroll: 50 } };
  const core = {
    stdout: { rows: 30, cols: 100 },
    render: () => {},
    setNotice: (level, msg) => notices.push({ level, msg }),
    copyTextToClipboard: (_t, cb) => cb?.onResult?.(true),
    openBugReportModal: controller.openBugReportModal,
    refreshAfterMutation: async () => {},
  };
  const actions = {
    openBugReportModal: controller.openBugReportModal,
    closeBugReportModal: controller.closeBugReportModal,
    toggleBugReportDiagnostics: controller.toggleBugReportDiagnostics,
    toggleBugReportGuid: controller.toggleBugReportGuid,
    toggleDoctorFixBugReportMode: controller.toggleDoctorFixBugReportMode,
    stepDoctorFixBugReportFailure: controller.stepDoctorFixBugReportFailure,
    updateBugReportDescription: controller.updateBugReportDescription,
    submitBugReportBrowser: controller.submitBugReportBrowser,
    submitBugReportGh: controller.submitBugReportGh,
    installGhFromBugReport: controller.installGhFromBugReport,
  };
  const ctx = { state, runtime, services: {}, core, actions };

  // 1. Open batch-fix summary modal (backups present -> rollback + [B] File bug(s) alongside)
  const batchVerify = {
    items: [
      { kind: 'config-syntax', key: 'cfg:ok', title: 'OK fix', backupId: 'snap-ok', targetPaths: ['/tmp/ok.json'], verification: { verificationStatus: 'verified-static' } },
      { kind: 'mcp-windows', key: 'mcp:1', title: 'Wrap Windows MCP', backupId: 'snap-tui-1', targetPaths: ['/tmp/claude.json'], afterSha256ByPath: { [path.resolve('/tmp/claude.json')]: 'a'.repeat(64) }, verification: { verificationStatus: 'verification-failed' } },
    ],
    summary: {
      total: 2,
      verifiedLive: 0,
      verifiedStatic: 1,
      verificationFailed: 1,
      selectiveRollbackSafe: true,
      backupIds: ['snap-ok', 'snap-tui-1'],
      failedBackupIds: ['snap-tui-1'],
      failedItems: [{ kind: 'mcp-windows', title: 'Wrap Windows MCP', verificationDetail: 'MCP handshake failed' }],
    },
  };
  const opened = maybeOpenTuiDoctorBatchSummary(batchVerify, { failurePackets: packets, batchSummary: { applied: 2, verificationFailed: 1 } }, ctx);
  assert.equal(opened, true);
  assert.ok(state.confirm);
  const confirmRendered = stripAnsi(buildConfirmModal(state.confirm, 90, 26).join('\n'));
  assert.match(confirmRendered, /\[B\] File bug\(s\)/);

  // Lowercase `b` must NOT trigger [B] (strict case)
  await handleConfirmModalKeypress(ctx, 'b', { name: 'b' });
  assert.ok(state.confirm, 'lowercase b must not trigger [B]');
  assert.equal(state.bugReportModal, null);

  // Uppercase `B` keeps confirm modal underneath and opens Bug Report Preview modal (ZERO blind submit!)
  await handleConfirmModalKeypress(ctx, 'B', { name: 'b', shift: true });
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(state.confirm, 'confirm rollback prompt must stay preserved underneath Bug Report Preview');
  assert.ok(state.bugReportModal, 'pressing [B] must open Bug Report Preview modal');
  assert.equal(ghSubmits.length, 0, 'opening preview must NEVER blindly submit via gh');
  assert.equal(browserOpens.length, 0, 'opening preview must NEVER blindly open browser');
  assert.equal(state.bugReportModal.doctorFixReportMode, 'consolidated');
  assert.match(state.bugReportModal.title, /2 fix\(es\) failed/);

  // Wait for gh probe
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(state.bugReportModal.ghStatus, 'ready');

  // Rendered Bug Report modal displays consolidated batch hint
  const consolidatedView = stripAnsi(renderBugReportModal(state.bugReportModal, 96, 28).join('\n'));
  assert.match(consolidatedView, /Batch report: 2 failed fix\(es\)/);
  assert.match(formatDoctorFixModalHint(state.bugReportModal, true), /\[m\] per-rule/);

  // Toggle to per-rule mode with [m] (uppercase M must not toggle)
  await handleBugReportModalKeypress(ctx, 'M', { name: 'm', shift: true });
  assert.equal(state.bugReportModal.doctorFixReportMode, 'consolidated');
  await handleBugReportModalKeypress(ctx, 'm', { name: 'm' });
  assert.equal(state.bugReportModal.doctorFixReportMode, 'per-rule');
  assert.equal(state.bugReportModal.doctorFixFailureIndex, 0);
  assert.match(state.bugReportModal.title, /auth-perms \(apply-failed\)/);

  // Step forward with ] and right arrow
  await handleBugReportModalKeypress(ctx, ']', { name: ']' });
  assert.equal(state.bugReportModal.doctorFixFailureIndex, 1);
  assert.match(state.bugReportModal.title, /mcp-windows \(verification-failed\)/);
  await handleBugReportModalKeypress(ctx, '', { name: 'left' });
  assert.equal(state.bugReportModal.doctorFixFailureIndex, 0);

  // Toggle [d] diagnostics & [u] GUID while preserving failure packets
  const prevScope = state.bugReportModal.diagnosticScope;
  await handleBugReportModalKeypress(ctx, 'd', { name: 'd' });
  assert.notEqual(state.bugReportModal.diagnosticScope, prevScope);
  assert.match(state.bugReportModal.body, /auth-perms/);

  await handleBugReportModalKeypress(ctx, 'u', { name: 'u' });
  assert.equal(state.bugReportModal.includeEnvironmentId, false);
  assert.ok(!state.bugReportModal.body.includes('11112222-3333-4444-5555-666677778888'));

  // Edit rule 1's description, submit via [g] -> advances to rule 2 WITHOUT carrying rule 1's description!
  controller.updateBugReportDescription(state.bugReportModal, 'Custom explanation only for auth-perms');
  assert.equal(state.bugReportModal.userDescription, 'Custom explanation only for auth-perms');
  state.bugReportModal._lastEditCommitAt = 0;
  await handleBugReportModalKeypress(ctx, 'g', { name: 'g' });
  assert.equal(ghSubmits.length, 1);
  assert.match(ghSubmits[0].title, /auth-perms/);
  assert.match(ghSubmits[0].body, /Custom explanation only for auth-perms/);
  assert.ok(state.bugReportModal, 'per-rule modal must stay open for remaining unfiled rule');
  assert.equal(state.bugReportModal.doctorFixFailureIndex, 1);
  assert.equal(state.bugReportModal.userDescription, '', 'rule 2 must not inherit rule 1 edited description');
  assert.ok(!state.bugReportModal.body.includes('Custom explanation only for auth-perms'));

  // Stepping back to already-filed rule 1 and pressing [g] must NOT submit a duplicate issue!
  await handleBugReportModalKeypress(ctx, '', { name: 'left' });
  assert.equal(state.bugReportModal.doctorFixFailureIndex, 0);
  await handleBugReportModalKeypress(ctx, 'g', { name: 'g' });
  assert.equal(ghSubmits.length, 1, 'already-filed rule must not create a duplicate GitHub issue');
  await handleBugReportModalKeypress(ctx, '', { name: 'right' });
  assert.equal(state.bugReportModal.doctorFixFailureIndex, 1);

  // Submit rule 2 via [g] -> closes modal once all rules are filed
  await handleBugReportModalKeypress(ctx, 'g', { name: 'g' });
  assert.equal(ghSubmits.length, 2);
  assert.match(ghSubmits[1].title, /mcp-windows/);
  assert.ok(!ghSubmits[1].body.includes('Custom explanation only for auth-perms'));
  assert.equal(state.bugReportModal, null);

  // 2. Non-rollback report-only summary modal (when apply failed without backups)
  const reportOnlyOpened = openDoctorRollbackModal(null, ctx, {
    failurePackets: [packets[0]],
    allowReportOnly: true,
  });
  assert.equal(reportOnlyOpened, true);
  assert.ok(state.confirm);
  assert.match(state.confirm.title, /Doctor Fix Summary/);

  // 3. Finished runInModal [B] handoff + rollback updates run modal packets + offline guard
  state.confirm = null;
  const runModalPackets = packets.map((p) => ({ ...p }));
  state.modal = {
    title: 'Applying 2 safe-auto fix(es)',
    running: false,
    done: true,
    ok: false,
    cancelled: false,
    lines: ['x Failed'],
    doctorFixFailures: runModalPackets,
    doctorFixBatchSummary: { applied: 1, verificationFailed: 1 },
  };
  // Rolling back via confirm modal must propagate rollbackStatus to state.modal.doctorFixFailures
  openDoctorRollbackModal(batchVerify, {
    ...ctx,
    services: { restoreBackupSnapshot: async () => ({ ok: true, restored: ['/tmp/claude.json'] }) },
  }, { failurePackets: runModalPackets, allowReportOnly: true });
  await state.confirm.onConfirm();
  state.confirm = null;
  const mcpModalPkt = state.modal.doctorFixFailures.find((p) => p.ruleId === 'mcp-windows');
  assert.equal(mcpModalPkt?.rollbackStatus, 'rolled-back', 'TUI rollback must update run modal doctorFixFailures');

  session.env = { ...process.env, HM_OFFLINE: '1' };
  const logRendered = stripAnsi(renderLogModal(state.modal, 96, 20, 0).join('\n'));
  assert.match(logRendered, /File bug\(s\)/);

  await handleRunModalKeypress(ctx, 'B', { name: 'b', shift: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(state.bugReportModal);
  assert.match(state.bugReportModal.body, /Rollback Status:\*\* `rolled-back`/);
  assert.equal(state.bugReportModal.ghStatus, 'offline');
  await handleBugReportModalKeypress(ctx, 'g', { name: 'g' });
  await handleBugReportModalKeypress(ctx, 'o', { name: 'o' });
  assert.equal(ghSubmits.length, 2, 'offline mode must never submit via gh');
  assert.equal(browserOpens.length, 0, 'offline mode must never open browser');
});

test('#1028: CLI hm doctor --fix --report-failures + --json + --save + --offline + confirmation gates', async () => {
  const tmpDir = fs.realpathSync(makeTempDir('hm-1028-cli-'));
  const prevExit = process.exitCode;
  const origBackupDir = process.env.HM_BACKUP_DIR;
  const origCfgDir = process.env.HM_CONFIG_DIR;
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  process.env.HM_BACKUP_DIR = path.join(tmpDir, 'backups');
  process.env.HM_CONFIG_DIR = path.join(tmpDir, 'hm-config');
  process.env.HOME = tmpDir;
  process.env.USERPROFILE = tmpDir;
  try {
    // 1. Flag validation via real CLI subprocess
    const badNoFix = spawnSync(process.execPath, [HM_BIN, 'doctor', '--report-failures'], {
      encoding: 'utf8',
      env: { ...process.env, HM_DISABLE_HOST_DISCOVERY: '1' },
    });
    assert.equal(badNoFix.status, 2);
    assert.match(badNoFix.stderr, /--report-failures.*requires.*--fix/i);

    const badDryRun = spawnSync(process.execPath, [HM_BIN, 'doctor', '--fix', '--dry-run', '--report-failures'], {
      encoding: 'utf8',
      env: { ...process.env, HM_DISABLE_HOST_DISCOVERY: '1' },
    });
    assert.equal(badDryRun.status, 2);
    assert.match(badDryRun.stderr, /--report-failures.*--dry-run/i);

    // Conflicting report options (`--open --gh`, `--save - --gh`) must fail BEFORE mutating files on disk
    const conflictHooksDir = path.join(tmpDir, '.claude', 'hooks');
    fs.mkdirSync(conflictHooksDir, { recursive: true });
    const untouchedHook = path.join(conflictHooksDir, 'untouched.sh');
    fs.writeFileSync(untouchedHook, '#!/bin/sh\r\necho untouched\r\n', 'utf8');
    const conflictDiag = {
      items: [{ key: `hook-crlf:${untouchedHook}`, kind: 'hook-crlf', severity: 'warn', title: 'CRLF', path: untouchedHook }],
      summary: { total: 1, errors: 0, warnings: 1, info: 0 },
    };
    const conflictOpenGh = await captureConsole(() =>
      runDoctorFixCli(
        { flags: new Set(['--fix', '--safe-only', '--report-failures', '--open', '--gh', '--json']), homeDir: tmpDir },
        { diagnostics: conflictDiag, harnesses: [], effectiveFormat: 'json', targetCwd: tmpDir, safeOnly: true, dryRun: false, assumeYes: false, formatBytes: (n) => `${n} B` }
      )
    );
    assert.equal(conflictOpenGh.ok, false);
    assert.equal(conflictOpenGh.err?.code, 'CONFLICTING_OPTIONS');
    assert.equal(conflictOpenGh.err?.exitCode, 2);
    assert.equal(fs.readFileSync(untouchedHook, 'utf8'), '#!/bin/sh\r\necho untouched\r\n', 'conflicting --open --gh must reject BEFORE applying fixes');

    const conflictStdoutGh = await captureConsole(() =>
      runDoctorFixCli(
        { flags: new Set(['--fix', '--safe-only', '--report-failures', '--save', '--json']), cliSavePath: '-', homeDir: tmpDir },
        { diagnostics: conflictDiag, harnesses: [], effectiveFormat: 'json', targetCwd: tmpDir, safeOnly: true, dryRun: false, assumeYes: false, formatBytes: (n) => `${n} B` }
      )
    );
    assert.equal(conflictStdoutGh.ok, false);
    assert.equal(conflictStdoutGh.err?.code, 'INVALID_OPTION');
    assert.equal(fs.readFileSync(untouchedHook, 'utf8'), '#!/bin/sh\r\necho untouched\r\n', '--save - must reject BEFORE applying fixes');

    // Non-interactive `--gh` without `--yes` (online) must also reject BEFORE applying fixes
    const earlyNoConfirmGh = await captureConsole(() =>
      runDoctorFixCli(
        { flags: new Set(['--fix', '--safe-only', '--report-failures', '--gh', '--json']), noInput: true, isInteractive: () => false, env: { ...process.env, HM_OFFLINE: '' }, homeDir: tmpDir },
        { diagnostics: conflictDiag, harnesses: [], offline: false, effectiveFormat: 'json', targetCwd: tmpDir, safeOnly: true, dryRun: false, assumeYes: false, formatBytes: (n) => `${n} B` }
      )
    );
    assert.equal(earlyNoConfirmGh.ok, false);
    assert.equal(earlyNoConfirmGh.err?.code, 'CONFIRMATION_REQUIRED');
    assert.equal(fs.readFileSync(untouchedHook, 'utf8'), '#!/bin/sh\r\necho untouched\r\n', 'non-interactive --gh without --yes must reject BEFORE mutating disk');
    fs.rmSync(untouchedHook, { force: true });

    // 2. Build a mixed pass/fail Tier 1 Doctor diagnostics bundle (1 passing hook-crlf + 1 still-detected hook-crlf)
    const hooksDir = path.join(tmpDir, '.claude', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const okHookPath = path.join(hooksDir, 'ok-hook.sh');
    const stillHookPath = path.join(hooksDir, 'still-hook.sh');
    fs.writeFileSync(okHookPath, '#!/bin/sh\r\necho ok\r\n', 'utf8');
    fs.writeFileSync(stillHookPath, '#!/bin/sh\r\necho still\r\n', 'utf8');

    const makeDiagnostics = () => ({
      items: [
        {
          key: `hook-crlf:${okHookPath}`,
          kind: 'hook-crlf',
          severity: 'warn',
          title: 'CRLF line endings in ok-hook.sh',
          path: okHookPath,
        },
        {
          key: `hook-crlf:${stillHookPath}`,
          kind: 'hook-crlf',
          severity: 'warn',
          title: 'CRLF line endings in still-hook.sh',
          path: stillHookPath,
        },
      ],
      summary: { total: 2, errors: 0, warnings: 2, info: 0 },
    });

    const resetFiles = () => {
      fs.writeFileSync(okHookPath, '#!/bin/sh\r\necho ok\r\n', 'utf8');
      fs.writeFileSync(stillHookPath, '#!/bin/sh\r\necho still\r\n', 'utf8');
    };

    const runPostStillDetected = async () => ({
      items: [
        {
          key: `hook-crlf:${stillHookPath}`,
          kind: 'hook-crlf',
          severity: 'warn',
          title: 'CRLF line endings in still-hook.sh (still detected)',
          path: stillHookPath,
        },
      ],
    });

    // 2a. `--report-failures --json --save <path>` offline succeeds, writes 0600 file, validates JSON contract
    const savePath = path.join(tmpDir, 'failure-report.json');
    process.exitCode = 0;
    const jsonOffline = await captureConsole(() =>
      runDoctorFixCli(
        {
          flags: new Set(['--fix', '--safe-only', '--report-failures', '--json', '--offline', '--save']),
          cliSavePath: savePath,
          appVersion: '2.16.0',
          homeDir: tmpDir,
          config: { bugReportEnabled: true },
          verifyOpts: { homeDir: tmpDir, skipActivityLog: true },
        },
        {
          diagnostics: makeDiagnostics(),
          harnesses: [],
          offline: true,
          runPostDiagnostics: runPostStillDetected,
          effectiveFormat: 'json',
          targetCwd: tmpDir,
          safeOnly: true,
          dryRun: false,
          assumeYes: false,
          formatBytes: (n) => `${n} B`,
        }
      )
    );
    assert.equal(jsonOffline.ok, true, jsonOffline.err?.stack);
    const parsed = JSON.parse(jsonOffline.stdout);
    const contractRes = validateCliJsonPayload('doctor', parsed);
    assert.deepEqual(contractRes.errors, [], `JSON contract errors: ${contractRes.errors.join('; ')}`);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.applied.length, 2);
    assert.equal(parsed.failedFixes.length, 1);
    assert.equal(parsed.failedFixes[0].verificationStatus, 'still-detected');
    assert.equal(parsed.failedFixes[0].stillDetected, true);
    assert.equal(parsed.failureReport.generated, true);
    assert.equal(parsed.failureReport.offline, true);
    assert.equal(parsed.failureReport.submitted, false);
    assert.equal(parsed.failureReport.opened, false);
    assert.equal(parsed.failureReport.savedPath, savePath);
    assert.equal(parsed.failureReport.perRuleDrafts.length, 1);
    assert.ok(fs.existsSync(savePath));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(savePath).mode & 0o777, 0o600, 'saved report must be 0600');
    }
    assert.ok(!parsed.failureReport.draft.body.includes(tmpDir), 'draft must redact homeDir');

    // 2b. `--offline --gh` NEVER invokes submitBugReportViaGh or checkGhCliAvailabilityAsync
    resetFiles();
    let ghCalled = false;
    let browserCalled = false;
    process.exitCode = 0;
    const offlineGh = await captureConsole(() =>
      runDoctorFixCli(
        {
          flags: new Set(['--fix', '--safe-only', '--report-failures', '--json', '--offline', '--gh', '--yes']),
          appVersion: '2.16.0',
          homeDir: tmpDir,
          config: { bugReportEnabled: true },
          bugReportDeps: {
            checkGhCliAvailabilityAsync: async () => { ghCalled = true; return { available: true, authenticated: true }; },
            submitBugReportViaGh: async () => { ghCalled = true; return { ok: true, issueUrl: 'https://example.invalid/1' }; },
            openBugReportInBrowser: async () => { browserCalled = true; return { ok: true }; },
          },
          verifyOpts: { homeDir: tmpDir, skipActivityLog: true },
        },
        {
          diagnostics: makeDiagnostics(),
          harnesses: [],
          offline: true,
          runPostDiagnostics: runPostStillDetected,
          effectiveFormat: 'json',
          targetCwd: tmpDir,
          safeOnly: true,
          dryRun: false,
          assumeYes: true,
          formatBytes: (n) => `${n} B`,
        }
      )
    );
    assert.equal(offlineGh.ok, true);
    assert.equal(ghCalled, false, 'offline --gh must NEVER invoke gh');
    assert.equal(browserCalled, false);
    const offlineGhPayload = JSON.parse(offlineGh.stdout);
    assert.equal(offlineGhPayload.failureReport.code, 'OFFLINE_MODE');
    assert.equal(offlineGhPayload.failureReport.submitted, false);

    // 2c. Non-interactive `--gh` WITHOUT `--yes` refuses with CONFIRMATION_REQUIRED (zero blind posting!)
    resetFiles();
    process.exitCode = 0;
    const noConfirmGh = await captureConsole(() =>
      runDoctorFixCli(
        {
          flags: new Set(['--fix', '--safe-only', '--report-failures', '--json', '--gh']),
          noInput: true,
          isInteractive: () => false,
          appVersion: '2.16.0',
          homeDir: tmpDir,
          config: { bugReportEnabled: true },
          env: { ...process.env, HM_OFFLINE: '' },
          bugReportDeps: {
            submitBugReportViaGh: async () => { ghCalled = true; return { ok: true }; },
          },
          verifyOpts: { homeDir: tmpDir, skipActivityLog: true },
        },
        {
          diagnostics: makeDiagnostics(),
          harnesses: [],
          offline: false,
          runPostDiagnostics: runPostStillDetected,
          effectiveFormat: 'json',
          targetCwd: tmpDir,
          safeOnly: true,
          dryRun: false,
          assumeYes: false,
          formatBytes: (n) => `${n} B`,
        }
      )
    );
    assert.equal(noConfirmGh.ok, false);
    assert.equal(noConfirmGh.err?.code, 'CONFIRMATION_REQUIRED');
    assert.equal(noConfirmGh.err?.exitCode, 2);
    assert.equal(ghCalled, false);

    // 2d. Online `--gh --yes --json` submits via injected gh dependency and passes target cwd exclusion
    resetFiles();
    process.exitCode = 0;
    let checkGhCwd = null;
    let submitGhCwd = null;
    const confirmedGh = await captureConsole(() =>
      runDoctorFixCli(
        {
          flags: new Set(['--fix', '--safe-only', '--report-failures', '--json', '--gh', '--yes']),
          appVersion: '2.16.0',
          homeDir: tmpDir,
          config: { bugReportEnabled: true },
          env: { ...process.env, HM_OFFLINE: '' },
          bugReportDeps: {
            checkGhCliAvailabilityAsync: async (o) => {
              checkGhCwd = o?.cwd;
              return { available: true, authenticated: true, ghCmd: 'gh' };
            },
            submitBugReportViaGh: async (_d, o) => {
              submitGhCwd = o?.cwd;
              ghCalled = true;
              return { ok: true, issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/9999' };
            },
          },
          verifyOpts: { homeDir: tmpDir, skipActivityLog: true },
        },
        {
          diagnostics: makeDiagnostics(),
          harnesses: [],
          offline: false,
          runPostDiagnostics: runPostStillDetected,
          effectiveFormat: 'json',
          targetCwd: tmpDir,
          safeOnly: true,
          dryRun: false,
          assumeYes: true,
          formatBytes: (n) => `${n} B`,
        }
      )
    );
    assert.equal(confirmedGh.ok, true, confirmedGh.err?.stack);
    assert.equal(ghCalled, true);
    assert.equal(checkGhCwd, tmpDir, 'checkGhCliAvailabilityAsync must receive Doctor targetCwd');
    assert.equal(submitGhCwd, tmpDir, 'submitBugReportViaGh must receive Doctor targetCwd');
    const confirmedPayload = JSON.parse(confirmedGh.stdout);
    assert.equal(confirmedPayload.failureReport.submitted, true);
    assert.equal(confirmedPayload.failureReport.issueUrl, 'https://github.com/littledog-inds/harness-mgr/issues/9999');

    // 2e. Text mode without `--report-failures` prints Failure Summary + hint
    resetFiles();
    process.exitCode = 0;
    const textSummary = await captureConsole(() =>
      runDoctorFixCli(
        {
          flags: new Set(['--fix', '--safe-only']),
          isInteractive: () => false,
          appVersion: '2.16.0',
          homeDir: tmpDir,
          config: { bugReportEnabled: true },
          verifyOpts: { homeDir: tmpDir, skipActivityLog: true },
        },
        {
          diagnostics: makeDiagnostics(),
          harnesses: [],
          offline: true,
          runPostDiagnostics: runPostStillDetected,
          effectiveFormat: 'text',
          targetCwd: tmpDir,
          safeOnly: true,
          dryRun: false,
          assumeYes: false,
          formatBytes: (n) => `${n} B`,
        }
      )
    );
    assert.equal(textSummary.ok, true, textSummary.err?.stack);
    const plainText = stripAnsi(textSummary.stdout);
    assert.match(plainText, /Failure Summary \(1 failed\/unverified\):/);
    assert.match(plainText, /--report-failures/);

    // 2f. Text mode with `--report-failures --offline` prints redacted preview only (no network submit)
    resetFiles();
    ghCalled = false;
    browserCalled = false;
    process.exitCode = 0;
    const textOfflineReport = await captureConsole(() =>
      runDoctorFixCli(
        {
          flags: new Set(['--fix', '--safe-only', '--report-failures', '--offline']),
          isInteractive: () => false,
          appVersion: '2.16.0',
          homeDir: tmpDir,
          config: { bugReportEnabled: true },
          bugReportDeps: {
            checkGhCliAvailabilityAsync: async () => { ghCalled = true; return { available: true, authenticated: true }; },
            submitBugReportViaGh: async () => { ghCalled = true; return { ok: true }; },
            openBugReportInBrowser: async () => { browserCalled = true; return { ok: true }; },
          },
          verifyOpts: { homeDir: tmpDir, skipActivityLog: true },
        },
        {
          diagnostics: makeDiagnostics(),
          harnesses: [],
          offline: true,
          runPostDiagnostics: runPostStillDetected,
          effectiveFormat: 'text',
          targetCwd: tmpDir,
          safeOnly: true,
          dryRun: false,
          assumeYes: false,
          formatBytes: (n) => `${n} B`,
        }
      ),
      { captureStdoutStrings: true }
    );
    assert.equal(textOfflineReport.ok, true, textOfflineReport.err?.stack);
    assert.equal(ghCalled, false);
    assert.equal(browserCalled, false);
    const plainPreview = stripAnsi(textOfflineReport.stdout);
    assert.match(plainPreview, /Redacted Bug Report Preview/);
    assert.match(plainPreview, /still-detected/);
    const previewBody = plainPreview.slice(plainPreview.indexOf('Redacted Bug Report Preview'));
    assert.ok(!previewBody.includes(tmpDir), 'text preview body must redact homeDir');

    // 2g. Symlink `--save` target AND symlinked ancestor (`link/subdir/report.json`) rejected safely before mutation
    if (process.platform !== 'win32') {
      resetFiles();
      const targetFile = path.join(tmpDir, 'real-target.md');
      const symlinkFile = path.join(tmpDir, 'link-report.md');
      fs.writeFileSync(targetFile, 'original', 'utf8');
      fs.symlinkSync(targetFile, symlinkFile);
      const symRes = await captureConsole(() =>
        runDoctorFixCli(
          {
            flags: new Set(['--fix', '--safe-only', '--report-failures', '--json', '--offline', '--save']),
            cliSavePath: symlinkFile,
            appVersion: '2.16.0',
            homeDir: tmpDir,
            config: { bugReportEnabled: true },
            verifyOpts: { homeDir: tmpDir, skipActivityLog: true },
          },
          {
            diagnostics: makeDiagnostics(),
            harnesses: [],
            offline: true,
            runPostDiagnostics: runPostStillDetected,
            effectiveFormat: 'json',
            targetCwd: tmpDir,
            safeOnly: true,
            dryRun: false,
            assumeYes: false,
            formatBytes: (n) => `${n} B`,
          }
        )
      );
      assert.equal(symRes.ok, false);
      assert.equal(symRes.err?.code, 'INVALID_OPTION');
      assert.equal(fs.readFileSync(targetFile, 'utf8'), 'original', 'symlink target must not be overwritten');

      const realDir = path.join(tmpDir, 'real-parent');
      const realSub = path.join(realDir, 'sub');
      fs.mkdirSync(realSub, { recursive: true });
      const linkAncestor = path.join(tmpDir, 'linked-ancestor');
      fs.symlinkSync(realDir, linkAncestor);
      const nestedUnderLink = path.join(linkAncestor, 'sub', 'report.json');
      const ancRes = await captureConsole(() =>
        runDoctorFixCli(
          {
            flags: new Set(['--fix', '--safe-only', '--report-failures', '--json', '--offline', '--save']),
            cliSavePath: nestedUnderLink,
            appVersion: '2.16.0',
            homeDir: tmpDir,
            config: { bugReportEnabled: true },
            verifyOpts: { homeDir: tmpDir, skipActivityLog: true },
          },
          {
            diagnostics: makeDiagnostics(),
            harnesses: [],
            offline: true,
            runPostDiagnostics: runPostStillDetected,
            effectiveFormat: 'json',
            targetCwd: tmpDir,
            safeOnly: true,
            dryRun: false,
            assumeYes: false,
            formatBytes: (n) => `${n} B`,
          }
        )
      );
      assert.equal(ancRes.ok, false);
      assert.equal(ancRes.err?.code, 'INVALID_OPTION');
      assert.equal(fs.existsSync(path.join(realSub, 'report.json')), false, 'linked ancestor must be rejected before write');
    }

    // 2h. shareEnvironmentId: false scrubs GUID from both draft AND serialized failedFixes in saved JSON;
    // HM_OFFLINE=0 overrides configOffline: true; --quiet --report-failures --save emits zero stdout!
    resetFiles();
    const optedOutGuid = 'deadbeef-1111-4222-8333-444455556666';
    const optOutSave = path.join(tmpDir, 'optout-report.json');
    process.exitCode = 0;
    const optOutRes = await captureConsole(() =>
      runDoctorFixCli(
        {
          flags: new Set(['--fix', '--safe-only', '--report-failures', '--json', '--save']),
          cliSavePath: optOutSave,
          appVersion: '2.16.0',
          homeDir: tmpDir,
          env: { ...process.env, HM_OFFLINE: '0' },
          config: { bugReportEnabled: true, shareEnvironmentId: false, shareSystemInfo: false, environmentId: optedOutGuid },
          verifyOpts: { homeDir: tmpDir, skipActivityLog: true },
        },
        {
          diagnostics: {
            items: [
              {
                key: `hook-crlf:${stillHookPath}`,
                kind: 'hook-crlf',
                severity: 'warn',
                title: `CRLF env=${optedOutGuid.slice(0, 8)} (${optedOutGuid})`,
                path: stillHookPath,
              },
            ],
            summary: { total: 1, errors: 0, warnings: 1, info: 0 },
          },
          harnesses: [],
          configOffline: true,
          runPostDiagnostics: runPostStillDetected,
          effectiveFormat: 'json',
          targetCwd: tmpDir,
          safeOnly: true,
          dryRun: false,
          assumeYes: false,
          formatBytes: (n) => `${n} B`,
        }
      )
    );
    assert.equal(optOutRes.ok, true, optOutRes.err?.stack);
    const optOutParsed = JSON.parse(optOutRes.stdout);
    assert.equal(optOutParsed.failureReport.offline, false, 'HM_OFFLINE=0 must override configOffline: true');
    assert.ok(!JSON.stringify(optOutParsed.failedFixes).includes(optedOutGuid), 'opted-out GUID must be scrubbed from failedFixes');
    assert.ok(!JSON.stringify(optOutParsed.failureReport).includes(optedOutGuid), 'opted-out GUID must be scrubbed from failureReport');
    const savedJsonText = fs.readFileSync(optOutSave, 'utf8');
    assert.ok(!savedJsonText.includes(optedOutGuid), 'opted-out GUID must be scrubbed from saved JSON failedFixes');
    assert.equal(optOutParsed.failedFixes[0].os, null, 'shareSystemInfo: false must omit os metadata from failedFixes');
    assert.equal(JSON.parse(savedJsonText).failedFixes[0].os, null, 'shareSystemInfo: false must omit os metadata from saved JSON');

    // --quiet --report-failures --save <path> writes file with zero stdout
    resetFiles();
    const quietSave = path.join(tmpDir, 'quiet-report.md');
    process.exitCode = 0;
    const quietRes = await captureConsole(
      () =>
        runDoctorFixCli(
          {
            flags: new Set(['--fix', '--safe-only', '--report-failures', '--quiet', '--offline', '--save']),
            cliSavePath: quietSave,
            appVersion: '2.16.0',
            homeDir: tmpDir,
            config: { bugReportEnabled: true },
            verifyOpts: { homeDir: tmpDir, skipActivityLog: true },
          },
          {
            diagnostics: makeDiagnostics(),
            harnesses: [],
            offline: true,
            runPostDiagnostics: runPostStillDetected,
            effectiveFormat: 'text',
            targetCwd: tmpDir,
            safeOnly: true,
            dryRun: false,
            assumeYes: false,
            formatBytes: (n) => `${n} B`,
          }
        ),
      { captureStdoutStrings: true }
    );
    assert.equal(quietRes.ok, true, quietRes.err?.stack);
    assert.equal(quietRes.stdout.trim(), '', '--quiet --report-failures --save must emit zero stdout');
    assert.ok(fs.existsSync(quietSave), '--quiet --report-failures --save must still write the redacted draft');

    // 3. End-to-end TUI confirmFixAllSafeAutoDoctorItems with mixed pass/fail opens summary modal with [B]
    resetFiles();
    const tuiState = createInitialTuiState({ loading: false });
    tuiState.appVersion = '2.16.0';
    tuiState.doctorDiagnostics = makeDiagnostics();
    tuiState.harnesses = [];
    let openedBugOpts = null;
    const fixActions = createDoctorFixActions({
      state: tuiState,
      runtime: { exited: false },
      services: {
        scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
        scanEcosystem: async () => ({}),
        runDoctorDiagnostics: runPostStillDetected,
      },
      core: {
        setNotice: () => {},
        copyTextToClipboard: () => {},
        render: () => {},
        refreshAll: async () => {},
        refreshAfterMutation: async () => {},
        runInModal: async (_title, fn) => fn(() => {}, new AbortController().signal),
        openBugReportModal: (opts) => { openedBugOpts = opts; },
      },
      actions: {},
    });
    await fixActions.confirmFixAllSafeAutoDoctorItems();
    assert.ok(tuiState.confirm, 'Fix All must prompt confirm');
    await tuiState.confirm.onConfirm();
    assert.ok(tuiState.confirm, 'Mixed pass/fail Fix All must open batch summary/rollback modal');
    assert.equal(typeof tuiState.confirm.onBugReport, 'function', 'Summary modal must expose [B] onBugReport');
    assert.equal(tuiState.confirm.doctorFixFailures.length, 1);
    assert.equal(tuiState.confirm.doctorFixFailures[0].verificationStatus, 'still-detected');
    tuiState.confirm.onBugReport();
    assert.ok(openedBugOpts, 'Invoking [B] onBugReport must hand off to Bug Report Preview modal');
    assert.equal(openedBugOpts.contextKind, 'doctor');
    assert.equal(openedBugOpts.doctorFixFailures.length, 1);

    // 3b. Planning failure alongside passing Tier 1 fix marks batch ok: false and captures the planning failure
    resetFiles();
    const tuiPlanFailState = createInitialTuiState({ loading: false });
    tuiPlanFailState.appVersion = '2.16.0';
    tuiPlanFailState.doctorDiagnostics = {
      items: [
        { key: `hook-crlf:${okHookPath}`, kind: 'hook-crlf', severity: 'warn', title: 'CRLF ok', path: okHookPath },
        { key: 'hook-crlf:missing', kind: 'hook-crlf', severity: 'warn', title: 'Missing hook', path: path.join(tmpDir, 'does-not-exist.sh') },
      ],
      summary: { total: 2, errors: 0, warnings: 2, info: 0 },
    };
    tuiPlanFailState.harnesses = [];
    let modalResult = null;
    const planFailActions = createDoctorFixActions({
      state: tuiPlanFailState,
      runtime: { exited: false },
      services: {
        scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
        scanEcosystem: async () => ({}),
        runDoctorDiagnostics: async () => ({ items: [] }),
      },
      core: {
        setNotice: () => {},
        copyTextToClipboard: () => {},
        render: () => {},
        refreshAll: async () => {},
        refreshAfterMutation: async () => {},
        runInModal: async (_title, fn) => {
          modalResult = await fn(() => {}, new AbortController().signal);
          return modalResult;
        },
        openBugReportModal: () => {},
      },
      actions: {},
    });
    await planFailActions.confirmFixAllSafeAutoDoctorItems();
    await tuiPlanFailState.confirm.onConfirm();
    assert.equal(modalResult?.ok, false, 'batch with planning failure must return ok: false');
    assert.equal(modalResult?.doctorFixFailures?.length, 1, 'planning failure must be captured in doctorFixFailures');
    assert.equal(modalResult.doctorFixFailures[0].verificationStatus, 'apply-failed');
  } finally {
    process.exitCode = prevExit;
    if (origBackupDir === undefined) delete process.env.HM_BACKUP_DIR;
    else process.env.HM_BACKUP_DIR = origBackupDir;
    if (origCfgDir === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = origCfgDir;
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

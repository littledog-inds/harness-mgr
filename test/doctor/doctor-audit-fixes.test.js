// Tests for Issue #923: structured Doctor fix activity ledger, immediate post-fix verification,
// and past-fix audit (`hm doctor --audit-fixes`, `--json`, and TUI entry point).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

import { sanitizeActivityEntry, appendActivity, readActivityLog } from '../../src/activity-log.js';
import { planDoctorFix, applyDoctorFix } from '../../src/doctor-fixers.js';
import { verifyDoctorFixPostApply, formatPostFixVerificationWarning } from '../../src/doctor/fix-verify.js';
import {
  auditPastDoctorFixes,
  formatDoctorFixAuditText,
  SUPERSEDED_DOCTOR_FIXES,
  compareSemverSimple,
} from '../../src/doctor/fix-audit.js';
import { DOCTOR_RULE_VERSIONS, getDoctorRuleVersion } from '../../src/doctor/fix-ledger.js';
import { validateCliJsonPayload } from '../../src/json-contracts.js';
import { buildDoctorFixAuditModal, openDoctorFixAuditModalImpl } from '../../src/tui/doctor-audit.js';
import { handleDoctorTabKeypress } from '../../src/tui/keypress/doctor-tab.js';
import { createActionMenuController } from '../../src/tui/action-menu.js';
import { buildShortcutPaletteItems } from '../../src/tui/palette-shortcuts.js';
import { stripAnsi } from '../../src/ansi.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN_HM = path.join(REPO_ROOT, 'bin', 'hm.js');

const sha256 = (text) => crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

function makeTempDir(prefix = 'hm-audit-fixes-923-') {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeIsolatedEnv(rootDir, extra = {}) {
  const isoHome = path.join(rootDir, 'home');
  const isoLocal = path.join(isoHome, 'AppData', 'Local');
  const isoAppData = path.join(isoHome, 'AppData', 'Roaming');
  const isoConfig = path.join(isoLocal, 'harness-mgr');
  const isoBackup = path.join(isoConfig, 'backups');
  fs.mkdirSync(isoLocal, { recursive: true });
  fs.mkdirSync(isoAppData, { recursive: true });
  fs.mkdirSync(isoConfig, { recursive: true });
  fs.mkdirSync(isoBackup, { recursive: true });
  return {
    isoHome,
    isoConfig,
    isoBackup,
    env: {
      ...process.env,
      HOME: isoHome,
      USERPROFILE: isoHome,
      LOCALAPPDATA: isoLocal,
      APPDATA: isoAppData,
      XDG_CONFIG_HOME: path.join(isoHome, '.config'),
      XDG_DATA_HOME: path.join(isoHome, '.local', 'share'),
      XDG_CACHE_HOME: path.join(isoHome, '.cache'),
      HM_CONFIG_DIR: isoConfig,
      HM_BACKUP_DIR: isoBackup,
      NO_COLOR: '1',
      ...extra,
    },
  };
}

function runCli(args, env, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [BIN_HM, ...args], {
    env,
    cwd,
    encoding: 'utf8',
    shell: false,
    timeout: 30_000,
  });
}

// ── 1. AC1: Structured Doctor fix activity logging (secret-redacted) ──────────
test('#923 AC1: sanitizeActivityEntry preserves structured Doctor fix fields and redacts secrets/auth paths', () => {
  const fakeSecret = ['sk', 'ant', 'api03', 'secretToken1234567890'].join('-');
  const beforeHex = sha256('before');
  const afterHex = sha256('after');

  const clean = sanitizeActivityEntry({
    action: 'repair',
    source: 'cli',
    outcome: 'ok',
    summary: `Fixed config with token ${fakeSecret}`,
    ruleId: 'mcp-windows',
    ruleVersion: '2',
    fixAction: 'wrap-cmd-c',
    targetPath: path.join(os.homedir(), '.claude', 'settings.json'),
    backupId: '20261214T120000Z-abcdef12',
    beforeSha256: beforeHex.toUpperCase(),
    afterSha256: afterHex,
    hmVersion: '2.16.0',
    injectedUnknownKey: 'must-be-dropped',
  });

  assert.ok(clean);
  assert.equal(clean.ruleId, 'mcp-windows');
  assert.equal(clean.ruleVersion, '2');
  assert.equal(clean.fixAction, 'wrap-cmd-c');
  assert.equal(clean.backupId, '20261214T120000Z-abcdef12');
  assert.equal(clean.beforeSha256, beforeHex);
  assert.equal(clean.afterSha256, afterHex);
  assert.equal(clean.hmVersion, '2.16.0');
  assert.equal('injectedUnknownKey' in clean, false);
  assert.equal(clean.summary.includes(fakeSecret), false, 'secret must be redacted from summary');
  assert.ok(clean.targetPath?.startsWith('~'), `home path should be redacted to ~: ${clean.targetPath}`);

  // Credential paths must be redacted to [REDACTED_PATH]; invalid SHA-256 must be dropped
  const authEntry = sanitizeActivityEntry({
    action: 'repair',
    ruleId: 'auth-perms',
    ruleVersion: '2',
    fixAction: 'chmod-0600',
    targetPath: path.join(os.homedir(), '.codex', 'auth.json'),
    beforeSha256: 'not-a-valid-sha256',
    afterSha256: '12345',
  });
  assert.ok(authEntry);
  assert.equal(authEntry.targetPath, '[REDACTED_PATH]');
  assert.equal(authEntry.beforeSha256, undefined);
  assert.equal(authEntry.afterSha256, undefined);
});

test('#923 AC1: applyDoctorFix writes structured fix metadata (ruleId, ruleVersion, fixAction, targetPath, backupId, beforeSha256, afterSha256) to activity.jsonl', async () => {
  const tmp = makeTempDir();
  try {
    const { isoHome, isoConfig, isoBackup } = makeIsolatedEnv(tmp);
    const hookDir = path.join(isoHome, '.claude', 'hooks');
    fs.mkdirSync(hookDir, { recursive: true });
    const hookFile = path.join(hookDir, 'pre-tool.sh');
    const beforeContent = '#!/usr/bin/env bash\r\necho "hello"\r\n';
    fs.writeFileSync(hookFile, beforeContent, 'utf8');
    const expectedBefore = sha256(beforeContent);

    const item = {
      key: `hook-crlf:${hookFile}`,
      kind: 'hook-crlf',
      severity: 'warn',
      title: 'Hook script has CRLF line endings',
      path: hookFile,
    };
    const plan = await planDoctorFix(item, { cwd: tmp, homeDir: isoHome });
    assert.equal(plan.status, 'planned');

    // Dry run must NOT write activity.jsonl
    const dryRes = await applyDoctorFix(plan, { dryRun: true, configDir: isoConfig, storeDir: isoBackup, homeDir: isoHome });
    assert.equal(dryRes.status, 'planned');
    assert.equal(readActivityLog({ configDir: isoConfig }).entries.length, 0);

    // Real apply writes structured ledger entry
    const res = await applyDoctorFix(plan, {
      configDir: isoConfig,
      storeDir: isoBackup,
      homeDir: isoHome,
      cwd: tmp,
      source: 'cli',
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'applied');
    assert.equal(res.ruleId, 'hook-crlf');
    assert.equal(res.ruleVersion, getDoctorRuleVersion('hook-crlf'));
    assert.equal(res.fixAction, 'strip-crlf');
    assert.equal(res.beforeSha256, expectedBefore);
    assert.equal(res.afterSha256, sha256('#!/usr/bin/env bash\necho "hello"\n'));
    assert.ok(res.backupId, 'expected backupId');
    assert.equal(res.verification?.ok, true);

    const log = readActivityLog({ configDir: isoConfig });
    assert.equal(log.ok, true);
    const fixRec = log.entries.find((e) => e.ruleId === 'hook-crlf');
    assert.ok(fixRec, 'expected structured hook-crlf record in activity.jsonl');
    assert.equal(fixRec.ruleVersion, getDoctorRuleVersion('hook-crlf'));
    assert.equal(fixRec.fixAction, 'strip-crlf');
    assert.equal(fixRec.backupId, res.backupId);
    assert.equal(fixRec.beforeSha256, expectedBefore);
    assert.equal(fixRec.afterSha256, res.afterSha256);
    assert.ok(fixRec.hmVersion, 'expected hmVersion on ledger entry');
  } finally {
    rmTemp(tmp);
  }
});

// ── 2. AC2: Immediate post-fix verification ───────────────────────────────────
test('#923 AC2: immediate post-fix verification passes on valid JSON/TOML/YAML and fails with restore command on broken syntax or new Doctor error', async () => {
  const tmp = makeTempDir();
  try {
    // Valid JSON passes
    const validJson = path.join(tmp, 'settings.json');
    fs.writeFileSync(validJson, '{"hooks": {"PreToolUse": []}}\n', 'utf8');
    const passRes = await verifyDoctorFixPostApply(
      { kind: 'config-syntax', key: `config-syntax:${validJson}`, targetPath: validJson },
      { ok: true, status: 'applied', kind: 'config-syntax', targetPath: validJson, backupId: '20261214T120000Z-11223344' },
      { homeDir: tmp }
    );
    assert.equal(passRes.ok, true);
    assert.equal(passRes.checked, true);
    assert.equal(passRes.syntaxOk, true);
    assert.equal(passRes.newErrors.length, 0);

    // Invalid JSON fails and provides 1-step backup restore command
    const brokenJson = path.join(tmp, 'broken.json');
    fs.writeFileSync(brokenJson, '{"hooks": { broken }}\n', 'utf8');
    const failSyntax = await verifyDoctorFixPostApply(
      { kind: 'config-syntax', key: `config-syntax:${brokenJson}`, targetPath: brokenJson },
      { ok: true, status: 'applied', kind: 'config-syntax', targetPath: brokenJson, backupId: '20261214T120000Z-deadbeef' },
      { homeDir: tmp }
    );
    assert.equal(failSyntax.ok, false);
    assert.equal(failSyntax.syntaxOk, false);
    assert.equal(failSyntax.restoreCommand, 'hm backup restore 20261214T120000Z-deadbeef');
    assert.ok(failSyntax.newErrors.length >= 1);
    const warnMsg = formatPostFixVerificationWarning(failSyntax);
    assert.match(warnMsg, /Post-fix verification failed/i);
    assert.match(warnMsg, /hm backup restore 20261214T120000Z-deadbeef/);

    // Invalid YAML fails
    const brokenYaml = path.join(tmp, 'config.yaml');
    fs.writeFileSync(brokenYaml, 'model:\n\tbad-tab-indent: [unclosed\n', 'utf8');
    const failYaml = await verifyDoctorFixPostApply(
      { kind: 'config-syntax', key: `config-syntax:${brokenYaml}`, targetPath: brokenYaml },
      { ok: true, status: 'applied', kind: 'config-syntax', targetPath: brokenYaml, backupId: '20261214T120000Z-cafebabe' },
      { homeDir: tmp }
    );
    assert.equal(failYaml.ok, false);
    assert.equal(failYaml.syntaxOk, false);

    // Valid syntax but new Doctor error introduced OR target finding failed to clear
    const failNewErr = await verifyDoctorFixPostApply(
      { kind: 'hook-hygiene', key: 'hook-timeout:claude:0', targetPath: validJson },
      { ok: true, status: 'applied', kind: 'hook-hygiene', targetPath: validJson, backupId: '20261214T120000Z-aabbccdd' },
      {
        homeDir: tmp,
        beforeErrorKeys: new Set(['pre-existing-error']),
        runPostDiagnostics: async () => ({
          items: [
            { key: 'pre-existing-error', kind: 'mcp-broken', severity: 'error', title: 'Old error' },
            { key: 'hook-timeout:claude:0', kind: 'hook-hygiene', severity: 'warn', title: 'Still present' },
            { key: 'hook-broken:new', kind: 'hook-broken', severity: 'error', title: 'Newly introduced hook error' },
          ],
        }),
      }
    );
    assert.equal(failNewErr.ok, false);
    assert.equal(failNewErr.syntaxOk, true);
    assert.equal(failNewErr.targetCleared, false);
    assert.equal(failNewErr.newErrors.length, 1);
    assert.equal(failNewErr.newErrors[0].key, 'hook-broken:new');
    assert.match(formatPostFixVerificationWarning(failNewErr), /hm backup restore 20261214T120000Z-aabbccdd/);
  } finally {
    rmTemp(tmp);
  }
});

// ── 3. AC3: Past-fix audit (`hm doctor --audit-fixes`, --json, TUI) ───────────
test('#923 AC3: auditPastDoctorFixes detects ok, drifted, and superseded fixes (#906 uvx cmd/c, #921 SessionEnd timeout:1, #913 log prune)', () => {
  const tmp = makeTempDir();
  try {
    const claudeDir = path.join(tmp, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });

    // Case 1: OK fix (current ruleVersion, matching SHA-256, valid JSON)
    const okFile = path.join(claudeDir, 'ok.json');
    const okText = '{"ok": true}\n';
    fs.writeFileSync(okFile, okText, 'utf8');

    // Case 2: Drifted fix (file edited after fix -> SHA-256 mismatch)
    const driftedFile = path.join(claudeDir, 'drifted.json');
    fs.writeFileSync(driftedFile, '{"edited": "by-user"}\n', 'utf8');

    // Case 3: Superseded #906 — native uvx.exe wrapped in cmd /c by older hm
    const mcpFile = path.join(tmp, '.claude.json');
    const badMcpText = JSON.stringify({
      mcpServers: {
        fetch: { command: 'cmd', args: ['/c', 'uvx', 'mcp-server-fetch'] },
      },
    }, null, 2);
    fs.writeFileSync(mcpFile, badMcpText, 'utf8');

    // Case 4: Superseded #921 — SessionEnd hook forced to "timeout": 1
    const hooksFile = path.join(claudeDir, 'settings.json');
    const badHooksText = JSON.stringify({
      hooks: {
        SessionEnd: [{ hooks: [{ type: 'command', command: 'echo done', timeout: 1 }] }],
      },
    }, null, 2);
    fs.writeFileSync(hooksFile, badHooksText, 'utf8');

    // Case 5: Previously superseded fix already reverted to beforeSha256 -> ok
    const revertedFile = path.join(claudeDir, 'reverted.json');
    const originalHooks = JSON.stringify({
      hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'echo done' }] }] },
    });
    fs.writeFileSync(revertedFile, originalHooks, 'utf8');

    const audit = auditPastDoctorFixes({
      homeDir: tmp,
      platform: 'win32',
      isNativeRunner: (r) => r === 'uvx',
      availableBackupIds: ['20261214T100000Z-11111111', '20261214T100100Z-22222222'],
      entries: [
        {
          timestamp: '2026-12-14T10:00:00.000Z',
          source: 'cli',
          action: 'repair',
          ruleId: 'config-syntax:json',
          ruleVersion: DOCTOR_RULE_VERSIONS['config-syntax:json'],
          fixAction: 'remove-trailing-comma',
          targetPath: '~/.claude/ok.json',
          afterSha256: sha256(okText),
          hmVersion: '2.16.0',
        },
        {
          timestamp: '2026-12-14T10:01:00.000Z',
          source: 'cli',
          action: 'repair',
          ruleId: 'config-syntax:json',
          ruleVersion: DOCTOR_RULE_VERSIONS['config-syntax:json'],
          fixAction: 'remove-trailing-comma',
          targetPath: '~/.claude/drifted.json',
          backupId: '20261214T100100Z-22222222',
          afterSha256: sha256('{"original": true}\n'),
          hmVersion: '2.16.0',
        },
        {
          timestamp: '2026-12-14T10:02:00.000Z',
          source: 'cli',
          action: 'repair',
          ruleId: 'mcp-windows',
          ruleVersion: '1',
          fixAction: 'wrap-cmd-c',
          targetPath: '~/.claude.json',
          backupId: '20261214T100000Z-11111111',
          beforeSha256: sha256('before-mcp'),
          afterSha256: sha256(badMcpText),
          hmVersion: '2.15.0',
        },
        {
          timestamp: '2026-12-14T10:03:00.000Z',
          source: 'tui',
          action: 'repair',
          ruleId: 'hook-hygiene:missing-timeout-claude',
          ruleVersion: '1',
          fixAction: 'set-hook-timeout',
          targetPath: '~/.claude/settings.json',
          backupId: '20261214T100100Z-22222222',
          afterSha256: sha256(badHooksText),
          hmVersion: '2.15.0',
        },
        {
          timestamp: '2026-12-14T10:04:00.000Z',
          source: 'cli',
          action: 'repair',
          ruleId: 'hook-hygiene:missing-timeout-claude',
          ruleVersion: '1',
          fixAction: 'set-hook-timeout',
          targetPath: '~/.claude/reverted.json',
          beforeSha256: sha256(originalHooks),
          afterSha256: sha256('{"timeout":1}'),
          hmVersion: '2.15.0',
        },
        {
          timestamp: '2026-12-14T10:05:00.000Z',
          source: 'cli',
          action: 'repair',
          ruleId: 'cache-bloat',
          ruleVersion: '1',
          fixAction: 'prune-cache',
          targetPath: '~/.codex/log',
          hmVersion: '2.15.0',
        },
      ],
    });

    assert.equal(audit.mode, 'audit-fixes');
    assert.equal(audit.ok, false);
    assert.equal(audit.retractedRegistryCount, SUPERSEDED_DOCTOR_FIXES.length);
    assert.equal(audit.summary.total, 6);
    assert.equal(audit.summary.ok, 2);
    assert.equal(audit.summary.drifted, 1);
    assert.equal(audit.summary.superseded, 3);
    assert.equal(audit.summary.restorable, 3);

    const byTarget = new Map(audit.findings.map((f) => [f.targetPath, f]));
    assert.equal(byTarget.get('~/.claude/ok.json')?.status, 'ok');
    assert.equal(byTarget.get('~/.claude/drifted.json')?.status, 'drifted');
    assert.equal(byTarget.get('~/.claude/reverted.json')?.status, 'ok');

    const mcpFinding = byTarget.get('~/.claude.json');
    assert.equal(mcpFinding?.status, 'superseded');
    assert.equal(mcpFinding?.supersededBy, 'superseded:mcp-windows-native-uvx-cmd-wrap');
    assert.equal(mcpFinding?.issueRef, '#906');
    assert.equal(mcpFinding?.backupAvailable, true);
    assert.equal(mcpFinding?.restoreCommand, 'hm backup restore 20261214T100000Z-11111111');

    const hookFinding = byTarget.get('~/.claude/settings.json');
    assert.equal(hookFinding?.status, 'superseded');
    assert.equal(hookFinding?.supersededBy, 'superseded:hook-session-end-timeout-1s');
    assert.equal(hookFinding?.issueRef, '#921');
    assert.equal(hookFinding?.restoreCommand, 'hm backup restore 20261214T100100Z-22222222');

    const logFinding = byTarget.get('~/.codex/log');
    assert.equal(logFinding?.status, 'superseded');
    assert.equal(logFinding?.supersededBy, 'superseded:cache-bloat-live-log-prune');

    // JSON contract validation must pass
    const contractRes = validateCliJsonPayload('doctor', audit);
    assert.equal(contractRes.ok, true, `Contract failed: ${contractRes.errors.join('; ')}`);

    // Text formatter renders clean status badges and restore commands
    const text = stripAnsi(formatDoctorFixAuditText(audit, { cols: 100 }));
    assert.match(text, /\[SUPERSEDED\]/);
    assert.match(text, /\[DRIFTED\]/);
    assert.match(text, /\[OK\]/);
    assert.match(text, /hm backup restore 20261214T100000Z-11111111/);
    assert.equal(compareSemverSimple('2.15.0', '2.16.0'), -1);
    assert.equal(compareSemverSimple('2.16.0', '2.16.0'), 0);
  } finally {
    rmTemp(tmp);
  }
});

test('#923 AC3 CLI: hm doctor --audit-fixes [--json|--ci|--strict] end-to-end and conflict guards', () => {
  const tmp = makeTempDir();
  try {
    const { isoHome, isoConfig, env } = makeIsolatedEnv(tmp);

    // 1. Empty activity log -> clean exit 0 and valid JSON contract
    const emptyRes = runCli(['doctor', '--audit-fixes', '--json'], env, tmp);
    assert.equal(emptyRes.status, 0, emptyRes.stderr);
    const emptyJson = JSON.parse(emptyRes.stdout);
    assert.equal(emptyJson.mode, 'audit-fixes');
    assert.equal(emptyJson.ok, true);
    assert.equal(emptyJson.summary.total, 0);
    assert.equal(validateCliJsonPayload('doctor', emptyJson).ok, true);

    // 2. Seed a superseded SessionEnd timeout:1 fix in activity.jsonl
    const claudeDir = path.join(isoHome, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    const settingsPath = path.join(claudeDir, 'settings.json');
    const badText = JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'echo x', timeout: 1 }] }] } });
    fs.writeFileSync(settingsPath, badText, 'utf8');

    const appended = appendActivity(
      {
        action: 'repair',
        source: 'cli',
        outcome: 'ok',
        summary: 'Set timeout on SessionEnd hook',
        ruleId: 'hook-hygiene:missing-timeout-claude',
        ruleVersion: '1',
        fixAction: 'set-hook-timeout',
        targetPath: settingsPath,
        backupId: '20261214T120000Z-abcdef12',
        afterSha256: sha256(badText),
        hmVersion: '2.15.0',
      },
      { configDir: isoConfig, homeDir: isoHome }
    );
    assert.equal(appended.written, true);

    const auditRes = runCli(['doctor', '--audit-fixes', '--json', '--ci'], env, tmp);
    assert.equal(auditRes.status, 1, 'CI mode must exit 1 when superseded fixes exist');
    const auditJson = JSON.parse(auditRes.stdout);
    assert.equal(auditJson.summary.superseded, 1);
    assert.equal(auditJson.findings[0].supersededBy, 'superseded:hook-session-end-timeout-1s');
    assert.equal(validateCliJsonPayload('doctor', auditJson).ok, true);

    // 3. Conflicting options fail cleanly with exit 2
    const conflictRes = runCli(['doctor', '--audit-fixes', '--fix'], env, tmp);
    assert.equal(conflictRes.status, 2);
  } finally {
    rmTemp(tmp);
  }
});

test('#923 AC3 TUI: Doctor tab [A], Enter menu, and Command Palette invoke past-fix audit modal', async () => {
  const audit = auditPastDoctorFixes({ entries: [] });
  const modal = buildDoctorFixAuditModal(audit);
  assert.equal(modal.title, 'Doctor Past-Fix Audit');
  assert.ok(modal.lines.some((l) => stripAnsi(l).includes('No structured Doctor fixes recorded')));

  // openDoctorFixAuditModalImpl updates state.textModal and calls render()
  const state = { textModal: null, harnesses: [], doctorDiagnostics: { items: [] } };
  let rendered = 0;
  await openDoctorFixAuditModalImpl({ state, core: { render: () => rendered++, setNotice: () => {} } }, { entries: [] });
  assert.ok(state.textModal);
  assert.equal(rendered, 1);

  // Doctor tab keypress [A] invokes openDoctorFixAuditModal
  let auditCalls = 0;
  const handled = await handleDoctorTabKeypress(
    {
      state,
      services: {},
      core: { getActiveItem: () => null, render: () => {}, setNotice: () => {} },
      actions: { openDoctorFixAuditModal: () => auditCalls++ },
    },
    'A',
    {}
  );
  assert.equal(handled, true);
  assert.equal(auditCalls, 1);

  // Enter Action Menu on Doctor tab includes `tab:audit-doctor-fixes`
  const menuState = { ...state, tab: 'doctor', actionMenu: null, harnesses: [] };
  const menuCtrl = createActionMenuController({
    state: menuState,
    runtime: {},
    services: {},
    core: { render: () => {}, setNotice: () => {}, getTabId: () => 'doctor', getActiveItem: () => null, getActiveSelectionIdx: () => 0 },
    actions: {
      copyRedactedDoctorReport: () => {},
      runBatchNativeDoctors: () => {},
      openDoctorFixAuditModal: () => auditCalls++,
    },
  });
  menuCtrl.openActionMenu();
  const auditMenuAction = (menuState.actionMenu?.actions || []).find((it) => it?.id === 'tab:audit-doctor-fixes');
  assert.ok(auditMenuAction, 'Doctor Enter action menu must include tab:audit-doctor-fixes');
  auditMenuAction.run();
  assert.equal(auditCalls, 2);
  // Command Palette includes `action:audit-doctor-fixes`
  let paletteCalled = 0;
  const paletteItems = buildShortcutPaletteItems(
    { tab: 'doctor' },
    { pressKey: () => {}, auditDoctorFixes: () => paletteCalled++ },
    ['installed', 'discover', 'doctor']
  );
  const auditPaletteItem = paletteItems.find((it) => it.id === 'action:audit-doctor-fixes');
  assert.ok(auditPaletteItem, 'Command Palette must include action:audit-doctor-fixes');
  auditPaletteItem.run();
  assert.equal(paletteCalled, 1);
});

// ── 4. Review hardening regressions (#923 R1) ────────────────────────────────
test('#923 R1: auditPastDoctorFixes reads real backup snapshots, fails on unreadable activity.jsonl, and flags unverifiable digests', async () => {
  const tmp = makeTempDir();
  try {
    const { isoHome, isoConfig, isoBackup, env } = makeIsolatedEnv(tmp);
    const { createBackupSnapshot } = await import('../../src/backup.js');

    // 1. Real backup snapshot is detected via listBackupSnapshots({ backupDir })
    const cfgFile = path.join(isoHome, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
    const badHooks = JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'echo x', timeout: 1 }] }] } });
    fs.writeFileSync(cfgFile, badHooks, 'utf8');
    const snap = createBackupSnapshot({
      trigger: 'doctor-fix-hook-hygiene',
      homeDir: isoHome,
      backupDir: isoBackup,
      configDir: isoConfig,
      extraAllowedRoots: [isoHome],
      fileTargets: [cfgFile],
    });
    assert.equal(snap.ok, true, snap.error);
    assert.ok(snap.snapshot?.id);

    const withRealBackup = auditPastDoctorFixes({
      homeDir: isoHome,
      configDir: isoConfig,
      backupDir: isoBackup,
      entries: [
        {
          timestamp: '2026-12-14T10:00:00.000Z',
          source: 'cli',
          action: 'repair',
          ruleId: 'hook-hygiene:missing-timeout-claude',
          ruleVersion: '1',
          fixAction: 'set-hook-timeout',
          targetPath: '~/.claude/settings.json',
          backupId: snap.snapshot.id,
          afterSha256: sha256(badHooks),
          hmVersion: '2.15.0',
        },
      ],
    });
    assert.equal(withRealBackup.findings[0].backupAvailable, true, 'real snapshot from listBackupSnapshots must be marked available');
    assert.equal(withRealBackup.findings[0].restoreCommand, `hm backup restore ${snap.snapshot.id}`);

    // 2. Oversized (>2 MiB) target whose digest is unavailable must report drifted (never ok)
    const hugeFile = path.join(isoHome, '.claude', 'huge.txt');
    fs.writeFileSync(hugeFile, Buffer.alloc(2 * 1024 * 1024 + 16, 0x61));
    const hugeAudit = auditPastDoctorFixes({
      homeDir: isoHome,
      availableBackupIds: [],
      entries: [
        {
          timestamp: '2026-12-14T10:00:00.000Z',
          source: 'cli',
          action: 'repair',
          ruleId: 'hook-crlf',
          ruleVersion: DOCTOR_RULE_VERSIONS['hook-crlf'],
          fixAction: 'strip-crlf',
          targetPath: '~/.claude/huge.txt',
          afterSha256: sha256('small'),
          hmVersion: '2.16.0',
        },
      ],
    });
    assert.equal(hugeAudit.findings[0].status, 'drifted', 'unverifiable digest must never claim status ok');
    assert.match(hugeAudit.findings[0].reason, /could not be hashed/i);

    // 3. Unreadable/unsafe activity.jsonl (directory at activity.jsonl) fails the audit and exits 1
    const badCfgDir = path.join(tmp, 'bad-cfg');
    fs.mkdirSync(path.join(badCfgDir, 'activity.jsonl'), { recursive: true });
    const badAudit = auditPastDoctorFixes({ configDir: badCfgDir, homeDir: isoHome });
    assert.equal(badAudit.ok, false);
    assert.ok(badAudit.error, 'expected error message on unreadable activity.jsonl');
    const modal = buildDoctorFixAuditModal(badAudit);
    assert.ok(modal.lines.some((l) => stripAnsi(l).includes('[ERROR]')));
    const cliBad = runCli(['doctor', '--audit-fixes', '--json'], { ...env, HM_CONFIG_DIR: badCfgDir }, tmp);
    assert.equal(cliBad.status, 1, 'CLI must exit 1 when activity.jsonl cannot be read');
    assert.equal(JSON.parse(cliBad.stdout).ok, false);
  } finally {
    rmTemp(tmp);
  }
});

test('#923 R1: post-fix verification never reads protected auth.json contents and rejects skipped oversized syntax checks', async () => {
  const tmp = makeTempDir();
  try {
    // 1. Protected auth.json passes auth-perms verification on mode bits alone (no false syntax error, no content hash)
    const codexDir = path.join(tmp, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const authPath = path.join(codexDir, 'auth.json');
    fs.writeFileSync(authPath, JSON.stringify({ api_key: ['sk', 'dummy', '123456789012'].join('-') }), 'utf8');
    if (process.platform !== 'win32') fs.chmodSync(authPath, 0o600);

    const mockMode600Fs = {
      constants: { O_RDONLY: 0, O_NOFOLLOW: 0x20000, O_NONBLOCK: 0x800 },
      openSync: () => 99,
      fstatSync: () => ({ isFile: () => true, mode: 0o100600 }),
      closeSync: () => {},
    };
    const authVerify = await verifyDoctorFixPostApply(
      { kind: 'auth-perms', key: `auth-perms:${authPath}`, targetPath: authPath },
      { ok: true, status: 'applied', kind: 'auth-perms', targetPath: authPath },
      { platform: 'linux', homeDir: tmp, ...(process.platform === 'win32' ? { fsOps: mockMode600Fs } : {}) }
    );
    assert.equal(authVerify.ok, true, `auth-perms verify should pass without syntax-reading auth.json: ${JSON.stringify(authVerify.issues)}`);
    assert.equal(authVerify.syntaxOk, true);
    assert.equal(authVerify.newErrors.length, 0);

    // 2. Oversized JSON (>512 KiB) skipped by validateConfigSyntax must NOT report verification ok
    const bigJson = path.join(tmp, 'oversized.json');
    fs.writeFileSync(bigJson, `{"pad":"${'x'.repeat(600 * 1024)}"}\n`, 'utf8');
    const bigVerify = await verifyDoctorFixPostApply(
      { kind: 'config-syntax', key: `config-syntax:${bigJson}`, targetPath: bigJson },
      { ok: true, status: 'applied', kind: 'config-syntax', targetPath: bigJson, backupId: '20261214T120000Z-11223344' },
      { homeDir: tmp }
    );
    assert.equal(bigVerify.ok, false, 'skipped syntax check must not report verified ok');
    assert.equal(bigVerify.syntaxOk, false);
    assert.match(bigVerify.issues[0] || '', /Unverified/i);
  } finally {
    rmTemp(tmp);
  }
});

test('#923 R2: ruleVersion precedence, exact targetPath spacing, TOML per-section matching, symlinked ancestor refusal, and unavailable path drift', () => {
  const tmp = makeTempDir();
  try {
    // 1. ruleVersion '2' takes precedence over hmVersion '2.15.0' (never falsely flagged as retracted v1)
    const v2Audit = auditPastDoctorFixes({
      homeDir: tmp,
      availableBackupIds: [],
      entries: [
        {
          timestamp: '2026-12-14T10:00:00.000Z',
          source: 'cli',
          action: 'repair',
          ruleId: 'cache-bloat',
          ruleVersion: '2',
          fixAction: 'prune-cache',
          targetPath: '~/.codex/log',
          hmVersion: '2.15.0',
        },
      ],
    });
    assert.equal(v2Audit.findings[0].status, 'ok', 'v2 fix on hm 2.15.0 must NOT be flagged as retracted v1');

    // 2. Repeated spaces in targetPath are preserved; overlong paths become [PATH_TOO_LONG]
    const spacedTildePath = '~/my  project/settings.json';
    const spacedTildeEntry = sanitizeActivityEntry({ action: 'repair', ruleId: 'config-syntax:json', targetPath: spacedTildePath });
    assert.equal(spacedTildeEntry?.targetPath, spacedTildePath);
    const spacedPath = path.join(tmp, 'my  project', 'settings.json');
    const spacedEntry = sanitizeActivityEntry({ action: 'repair', ruleId: 'config-syntax:json', targetPath: spacedPath }, { homeDir: tmp });
    assert.equal(spacedEntry?.targetPath, path.join('~', 'my  project', 'settings.json'));
    const siblingSpacePath = path.join(path.dirname(tmp), `${path.basename(tmp)} copy`, 'settings.json');
    const siblingEntry = sanitizeActivityEntry(
      { action: 'repair', ruleId: 'config-syntax:json', targetPath: siblingSpacePath },
      { homeDir: tmp }
    );
    assert.ok(!siblingEntry?.targetPath?.startsWith('~ '), 'homeDir boundary must not rewrite sibling dir with space suffix into "~ copy/..."');
    const overlongEntry = sanitizeActivityEntry({ action: 'repair', ruleId: 'config-syntax:json', targetPath: `/tmp/${'a'.repeat(600)}/x.json` });
    assert.equal(overlongEntry?.targetPath, '[PATH_TOO_LONG]');

    // 3. Recorded afterSha256 with unavailable/redacted targetPath reports drifted (never ok)
    const unavailAudit = auditPastDoctorFixes({
      homeDir: tmp,
      availableBackupIds: [],
      entries: [
        {
          timestamp: '2026-12-14T10:00:00.000Z',
          source: 'cli',
          action: 'repair',
          ruleId: 'config-syntax:json',
          ruleVersion: DOCTOR_RULE_VERSIONS['config-syntax:json'],
          fixAction: 'remove-trailing-comma',
          targetPath: '[PATH_TOO_LONG]',
          afterSha256: sha256('expected'),
        },
      ],
    });
    assert.equal(unavailAudit.findings[0].status, 'drifted');
    assert.match(unavailAudit.findings[0].reason, /unavailable or redacted/i);

    // 4. TOML cmd/c + uvx split across different [mcp_servers.*] sections must NOT match as superseded
    const codexDir = path.join(tmp, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const splitToml = path.join(codexDir, 'config.toml');
    const splitText = [
      '# command = "cmd"',
      '# args = ["/c", "uvx", "foo"]',
      '[mcp_servers.alpha]',
      'command = "cmd"',
      'args = ["/c", "npx", "-y", "pkg"]',
      '[mcp_servers.beta]',
      'command = "uvx"',
      'args = ["/c", "uvx", "ignored"]',
    ].join('\n');
    fs.writeFileSync(splitToml, splitText, 'utf8');
    const splitAudit = auditPastDoctorFixes({
      homeDir: tmp,
      platform: 'win32',
      isNativeRunner: (r) => r === 'uvx',
      availableBackupIds: [],
      entries: [
        {
          timestamp: '2026-12-14T10:00:00.000Z',
          source: 'cli',
          action: 'repair',
          ruleId: 'mcp-windows',
          ruleVersion: '1',
          fixAction: 'wrap-cmd-c',
          targetPath: '~/.codex/config.toml',
          afterSha256: sha256(splitText),
          hmVersion: '2.15.0',
        },
      ],
    });
    assert.notEqual(splitAudit.findings[0].status, 'superseded', 'split TOML sections must not match cmd /c uvx wrapper');

    // 5. Symlinked parent directory under homeDir is refused before hashing
    const outsideDir = makeTempDir('hm-outside-923-');
    try {
      const secretFile = path.join(outsideDir, 'settings.json');
      fs.writeFileSync(secretFile, '{"k": 1}\n', 'utf8');
      const linkParent = path.join(tmp, '.linked-dir');
      let linked = false;
      try {
        fs.symlinkSync(outsideDir, linkParent, 'dir');
        linked = true;
      } catch {
        // Skip symlink assertion on Windows without symlink privileges.
      }
      if (linked) {
        const symAudit = auditPastDoctorFixes({
          homeDir: tmp,
          availableBackupIds: [],
          entries: [
            {
              timestamp: '2026-12-14T10:00:00.000Z',
              source: 'cli',
              action: 'repair',
              ruleId: 'config-syntax:json',
              ruleVersion: DOCTOR_RULE_VERSIONS['config-syntax:json'],
              fixAction: 'remove-trailing-comma',
              targetPath: '~/.linked-dir/settings.json',
              afterSha256: sha256('{"k": 1}\n'),
            },
          ],
        });
        assert.equal(symAudit.findings[0].currentSha256, null, 'must never hash through a symlinked parent directory');
        assert.equal(symAudit.findings[0].status, 'drifted');
      }
    } finally {
      rmTemp(outsideDir);
    }
  } finally {
    rmTemp(tmp);
  }
});

test('#923 R3: TOML single/multiline uvx wrap detection, anchor escape refusal, exact rollback precedence, auth-perms metadata audit, and 1 MiB hook-crlf verify', async () => {
  const tmp = makeTempDir();
  try {
    const codexDir = path.join(tmp, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });

    // 1. Positive TOML single-line & multiline cmd /c uvx detection
    for (const [name, tomlText] of [
      ['single.toml', '[mcp_servers.demo]\ncommand = "cmd"\nargs = ["/c", "uvx", "demo"]\n'],
      ['multi.toml', '[mcp_servers.demo]\ncommand = "cmd"\nargs = [\n  "/c",\n  "uvx",\n  "demo",\n]\n'],
    ]) {
      const f = path.join(codexDir, name);
      fs.writeFileSync(f, tomlText, 'utf8');
      const res = auditPastDoctorFixes({
        homeDir: tmp,
        platform: 'win32',
        isNativeRunner: (r) => r === 'uvx',
        availableBackupIds: [],
        entries: [
          {
            timestamp: '2026-12-14T10:00:00.000Z',
            source: 'cli',
            action: 'repair',
            ruleId: 'mcp-windows',
            ruleVersion: '1',
            fixAction: 'wrap-cmd-c',
            targetPath: `~/.codex/${name}`,
            afterSha256: sha256(tomlText),
            hmVersion: '2.15.0',
          },
        ],
      });
      assert.equal(res.findings[0].status, 'superseded', `TOML ${name} must match retracted uvx cmd/c wrap`);
      assert.equal(res.findings[0].supersededBy, 'superseded:mcp-windows-native-uvx-cmd-wrap');
    }

    // 2. ~/../ escape outside homeDir is refused (never hashed)
    const escapeAudit = auditPastDoctorFixes({
      homeDir: path.join(tmp, 'subhome'),
      availableBackupIds: [],
      entries: [
        {
          timestamp: '2026-12-14T10:00:00.000Z',
          source: 'cli',
          action: 'repair',
          ruleId: 'config-syntax:json',
          ruleVersion: DOCTOR_RULE_VERSIONS['config-syntax:json'],
          fixAction: 'remove-trailing-comma',
          targetPath: '~/../.codex/single.toml',
          afterSha256: sha256('x'),
        },
      ],
    });
    assert.equal(escapeAudit.findings[0].currentSha256, null, 'escape via ~/../ must never be hashed');
    assert.equal(escapeAudit.findings[0].status, 'drifted');

    // 3. Exact rollback (currentSha256 === beforeSha256) wins over file-wide 30s timeout signature
    const rollbackFile = path.join(tmp, 'rollback.json');
    const originalWithUser30s = JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo custom', timeout: 30 }] }] },
    });
    fs.writeFileSync(rollbackFile, originalWithUser30s, 'utf8');
    const rbAudit = auditPastDoctorFixes({
      homeDir: tmp,
      availableBackupIds: [],
      entries: [
        {
          timestamp: '2026-12-14T10:00:00.000Z',
          source: 'cli',
          action: 'repair',
          ruleId: 'hook-hygiene:missing-timeout-claude',
          ruleVersion: '1',
          fixAction: 'set-hook-timeout',
          targetPath: '~/rollback.json',
          beforeSha256: sha256(originalWithUser30s),
          afterSha256: sha256('different-post-fix-bytes'),
          hmVersion: '2.15.0',
        },
      ],
    });
    assert.equal(rbAudit.findings[0].status, 'ok', 'exact rollback to beforeSha256 must report ok');

    // 4. Missing wrap-cmd-c target reports drifted (not superseded) because content could have been legitimate npx
    const missingMcp = auditPastDoctorFixes({
      homeDir: tmp,
      availableBackupIds: [],
      entries: [
        {
          timestamp: '2026-12-14T10:00:00.000Z',
          source: 'cli',
          action: 'repair',
          ruleId: 'mcp-windows',
          ruleVersion: '1',
          fixAction: 'wrap-cmd-c',
          targetPath: '~/.claude-missing.json',
          afterSha256: sha256('gone'),
          hmVersion: '2.15.0',
        },
      ],
    });
    assert.equal(missingMcp.findings[0].status, 'drifted');

    // 5. auth-perms audit uses metadata-only check (detects widened 0644 without hashing bytes)
    if (process.platform !== 'win32') {
      const hmCfg = path.join(tmp, '.config', 'harness-mgr', 'config.json');
      fs.mkdirSync(path.dirname(hmCfg), { recursive: true });
      fs.writeFileSync(hmCfg, '{"theme":"dark"}\n', 'utf8');
      fs.chmodSync(hmCfg, 0o644);
      const wideAudit = auditPastDoctorFixes({
        homeDir: tmp,
        platform: 'linux',
        availableBackupIds: [],
        entries: [
          {
            timestamp: '2026-12-14T10:00:00.000Z',
            source: 'cli',
            action: 'repair',
            ruleId: 'auth-perms',
            ruleVersion: '2',
            fixAction: 'chmod-0600',
            targetPath: '~/.config/harness-mgr/config.json',
          },
        ],
      });
      assert.equal(wideAudit.findings[0].currentSha256, null, 'auth-perms audit must never hash file bytes');
      assert.equal(wideAudit.findings[0].status, 'drifted');
    }

    // 6. 700 KiB hook script (between 512 KiB and 1 MiB) passes hook-crlf post-fix verification
    const largeHook = path.join(tmp, 'large-hook.sh');
    fs.writeFileSync(largeHook, `#!/usr/bin/env bash\n#${'a'.repeat(700 * 1024)}\n`, 'utf8');
    const crlfVerify = await verifyDoctorFixPostApply(
      { kind: 'hook-crlf', key: `hook-crlf:${largeHook}`, targetPath: largeHook },
      { ok: true, status: 'applied', kind: 'hook-crlf', targetPath: largeHook },
      { homeDir: tmp }
    );
    assert.equal(crlfVerify.ok, true, `700 KiB LF hook must pass 1 MiB CRLF verify: ${JSON.stringify(crlfVerify.issues)}`);
  } finally {
    rmTemp(tmp);
  }
});

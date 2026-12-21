import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import {
  applyDuplicateHarnessFix,
  applyDuplicateWithBackup,
  planDuplicateHarnessFix,
} from '../../src/doctor/fixers/duplicate-harness.js';
import { applyAuthPermsFix, planAuthPermsFix } from '../../src/doctor/fixers/auth-perms.js';
import { applyNpmAllowScriptsFix, planNpmAllowScriptsFix } from '../../src/doctor/fixers/npm-allow-scripts.js';
import { applyLspBrokenFix, applyLspUnwiredFix, planLspBrokenFix } from '../../src/doctor/fixers/lsp.js';
import {
  applyArtifactFix,
  applyRepairFix,
  applyStaleLockFix,
  planArtifactFix,
  planRepairFix,
  planStaleLockFix,
} from '../../src/doctor/fixers/cleanup.js';
import { previewEcosystemItem } from '../../src/ecosystem/preview.js';
import {
  attachSbomToBackupSnapshot,
  getBackupSnapshotSbomPath,
  mergeBackupSbomSizes,
  readBackupSnapshotSbom,
  resolveAttachableBackupSbom,
} from '../../src/repro/backup-sbom.js';
import {
  CLI_AUTO_BACKUP_SKIP_COMMANDS,
  isEligibleForCliAutoBackup,
  maybeRunCliAutoBackup,
  runBackupAutoCommand,
  spawnDetachedAutoBackup,
} from '../../src/cli/backup-auto.js';
import {
  buildWslCompareProbeScript,
  collectWslInventorySnapshot,
  parseWslCompareProbeOutput,
} from '../../src/remote/compare-wsl.js';
import {
  collectLocalInventorySnapshot,
  handleRemoteDataRpc,
  isAuthOrSecretPath,
  readRedactedTextFile,
  redactFileTextForWire,
  toLogicalPath,
} from '../../src/remote/data-rpc.js';
import {
  MAX_BUNDLE_FILES,
  REPRO_BUNDLE_FORMAT,
  REPRO_ENV_SCHEMA_VERSION,
  REPRO_INTEGRITY_SCHEMA_VERSION,
  classifyReproConfigRelPath,
  inspectReproBundle,
  isSafeBundleRelPath,
} from '../../src/repro/inspect.js';
import { previewShellProfile } from '../../src/shell-profiles/preview.js';
import { attachShellProfileDrift, diffShellProfile, driftLabel } from '../../src/shell-profiles/drift.js';
import {
  applyFrontmatterToggle,
  parseGlobListInput,
  planClaudeSkillLazyLoad,
  planCursorRuleLazyLoad,
  suggestClaudeSkillPaths,
  suggestCursorGlobs,
  transformClaudeSkillLazyLoad,
  transformCursorMdcLazyLoad,
} from '../../src/ecosystem/lazy-load-toggles.js';
import { createBackupSnapshot } from '../../src/backup.js';
import { rmTemp } from '../helpers/rm-temp.js';

const FAKE_TOKEN = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2'].join('-');
const FAKE_TOKEN_2 = ['sk', 'proj', 'Z9y8X7w6V5u4T3s2R1q0P9o8'].join('-');

function makeTempDir(t, prefix = 'hm-1140-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTemp(dir));
  return dir;
}

function sha256(textOrBuf) {
  return crypto.createHash('sha256').update(textOrBuf).digest('hex');
}

function withEnvOverrides(t, overrides) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = Object.hasOwn(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

// ── 1. src/doctor/fixers/duplicate-harness.js ───────────────────────────────

test('#1140 duplicate-harness: planDuplicateHarnessFix handles missing action, unsafe active copy, and valid plans', async (t) => {
  const dir = makeTempDir(t, 'hm-1140-dup-');
  const activeBin = path.join(dir, 'codex');
  fs.writeFileSync(activeBin, '#!/bin/sh\necho codex\n');

  const noAction = await planDuplicateHarnessFix({ harness: { id: 'codex', name: 'Codex' } });
  assert.equal(noAction.ok, true);
  assert.equal(noAction.status, 'skipped');
  assert.match(noAction.reason, /no automated removal action/);

  // Empty activePath triggers active-copy safety refusal in getDedupeActiveCopyUnsafeReason
  const unsafe = await planDuplicateHarnessFix({
    harness: { id: 'codex', name: 'Codex', source: 'npm', activePath: '', installedVersion: '1.0.0' },
    duplicate: {
      source: 'brew',
      path: '/opt/homebrew/bin/codex',
      sizeBytes: 1024,
      removeAction: { label: 'brew uninstall codex', cmd: 'brew', args: ['uninstall', 'codex'] },
    },
  });
  assert.equal(unsafe.ok, true);
  assert.equal(unsafe.status, 'skipped');
  assert.match(unsafe.reason, /Refusing automatic duplicate removal/);

  const valid = await planDuplicateHarnessFix({
    harness: {
      id: 'codex',
      name: 'Codex',
      source: 'npm',
      activePath: activeBin,
      installedVersion: '1.2.3',
    },
    duplicate: {
      source: 'brew',
      path: path.join(dir, 'dup-codex'),
      sizeBytes: 4096,
      removeAction: { label: 'brew uninstall codex', cmd: 'brew', args: ['uninstall', 'codex'] },
    },
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.status, 'planned');
  assert.equal(valid.estimatedBytes, 4096);
  assert.equal(valid.previewLines.length, 3);
});

test('#1140 duplicate-harness: applyDuplicateWithBackup respects abort, backup failure, force override, and batch keepSnapshotIds', async () => {
  const ac = new AbortController();
  ac.abort();
  const cancelled = await applyDuplicateWithBackup(
    { id: 'codex' },
    { signal: ac.signal, preBackup: async () => ({ ok: true, backupId: 'snap-1' }) },
    async () => ({ ok: true })
  );
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.cancelled, true);

  let removed = false;
  const aborted = await applyDuplicateWithBackup(
    { id: 'codex' },
    { preBackup: async () => ({ ok: false, error: 'disk full' }) },
    async () => {
      removed = true;
      return { ok: true };
    }
  );
  assert.equal(aborted.ok, false);
  assert.equal(removed, false);
  assert.match(aborted.error, /Pre-mutation backup failed.*--force/);

  const keepSnapshotIds = new Set();
  const forced = await applyDuplicateWithBackup(
    { id: 'codex' },
    {
      force: true,
      batches: { keepSnapshotIds },
      preBackup: async () => ({ ok: false, error: 'disk full', backupId: 'snap-forced' }),
    },
    async () => {
      removed = true;
      return { ok: true };
    }
  );
  assert.equal(forced.ok, true);
  assert.equal(removed, true);
  assert.equal(keepSnapshotIds.has('snap-forced'), true);
});

test('#1140 duplicate-harness: applyDuplicateHarnessFix covers unsafe abort, injected remover pass/fail, and backup-guarded path', async (t) => {
  const dir = makeTempDir(t, 'hm-1140-dupf-');
  const activeBin = path.join(dir, 'codex');
  fs.writeFileSync(activeBin, '#!/bin/sh\necho codex\n');

  const unsafePlan = {
    kind: 'duplicate',
    key: 'dup:codex',
    title: 'Remove dup',
    item: {
      harness: { id: 'codex', name: 'Codex', source: 'npm', activePath: '', installedVersion: '1.0.0' },
      duplicate: { source: 'brew', path: '/home/tester/.local/bin/dup-codex', removeAction: { label: 'rm', kind: 'unlink' } },
    },
  };
  const unsafeRes = await applyDuplicateHarnessFix(unsafePlan);
  assert.equal(unsafeRes.ok, false);
  assert.equal(unsafeRes.status, 'failed');
  assert.match(unsafeRes.error, /Aborted duplicate removal/);

  const safePlan = {
    kind: 'duplicate',
    key: 'dup:codex',
    title: 'Remove dup',
    item: {
      harness: { id: 'codex', name: 'Codex', source: 'npm', activePath: activeBin, installedVersion: '1.0.0' },
      duplicate: {
        source: 'brew',
        path: path.join(dir, 'dup-codex'),
        sizeBytes: 2048,
        removeAction: { label: 'brew uninstall codex', cmd: 'brew', args: ['uninstall', 'codex'] },
      },
    },
  };

  const failRes = await applyDuplicateHarnessFix(safePlan, {
    removeInstallAction: async () => ({ ok: false, error: 'permission denied' }),
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.status, 'failed');
  assert.match(failRes.error, /permission denied/);

  const okRes = await applyDuplicateHarnessFix(safePlan, {
    preBackup: async () => ({ ok: true, backupId: 'snap-dup' }),
    removeInstallAction: async () => ({ ok: true }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 'applied');
  assert.equal(okRes.freedBytes, 2048);
});

// ── 2. src/doctor/fixers/auth-perms.js ──────────────────────────────────────

test('#1140 auth-perms: planAuthPermsFix & applyAuthPermsFix cover cross-OS, symlink, mode, and fs error branches', () => {
  const mockAuthPath = '/home/tester/.codex/auth.json';
  assert.equal(planAuthPermsFix({ path: '' }).status, 'failed');
  assert.equal(planAuthPermsFix({ path: 'a\0b' }).status, 'failed');
  assert.match(planAuthPermsFix({ path: '\\\\wsl$\\Ubuntu\\home\\a\\.auth.json' }).error, /remote\/UNC\/WSL/);

  const winPlan = planAuthPermsFix({ path: mockAuthPath }, { platform: 'win32' });
  assert.equal(winPlan.status, 'skipped');
  assert.equal(winPlan.fixTier, 'manual-guided');
  const winApply = applyAuthPermsFix(winPlan, { platform: 'win32' });
  assert.equal(winApply.status, 'skipped');

  const makeMockFs = ({ mode = 0o644, isFile = true, isSymlink = false, openErr = null, fchmodMissing = false, closeErr = false } = {}) => {
    let fchmodCalled = null;
    return {
      getFchmodCalled: () => fchmodCalled,
      constants: { O_RDONLY: 0, O_NOFOLLOW: 1, O_NONBLOCK: 2 },
      openSync() {
        if (openErr) throw openErr;
        return 42;
      },
      fstatSync() {
        return {
          mode,
          isSymbolicLink: () => isSymlink,
          isFile: () => isFile,
        };
      },
      ...(fchmodMissing ? {} : { fchmodSync(_fd, m) { fchmodCalled = m; } }),
      closeSync() {
        if (closeErr) throw new Error('close boom');
      },
    };
  };

  assert.match(
    planAuthPermsFix({ path: mockAuthPath }, { platform: 'linux', fsOps: makeMockFs({ isSymlink: true }) }).error,
    /symlinked credential/
  );
  assert.match(
    planAuthPermsFix({ path: mockAuthPath }, { platform: 'linux', fsOps: makeMockFs({ isFile: false }) }).error,
    /non-regular/
  );
  assert.match(
    planAuthPermsFix({ path: mockAuthPath }, { platform: 'linux', fsOps: makeMockFs({ openErr: Object.assign(new Error('eloop'), { code: 'ELOOP' }) }) }).error,
    /ELOOP/
  );
  assert.match(
    planAuthPermsFix({ path: mockAuthPath }, { platform: 'linux', fsOps: makeMockFs({ openErr: new Error('enoent') }) }).error,
    /enoent/
  );

  const noopPlan = planAuthPermsFix({ path: mockAuthPath }, { platform: 'linux', fsOps: makeMockFs({ mode: 0o100600, closeErr: true }) });
  assert.equal(noopPlan.status, 'noop');

  const planned = planAuthPermsFix({ path: mockAuthPath }, { platform: 'linux', fsOps: makeMockFs({ mode: 0o100644 }) });
  assert.equal(planned.status, 'planned');
  assert.equal(planned.fromMode, '644');

  // applyAuthPermsFix branches
  assert.match(
    applyAuthPermsFix(planned, { platform: 'linux', fsOps: makeMockFs({ isSymlink: true }) }).error,
    /symlinked credential/
  );
  assert.match(
    applyAuthPermsFix(planned, { platform: 'linux', fsOps: makeMockFs({ isFile: false }) }).error,
    /non-regular/
  );
  assert.equal(
    applyAuthPermsFix(planned, { platform: 'linux', fsOps: makeMockFs({ mode: 0o100600 }) }).status,
    'noop'
  );
  assert.match(
    applyAuthPermsFix(planned, { platform: 'linux', fsOps: makeMockFs({ mode: 0o100644, fchmodMissing: true }) }).error,
    /fchmodSync unavailable/
  );
  assert.match(
    applyAuthPermsFix(planned, { platform: 'linux', fsOps: makeMockFs({ openErr: Object.assign(new Error('eloop'), { code: 'ELOOP' }) }) }).error,
    /ELOOP/
  );
  assert.match(
    applyAuthPermsFix(planned, { platform: 'linux', fsOps: makeMockFs({ openErr: new Error('eperm') }) }).error,
    /eperm/
  );

  const applyFs = makeMockFs({ mode: 0o100644, closeErr: true });
  const applied = applyAuthPermsFix(planned, { platform: 'linux', fsOps: applyFs });
  assert.equal(applied.ok, true);
  assert.equal(applied.status, 'applied');
  assert.equal(applyFs.getFchmodCalled(), 0o600);
});

// ── 3. src/doctor/fixers/npm-allow-scripts.js ───────────────────────────────

test('#1140 npm-allow-scripts: planNpmAllowScriptsFix and applyNpmAllowScriptsFix cover safety & execution branches', async (t) => {
  const dir = makeTempDir(t, 'hm-1140-npm-');
  const backupDir = path.join(dir, 'backups');
  const configDir = path.join(dir, 'cfg');
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  withEnvOverrides(t, { HM_BACKUP_DIR: backupDir, HM_CONFIG_DIR: configDir, HOME: dir, USERPROFILE: dir });

  const withheld = await planNpmAllowScriptsFix({ npmAllowScripts: { canAutoFix: false, withheldReason: 'Pinned range' } });
  assert.equal(withheld.status, 'skipped');
  assert.equal(withheld.reason, 'Pinned range');

  const missing = await planNpmAllowScriptsFix({ npmAllowScripts: { prefixDir: '', pkgName: '' } });
  assert.equal(missing.status, 'skipped');

  const unc = await planNpmAllowScriptsFix({ npmAllowScripts: { prefixDir: '\\\\server\\share\\npm', pkgName: 'esbuild' } });
  assert.equal(unc.status, 'failed');
  assert.match(unc.error, /remote\/UNC\/WSL/);

  const badSpec = await planNpmAllowScriptsFix({ npmAllowScripts: { prefixDir: dir, pkgName: 'bad;rm' } });
  assert.equal(badSpec.status, 'failed');
  assert.match(badSpec.error, /unsafe npm package spec/);

  const prefixDir = path.join(dir, 'prefix');
  fs.mkdirSync(path.join(prefixDir, 'node_modules', 'esbuild'), { recursive: true });
  const pkgJsonPath = path.join(prefixDir, 'package.json');
  fs.writeFileSync(
    pkgJsonPath,
    JSON.stringify({ name: 'test-prefix', dependencies: { esbuild: '0.25.0' }, allowScripts: {} }, null, 2)
  );
  fs.writeFileSync(
    path.join(prefixDir, 'package-lock.json'),
    JSON.stringify(
      {
        name: 'test-prefix',
        lockfileVersion: 3,
        packages: {
          '': { name: 'test-prefix' },
          'node_modules/esbuild': {
            version: '0.25.0',
            resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.25.0.tgz',
            hasInstallScript: true,
          },
        },
      },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(prefixDir, 'node_modules', 'esbuild', 'package.json'),
    JSON.stringify({ name: 'esbuild', version: '0.25.0' })
  );

  const planned = await planNpmAllowScriptsFix({
    npmAllowScripts: {
      prefixDir,
      pkgName: 'esbuild',
      installedVersion: '0.25.0',
      stalePins: ['esbuild@0.24.0'],
      scriptsSummary: 'postinstall',
    },
  });
  assert.equal(planned.status, 'planned');
  assert.ok(planned.previewLines.some((l) => l.includes('Stale:')));

  const makeMockSpawn = (handler) => (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    setImmediate(() => {
      const outcome = handler(cmd, args, opts);
      if (outcome.stdout) child.stdout.write(outcome.stdout);
      if (outcome.stderr) child.stderr.write(outcome.stderr);
      child.stdout.end();
      child.stderr.end();
      child.emit('close', outcome.code ?? 0, null);
    });
    return child;
  };

  // Simulate npm failure in applyNpmAllowScriptsFix
  const failApply = await applyNpmAllowScriptsFix(planned, {
    spawnFn: makeMockSpawn(() => ({ code: 1, stdout: '', stderr: 'npm approve failed' })),
  });
  assert.equal(failApply.ok, false);
  assert.equal(failApply.status, 'failed');

  // Simulate npm success for policy approval + rebuild
  const okApply = await applyNpmAllowScriptsFix(planned, {
    rebuild: true,
    spawnFn: makeMockSpawn((_cmd, args) => {
      if (Array.isArray(args) && args.includes('approve')) {
        const cur = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
        cur.allowScripts = { 'esbuild@0.25.0': true };
        fs.writeFileSync(pkgJsonPath, JSON.stringify(cur, null, 2));
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    }),
  });
  assert.equal(okApply.ok, true, okApply.error);
  assert.equal(okApply.status, 'applied');
  assert.match(okApply.message, /Approved install scripts and rebuilt/);
});

// ── 4. src/cli/backup-auto.js ───────────────────────────────────────────────

test('#1140 cli/backup-auto: eligibility, status rendering, lock retry, abort, and worker guard boundaries', async (t) => {
  const dir = makeTempDir(t, 'hm-1140-bauto-');
  const backupDir = path.join(dir, 'backups');
  const cacheDir = path.join(dir, 'cache');
  const configDir = path.join(dir, 'cfg');
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  withEnvOverrides(t, {
    HM_BACKUP_DIR: backupDir,
    HM_CACHE_DIR: cacheDir,
    HM_CONFIG_DIR: configDir,
    HM_NO_AUTO_BACKUP: undefined,
    CI: undefined,
  });

  // Eligibility checks
  assert.equal(isEligibleForCliAutoBackup({}, null, {}), false);
  assert.equal(isEligibleForCliAutoBackup({}, { willLaunchTui: true }, {}), false);
  assert.equal(isEligibleForCliAutoBackup({}, { isReadOnlyInvocation: true }, {}), false);
  assert.equal(isEligibleForCliAutoBackup({}, { resolvedCmdName: 'status' }, {}, { HM_NO_AUTO_BACKUP: '1' }), false);
  assert.equal(isEligibleForCliAutoBackup({}, { resolvedCmdName: 'status' }, {}, { CI: 'true' }), false);
  assert.equal(isEligibleForCliAutoBackup({ flags: new Set(['--ci']) }, { resolvedCmdName: 'status' }, {}, {}), false);
  assert.equal(CLI_AUTO_BACKUP_SKIP_COMMANDS.has('backup'), true);
  assert.equal(isEligibleForCliAutoBackup({}, { resolvedCmdName: 'backup' }, {}, {}), false);
  assert.equal(isEligibleForCliAutoBackup({ flags: new Set(['--usage']) }, { resolvedCmdName: 'sessions' }, {}, {}), false);
  assert.equal(isEligibleForCliAutoBackup({ flags: new Set(['--bug-report']) }, { resolvedCmdName: 'doctor' }, {}, {}), false);
  assert.equal(isEligibleForCliAutoBackup({ flags: new Set(['--json']) }, { resolvedCmdName: 'update' }, {}, {}), false);
  assert.equal(isEligibleForCliAutoBackup({ flags: new Set(['--json', '--apply']) }, { resolvedCmdName: 'update' }, {}, {}), true);
  assert.equal(isEligibleForCliAutoBackup({ flags: new Set() }, { resolvedCmdName: 'update' }, { autoBackupEnabled: false }, {}), false);
  assert.equal(isEligibleForCliAutoBackup({ flags: new Set() }, { resolvedCmdName: 'update' }, { autoBackupEnabled: true }, {}), true);

  // runBackupAutoCommand usage error & all status arms
  let usageCalled = false;
  let errorCalled = null;
  await runBackupAutoCommand(
    { flags: new Set(), positional: ['auto', 'extra'] },
    { failUsage: () => { usageCalled = true; }, reportError: () => {} }
  );
  assert.equal(usageCalled, true);

  await runBackupAutoCommand(
    { flags: new Set(), positional: ['auto'], runAutoBackupFn: async () => ({ status: 'error', error: 'boom' }) },
    { failUsage: () => {}, reportError: (_c, payload, code) => { errorCalled = { payload, code }; } }
  );
  assert.equal(errorCalled?.code, 1);

  const lockAttempts = [];
  const origLog = console.log;
  const origErr = console.error;
  const logged = [];
  const errs = [];
  console.log = (...a) => logged.push(a.join(' '));
  console.error = (...a) => errs.push(a.join(' '));
  try {
    await runBackupAutoCommand(
      {
        flags: new Set(['--force']),
        positional: ['auto'],
        lockRetryMax: 2,
        lockRetryMs: 5,
        runAutoBackupFn: async () => {
          lockAttempts.push(1);
          return lockAttempts.length === 1
            ? { status: 'locked' }
            : { status: 'created', snapshotId: 'snap-1140', newBlobCount: 2, warning: 'minor warning' };
        },
      },
      { failUsage: () => {}, reportError: () => {} }
    );
    assert.equal(lockAttempts.length, 2);
    assert.ok(errs.some((e) => e.includes('minor warning')));
    assert.ok(logged.some((l) => l.includes('snap-1140')));

    for (const status of ['unchanged', 'cooldown', 'disabled', 'locked', 'aborted', 'custom-state']) {
      await runBackupAutoCommand(
        { flags: new Set(), positional: ['auto'], runAutoBackupFn: async () => ({ status }) },
        { failUsage: () => {}, reportError: () => {} }
      );
    }

    await runBackupAutoCommand(
      { flags: new Set(['--json']), positional: ['auto'], runAutoBackupFn: async () => ({ status: 'unchanged' }) },
      { failUsage: () => {}, reportError: () => {} }
    );
    assert.ok(logged.some((l) => l.includes('"schemaVersion"')));
  } finally {
    console.log = origLog;
    console.error = origErr;
  }

  // maybeRunCliAutoBackup: remote UNC skipped, cooldown, timeout -> detached handoff, timeout without detached -> aborted
  const ctx = { flags: new Set() };
  const startup = { resolvedCmdName: 'update' };
  const uncSkip = await maybeRunCliAutoBackup(ctx, startup, { autoBackupEnabled: true }, { backupDir: '\\\\server\\share\\backups', env: {} });
  assert.equal(uncSkip.status, 'skipped');

  // Create real auto-state.json in cooldown & expired states to exercise checkAutoBackupDueAsync
  const storeDir = backupDir;
  fs.writeFileSync(path.join(storeDir, 'auto-state.json'), 'not-json');
  const corruptDue = await maybeRunCliAutoBackup(
    ctx,
    startup,
    { autoBackupEnabled: true, autoBackupIntervalHours: 24 },
    { backupDir: storeDir, configDir, homeDir: dir, env: {}, runAutoBackupFn: async () => ({ status: 'unchanged' }) }
  );
  assert.equal(corruptDue.status, 'unchanged');

  let spawnWorkerCalled = 0;
  const timedOut = await maybeRunCliAutoBackup(
    ctx,
    startup,
    { autoBackupEnabled: true },
    {
      budgetMs: 15,
      allowDetached: true,
      checkDueAsync: async () => new Promise(() => {}),
      spawnWorker: () => {
        spawnWorkerCalled++;
        return true;
      },
      env: {},
    }
  );
  assert.equal(timedOut.status, 'scheduled');
  assert.equal(spawnWorkerCalled, 1);

  const timedOutNoDetach = await maybeRunCliAutoBackup(
    ctx,
    startup,
    { autoBackupEnabled: true },
    {
      budgetMs: 15,
      allowDetached: false,
      checkDueAsync: async () => ({ due: true, reason: 'due' }),
      runAutoBackupFn: async () => new Promise(() => {}),
      env: {},
    }
  );
  assert.equal(timedOutNoDetach.status, 'aborted');

  // Guard boundary: non-directory guardDir fails cleanly without spawning; live PID guard short-circuits cleanly
  const blockingFile = path.join(dir, 'not-a-dir');
  fs.writeFileSync(blockingFile, 'x');
  assert.equal(spawnDetachedAutoBackup({ cacheDir: blockingFile }, {}), false);

  const locksDir = path.join(cacheDir, 'locks');
  fs.mkdirSync(locksDir, { recursive: true });
  const digest = crypto.createHash('sha256').update([backupDir, configDir, dir, '', '', '', '', '', ''].join('\0')).digest('hex').slice(0, 16);
  const guardFile = path.join(locksDir, `hm-auto-worker-${digest}.lock`);
  fs.writeFileSync(guardFile, JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + '\n');
  assert.equal(
    spawnDetachedAutoBackup({ cacheDir, backupDir, configDir, homeDir: dir }, {}),
    true
  );
});

// ── 5. src/remote/compare-wsl.js & src/remote/data-rpc.js ───────────────────

test('#1140 remote/compare-wsl & data-rpc: probe parser, auth filtering, logical paths, and RPC dispatch', async (t) => {
  const dir = makeTempDir(t, 'hm-1140-remote-');
  const script = buildWslCompareProbeScript();
  assert.match(script, /===HM_WSL_COMPARE_SECTION===/);

  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
  const claudeSettings = JSON.stringify({
    statusLine: { command: 'hm statusline render --segments=model,cost', enabled: true },
    apiKey: FAKE_TOKEN,
  });
  const rawProbe = [
    '===HM_WSL_COMPARE_SECTION===\tUNAME',
    'aarch64',
    '===HM_WSL_COMPARE_SECTION===\tUTILS',
    'rg\tripgrep 14.1.0',
    'customtool\tnoversion',
    '===HM_WSL_COMPARE_SECTION===\tSKILLS',
    'demo-skill\t.claude/skills\t"1.0.0"',
    'demo-skill\t.codex/skills\t',
    '===HM_WSL_COMPARE_SECTION===\tFILES',
    '===HM_WSL_COMPARE_FILE===',
    'configs\tclaude:~/.claude/settings.json\tclaude\t~/.claude/settings.json',
    b64(claudeSettings),
    '===HM_WSL_COMPARE_FILE===',
    'configs\tsecret:~/.claude/.credentials.json\tclaude\t~/.claude/.credentials.json',
    b64(JSON.stringify({ token: FAKE_TOKEN })),
    '===HM_WSL_COMPARE_FILE===',
    'rules\t~/.codex/agents.md\tcodex\t~/.codex/AGENTS.md',
    b64('# Rules\nUse tests.\n'),
    '===HM_WSL_COMPARE_FILE===',
    'shellProfiles\tzshrc\tzsh\t~/.zshrc',
    b64(`export OPENAI_API_KEY=${FAKE_TOKEN}\nexport EDITOR=vim\n`),
    '===HM_WSL_COMPARE_END===',
  ].join('\n');

  const parsed = parseWslCompareProbeOutput(rawProbe, {
    distro: 'Ubuntu',
    harnesses: [{ id: 'claude', name: 'Claude', installed: true, installedVersion: '2.0.0' }],
    lsps: [{ id: 'ts', name: 'TypeScript', installed: true, onPath: true }],
    includeContent: true,
  });
  assert.equal(parsed.host.arch, 'aarch64');
  assert.equal(parsed.utilities.length, 2);
  assert.equal(parsed.utilities[1].version, null);
  assert.deepEqual(parsed.skills[0].scopes, ['claude', 'codex']);
  assert.equal(parsed.configs.length, 1);
  assert.equal(parsed.statuslines.length, 1);
  assert.deepEqual(parsed.statuslines[0].segments, ['model', 'cost']);
  assert.equal(parsed.rules.length, 1);
  assert.equal(parsed.shellProfiles.length, 1);
  assert.equal(JSON.stringify(parsed).includes(FAKE_TOKEN), false);

  await assert.rejects(
    () => collectWslInventorySnapshot('Ubuntu', { isWin: false }),
    (err) => err.code === 'WSL_UNAVAILABLE'
  );
  await assert.rejects(
    () =>
      collectWslInventorySnapshot('../bad', {
        isWin: true,
        listWslDistrosFn: async () => ({ available: true, distros: [{ name: 'Ubuntu', state: 'Running', isDefault: true }] }),
      }),
    (err) => err.code === 'INVALID_ARG'
  );
  await assert.rejects(
    () =>
      collectWslInventorySnapshot('Ubuntu', {
        isWin: true,
        listWslDistrosFn: async () => ({ available: true, distros: [{ name: 'Ubuntu', state: 'Stopped', isDefault: true }] }),
      }),
    (err) => err.code === 'WSL_DISTRO_STOPPED'
  );
  await assert.rejects(
    () =>
      collectWslInventorySnapshot('Ubuntu', {
        isWin: true,
        listWslDistrosFn: async () => ({ available: true, distros: [{ name: 'Ubuntu', state: 'Running', isDefault: true }] }),
        scanWslDistroFn: async () => ({ harnesses: [], lsps: [] }),
        execCaptureFn: async () => ({ code: 0, stdout: 'partial without sentinel' }),
      }),
    (err) => err.code === 'WSL_PROBE_INCOMPLETE'
  );

  // data-rpc helpers and RPC dispatch
  assert.equal(isAuthOrSecretPath(''), true);
  assert.equal(isAuthOrSecretPath(path.join(dir, '.credentials.json')), true);
  assert.equal(toLogicalPath(path.join(dir, 'sub', 'a.json'), { homeDir: dir }), '~/sub/a.json');
  assert.equal(toLogicalPath(path.join(dir, 'cfg', 'config.json'), { homeDir: '/elsewhere', configDir: path.join(dir, 'cfg') }), '$HM_CONFIG_DIR/config.json');

  const safeFile = path.join(dir, 'settings.json');
  fs.writeFileSync(safeFile, JSON.stringify({ apiKey: FAKE_TOKEN, theme: 'dark' }));
  const readSafe = readRedactedTextFile(safeFile, { homeDir: dir });
  assert.equal(readSafe.ok, true);
  assert.equal(readSafe.redacted, true);
  assert.equal(readSafe.text.includes(FAKE_TOKEN), false);

  const tooBig = readRedactedTextFile(safeFile, { homeDir: dir, maxBytes: 4 });
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.truncated, true);

  const wireText = redactFileTextForWire(`export TOKEN=${FAKE_TOKEN}\n`, { isShell: true, homeDir: dir });
  assert.equal(wireText.redacted, true);
  assert.equal(wireText.text.includes(FAKE_TOKEN), false);

  const inv = await collectLocalInventorySnapshot({
    homeDir: dir,
    configDir: dir,
    includeDesktop: false,
    scanHarnesses: async () => ({ harnesses: [{ id: 'claude', name: 'Claude', installed: true }] }),
    scanUtilities: async () => [{ id: 'rg', name: 'ripgrep', installed: true }],
    scanEcosystem: async () => ({
      lsps: [],
      mcpServers: [{ name: 'demo', command: '/usr/bin/npx', harnessId: 'claude', url: 'https://user:pass@example.com/mcp?token=1' }],
      skills: [{ id: 'sk1', name: 'Skill 1', scopes: ['claude'] }],
      statuslines: [{ configured: true, harness: 'claude', key: 'statusLine', command: 'echo ok', configPath: safeFile }],
      rules: [{ path: safeFile, scope: 'global', harness: 'claude' }],
      configs: [{ id: 'claude', name: 'Claude', configPath: safeFile }],
    }),
    scanShellProfilesFn: () => [],
    loadConfigFn: () => ({}),
    registry: {},
  });
  assert.equal(inv.harnesses.length, 1);
  assert.equal(inv.mcps.length, 1);
  assert.equal(inv.configs.length, 1);

  await assert.rejects(
    () => handleRemoteDataRpc('unknown.method', {}, {}),
    (err) => err.code === 'UNKNOWN_METHOD'
  );
  const psRes = await handleRemoteDataRpc('ps', {}, {
    bridge: { state: { processInfo: { available: true, totalAiRamBytes: 1234, activeProcesses: [] } } },
  });
  assert.equal(psRes.totalAiRamBytes, 1234);

  const usageRes = await handleRemoteDataRpc('usage.summary', { days: 7 }, {
    deps: {
      homeDir: dir,
      collectSessionUsage: async () => ({
        totals: { tokens: { input: 10, output: 20, total: 30 } },
        daily: [{ date: '2026-12-01', tokens: { total: 30 } }],
      }),
    },
  });
  assert.equal(usageRes.totals.tokenCounts.total, 30);

  const docRes = await handleRemoteDataRpc('doctor.report', {}, {
    bridge: { state: { doctorDiagnostics: { ok: true, items: [], summary: {} } } },
  });
  assert.equal(typeof docRes, 'object');

  let capturedLimit = null;
  await handleRemoteDataRpc('backups.status', { limit: '25' }, {
    deps: {
      homeDir: dir,
      mcpHandlers: {
        hm_backups_list: async (p) => {
          capturedLimit = p.limit;
          return { ok: true, snapshots: [] };
        },
      },
    },
  });
  assert.equal(capturedLimit, 25);
});

// ── 6. src/repro/inspect.js ─────────────────────────────────────────────────

test('#1140 repro/inspect: path safety, allowlist policy, single-file & directory integrity checks', (t) => {
  const dir = makeTempDir(t, 'hm-1140-repro-');

  // isSafeBundleRelPath edge cases
  assert.equal(isSafeBundleRelPath(''), false);
  assert.equal(isSafeBundleRelPath(/** @type {any} */ (123)), false);
  assert.equal(isSafeBundleRelPath('a'.repeat(2050)), false);
  assert.equal(isSafeBundleRelPath('a\0b'), false);
  assert.equal(isSafeBundleRelPath('/etc/passwd'), false);
  assert.equal(isSafeBundleRelPath('\\\\server\\share\\x'), false);
  assert.equal(isSafeBundleRelPath('C:\\Users\\x'), false);
  assert.equal(isSafeBundleRelPath('configs/../env.json'), false);
  assert.equal(isSafeBundleRelPath('configs/home/.claude/settings.json'), true);

  // classifyReproConfigRelPath
  assert.equal(classifyReproConfigRelPath('not-configs/a').ok, false);
  assert.equal(classifyReproConfigRelPath('configs/home').ok, false);
  assert.equal(classifyReproConfigRelPath('configs/home/.bashrc').reason, 'blocked-shell-startup-file');
  assert.equal(classifyReproConfigRelPath('configs/home/run.ps1').reason, 'blocked-executable-file');
  assert.equal(classifyReproConfigRelPath('configs/home/.claude/memory.md').reason, 'blocked-personal-memory');
  assert.equal(classifyReproConfigRelPath('configs/home/.claude/memory/note.txt').reason, 'blocked-personal-memory');
  assert.equal(classifyReproConfigRelPath('configs/home/.ssh/id_rsa').reason, 'disallowed-config-root');
  assert.equal(classifyReproConfigRelPath('configs/config/config.json').bucket, 'config');
  assert.equal(classifyReproConfigRelPath('configs/home/.claude.json').bucket, 'home');
  assert.equal(classifyReproConfigRelPath('configs/home/.config/opencode/opencode.json').bucket, 'home');
  assert.equal(classifyReproConfigRelPath('configs/home/Library/Application Support/Claude/config.json').bucket, 'home');
  assert.equal(classifyReproConfigRelPath('configs/home/.claude/settings.json').bucket, 'home');

  // inspectReproBundle top-level rejections
  assert.equal(inspectReproBundle('').ok, false);
  assert.equal(inspectReproBundle('\\\\server\\share\\bundle').ok, false);
  assert.equal(inspectReproBundle(path.join(dir, 'missing')).ok, false);

  // Valid and tampered single-file bundle
  const bom = { bomFormat: 'CycloneDX', specVersion: '1.6', components: [] };
  const env = {
    schemaVersion: REPRO_ENV_SCHEMA_VERSION,
    hmVersion: '2.15.0',
    host: { platform: 'plan9', arch: 'x64' },
    configs: { files: [{ relPath: 'configs/home/.claude/settings.json' }] },
  };
  const cfgRel = 'configs/home/.claude/settings.json';
  const cfgText = '{"theme":"dark"}\n';
  const sfPath = path.join(dir, 'good.hm-repro.json');
  const bomText = JSON.stringify(bom, null, 2) + '\n';
  const envText = JSON.stringify(env, null, 2) + '\n';
  fs.writeFileSync(
    sfPath,
    JSON.stringify({
      format: REPRO_BUNDLE_FORMAT,
      schemaVersion: REPRO_INTEGRITY_SCHEMA_VERSION,
      bom,
      env,
      configs: { [cfgRel]: cfgText },
      integrity: {
        schemaVersion: REPRO_INTEGRITY_SCHEMA_VERSION,
        algorithm: 'sha256',
        files: {
          'bom.cdx.json': sha256(bomText),
          'env.json': sha256(envText),
          [cfgRel]: sha256(cfgText),
        },
      },
    })
  );
  const goodSf = inspectReproBundle(sfPath);
  assert.equal(goodSf.ok, true);
  assert.equal(goodSf.integrityOk, true);
  assert.ok(goodSf.warnings.some((w) => w.includes('--simulate-host')));

  // Deeply nested JSON (>32) rejection
  let deep = {};
  let cursor = deep;
  for (let i = 0; i < 36; i++) {
    cursor.next = {};
    cursor = cursor.next;
  }
  const deepPath = path.join(dir, 'deep.hm-repro.json');
  fs.writeFileSync(
    deepPath,
    JSON.stringify({
      format: REPRO_BUNDLE_FORMAT,
      schemaVersion: REPRO_INTEGRITY_SCHEMA_VERSION,
      bom,
      env: { ...env, deep },
      configs: {},
      integrity: { schemaVersion: 1, algorithm: 'sha256', files: {} },
    })
  );
  const deepRes = inspectReproBundle(deepPath);
  assert.equal(deepRes.ok, false);
  assert.ok(deepRes.errors.some((e) => e.includes('nesting depth')));

  // Directory bundle with tampering, extra unindexed file, and secret warning
  const bDir = path.join(dir, 'dir-bundle');
  fs.mkdirSync(path.join(bDir, 'configs', 'home', '.claude'), { recursive: true });
  fs.writeFileSync(path.join(bDir, 'bom.cdx.json'), bomText);
  fs.writeFileSync(path.join(bDir, 'env.json'), envText);
  fs.writeFileSync(path.join(bDir, 'configs', 'home', '.claude', 'settings.json'), `{"key":"${FAKE_TOKEN_2}"}\n`);
  fs.writeFileSync(path.join(bDir, 'extra.txt'), 'unindexed');
  fs.writeFileSync(
    path.join(bDir, 'integrity.json'),
    JSON.stringify({
      schemaVersion: 1,
      algorithm: 'sha256',
      files: {
        'bom.cdx.json': sha256(bomText),
        'env.json': sha256(envText),
        [cfgRel]: '0'.repeat(64),
      },
    })
  );
  const dirRes = inspectReproBundle(bDir);
  assert.equal(dirRes.ok, false);
  assert.equal(dirRes.integrityOk, false);
  assert.equal(dirRes.secretScanClean, false);
  assert.ok(dirRes.errors.some((e) => e.includes('SHA-256 mismatch')));
  assert.ok(dirRes.errors.some((e) => e.includes('Unindexed file')));
  assert.ok(MAX_BUNDLE_FILES === 500);
});

// ── 7. src/shell-profiles/preview.js & drift.js (cross-platform!) ───────────

test('#1140 shell-profiles/preview & drift: cross-platform preview, drift labels, missing & masked-diff branches', (t) => {
  const dir = makeTempDir(t, 'hm-1140-shell-');
  const home = path.join(dir, 'home');
  const configDir = path.join(dir, 'cfg');
  const backupDir = path.join(dir, 'backups');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });

  // Create the profile path scanned on the current host OS so previewShellProfile works on Windows, macOS, and Linux!
  const relProfile =
    process.platform === 'win32'
      ? path.join('Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1')
      : '.zshrc';
  const profilePath = path.join(home, relProfile);
  fs.mkdirSync(path.dirname(profilePath), { recursive: true });
  const initialText =
    process.platform === 'win32'
      ? `$env:OPENAI_API_KEY = "${FAKE_TOKEN}"\nSet-Alias ll Get-ChildItem\n`
      : `export OPENAI_API_KEY="${FAKE_TOKEN}"\nexport EDITOR=vim\n`;
  fs.writeFileSync(profilePath, initialText, 'utf8');

  withEnvOverrides(t, { HOME: home, USERPROFILE: home, HM_CONFIG_DIR: configDir, HM_BACKUP_DIR: backupDir });

  // Preview valid discovered profile
  const okPreview = previewShellProfile({ shell: { path: profilePath } });
  assert.equal(okPreview.ok, true);
  assert.equal(okPreview.lines.join('\n').includes(FAKE_TOKEN), false);
  assert.match(okPreview.lines.join('\n'), /\[REDACTED\]/);

  // Preview invalid/unselected/outside
  assert.equal(previewShellProfile({}).ok, false);
  assert.equal(previewShellProfile({ path: path.join(dir, 'outside.rc') }).ok, false);

  // All driftLabel values
  assert.equal(driftLabel('in-sync'), 'in sync');
  assert.equal(driftLabel('changed'), 'changed');
  assert.equal(driftLabel('missing'), 'deleted');
  assert.equal(driftLabel('not-backed-up'), 'not backed up');
  assert.equal(driftLabel('none'), '—');
  assert.equal(driftLabel('other'), 'unknown');

  const backupOpts = { homeDir: home, configDir, backupDir };
  const profileObj = { path: profilePath, name: relProfile, exists: true, readable: true };

  // Without any snapshots yet
  const noSnapDrift = attachShellProfileDrift([profileObj, { path: path.join(home, '.missing'), name: '.missing', exists: false, readable: false }], backupOpts);
  assert.equal(noSnapDrift[0].drift.status, 'not-backed-up');
  assert.equal(noSnapDrift[1].drift.status, 'none');
  assert.equal(diffShellProfile(profileObj, backupOpts).code, 'ENOBACKUP');

  // Create backup snapshot containing the profile, then change ONLY the masked secret on disk
  const snap = createBackupSnapshot({ ...backupOpts, reason: 'shell-test', targets: [profilePath] });
  assert.equal(snap.ok, true, snap.error);

  const changedSecretText =
    process.platform === 'win32'
      ? `$env:OPENAI_API_KEY = "${FAKE_TOKEN_2}"\nSet-Alias ll Get-ChildItem\n`
      : `export OPENAI_API_KEY="${FAKE_TOKEN_2}"\nexport EDITOR=vim\n`;
  fs.writeFileSync(profilePath, changedSecretText, 'utf8');

  const secretOnlyDiff = diffShellProfile(profileObj, backupOpts);
  assert.equal(secretOnlyDiff.ok, true, secretOnlyDiff.error);
  assert.equal(secretOnlyDiff.status, 'changed');
  assert.ok(secretOnlyDiff.lines.some((l) => l.includes('differences exist only in masked secret values')));

  const unreadableDrift = attachShellProfileDrift([{ ...profileObj, readable: false }], backupOpts);
  assert.equal(unreadableDrift[0].drift.status, 'unknown');

  fs.unlinkSync(profilePath);
  const deletedDrift = attachShellProfileDrift([{ ...profileObj, exists: false }], backupOpts);
  assert.equal(deletedDrift[0].drift.status, 'missing');
  assert.equal(previewShellProfile({ shell: { path: profilePath } }).ok, false);
});

// ── 8. src/ecosystem/lazy-load-toggles.js & src/doctor/fixers/lsp.js ────────

test('#1140 ecosystem/lazy-load-toggles: glob hints, BOM/CRLF preservation, malformed frontmatter, and TOCTOU guard', async (t) => {
  const dir = makeTempDir(t, 'hm-1140-lazy-');
  assert.throws(() => parseGlobListInput(['bad\nline']), /newlines/);
  assert.deepEqual(parseGlobListInput(' *.ts , *.tsx, *.ts '), ['*.ts', '*.tsx']);

  assert.deepEqual(suggestCursorGlobs({ filePath: 'python-style.mdc' }), ['**/*.py']);
  assert.deepEqual(suggestCursorGlobs({ description: 'Database sql migrations' }), ['**/*.sql']);
  assert.deepEqual(suggestCursorGlobs({ body: 'Edit main.rs and Cargo.toml files' }), ['**/*.rs', '**/*.toml']);
  fs.mkdirSync(path.join(dir, 'src'));
  assert.deepEqual(suggestCursorGlobs({ cwd: dir }), ['src/**']);
  assert.deepEqual(suggestClaudeSkillPaths({ skillName: 'docker-deploy' }), ['Dockerfile*', '**/docker-compose*.yml']);

  // Invalid / unclosed frontmatter
  assert.equal(transformCursorMdcLazyLoad('# no frontmatter').ok, false);
  assert.equal(transformClaudeSkillLazyLoad('---\nname: x\n').ok, false);

  // BOM + CRLF preservation + existing always_apply
  const crlfRule = '\uFEFF---\r\ndescription: "TypeScript rules"\r\nalways_apply: true # keep comment\r\n---\r\nBody\r\n';
  const plannedRule = transformCursorMdcLazyLoad(crlfRule, { filePath: 'rule.mdc' });
  assert.equal(plannedRule.ok, true);
  assert.equal(plannedRule.status, 'planned');
  assert.ok(plannedRule.afterText.startsWith('\uFEFF'));
  assert.ok(plannedRule.afterText.includes('always_apply: false # keep comment\r\n'));

  // File-level plan + TOCTOU abort + backup failure + dryRun + real apply
  const ruleFile = path.join(dir, 'ts-rule.mdc');
  fs.writeFileSync(ruleFile, crlfRule, 'utf8');
  assert.equal(planCursorRuleLazyLoad('\\\\server\\share\\ts-rule.mdc').status, 'failed');

  const plan = planCursorRuleLazyLoad(ruleFile);
  assert.equal(plan.status, 'planned');
  const dry = await applyFrontmatterToggle(plan, { dryRun: true });
  assert.equal(dry.dryRun, true);

  const backupFail = await applyFrontmatterToggle(plan, {
    invokeBackup: async () => ({ ok: false, error: 'denied' }),
  });
  assert.equal(backupFail.status, 'failed');

  const mismatchSnap = await applyFrontmatterToggle(plan, {
    invokeBackup: async () => ({ ok: true, backupId: 'b1', snapshot: { entries: [] } }),
  });
  assert.equal(mismatchSnap.status, 'failed');
  assert.match(mismatchSnap.error, /differs from previewed file/);

  const applied = await applyFrontmatterToggle(plan, {
    invokeBackup: async () => ({ ok: true, backupId: 'b2' }),
  });
  assert.equal(applied.status, 'applied');

  // Claude skill without frontmatter gets synthesized frontmatter
  const skillFile = path.join(dir, 'SKILL.md');
  fs.writeFileSync(skillFile, '# My Skill\nDetails\n', 'utf8');
  const skillPlan = planClaudeSkillLazyLoad(skillFile, { mode: 'paths', paths: 'src/**' });
  assert.equal(skillPlan.status, 'planned');
  assert.match(skillPlan.afterText, /paths:\n {2}- "src\/\*\*"/);
});

test('#1140 doctor/fixers/lsp: planLspBrokenFix & applyLspUnwiredFix cover project refusal, custom server, and abort paths', async (t) => {
  const dir = makeTempDir(t, 'hm-1140-lsp-');
  const home = path.join(dir, 'home');
  const projDir = path.join(dir, 'proj');
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const localBinDir = path.join(home, '.local', 'bin');
  fs.mkdirSync(localBinDir, { recursive: true });

  const fakeBinName = process.platform === 'win32' ? 'custom-lsp.exe' : 'custom-lsp';
  const fakeBinPath = path.join(localBinDir, fakeBinName);
  fs.writeFileSync(fakeBinPath, process.platform === 'win32' ? 'MZ' : '#!/bin/sh\necho ok\n', 'utf8');
  if (process.platform !== 'win32') fs.chmodSync(fakeBinPath, 0o755);

  const projConfig = path.join(projDir, 'opencode.json');
  fs.writeFileSync(projConfig, JSON.stringify({ lsp: { custom: { command: [path.join(dir, 'missing', fakeBinName)] } } }));

  // Keep localBinDir off PATH so resolveLspBinary returns its absolute path (project config must refuse machine-specific paths)
  const projSkip = await planLspBrokenFix(
    {
      key: 'lsp-broken:custom',
      kind: 'lsp-broken',
      title: 'Fix custom LSP',
      lsp: {
        id: 'custom',
        name: 'Custom',
        command: path.join(dir, 'missing', fakeBinName),
        configFormat: 'opencode',
        configPath: projConfig,
        configKey: 'custom',
      },
    },
    { homeDir: home, env: { PATH: binDir } }
  );
  assert.equal(projSkip.status, 'skipped');
  assert.match(projSkip.reason, /project file that may be committed/);

  const unparsed = await planLspBrokenFix(
    {
      key: 'lsp-broken:unparsed',
      kind: 'lsp-broken',
      lsp: {
        id: 'unparsed',
        name: 'Unparsed',
        unparsedCommand: true,
        configPath: projConfig,
        configKey: 'unparsed',
      },
    },
    { homeDir: home, env: {} }
  );
  assert.match(unparsed.reason, /could not be parsed/);

  const customGuidance = await planLspBrokenFix(
    {
      key: 'lsp-broken:missing-custom',
      kind: 'lsp-broken',
      lsp: {
        id: 'not-in-catalog-xyz',
        name: 'CustomXyz',
        command: 'not-in-catalog-xyz',
        configFormat: 'opencode',
        configPath: projConfig,
        configKey: 'xyz',
      },
    },
    { homeDir: home, env: {} }
  );
  assert.match(customGuidance.reason, /not in the hm catalog/);

  // applyLspUnwiredFix cleanly reports fresh-plan failure when no harnesses match
  const unwiredFail = await applyLspUnwiredFix(
    {
      kind: 'lsp-unwired',
      key: 'lsp-unwired:unknown',
      item: { lsp: { id: 'not-a-catalog-lsp', name: 'Unknown' }, missingHarnesses: ['opencode'] },
    },
    { homeDir: home, env: {} }
  );
  assert.equal(unwiredFail.ok, false);
  assert.equal(unwiredFail.status, 'failed');

  // applyLspBrokenFix prereq failure propagation
  const prereqFail = await applyLspBrokenFix(
    {
      kind: 'lsp-broken',
      key: 'lsp-broken:ts',
      item: { lsp: { id: 'lsp-typescript', name: 'TypeScript' } },
      prereqAction: { cmd: 'missing-tool-bin', args: ['--version'], label: 'missing-tool-bin' },
      installAction: { cmd: 'npm', args: ['i', '-g', 'typescript-language-server'], label: 'npm install' },
    },
    {
      homeDir: home,
      env: {},
      runCommand: async () => ({ code: 1, stderr: 'prereq fail' }),
    }
  );
  assert.equal(prereqFail.ok, false);
  assert.equal(prereqFail.status, 'failed');
  assert.match(prereqFail.error, /Prerequisite install failed/);
});

// ── 9. src/remote/compare-wsl.js extra error & statusLine/format branches ───

test('#1140 remote/compare-wsl: string/disabled statusLine, toml/yaml configs, includeContent=false, and distro errors', async () => {
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
  const rawProbe = [
    '===HM_WSL_COMPARE_SECTION===\tUNKNOWN_SECTION',
    'ignored',
    '===HM_WSL_COMPARE_SECTION===\tUNAME',
    '',
    '===HM_WSL_COMPARE_SECTION===\tFILES',
    '===HM_WSL_COMPARE_FILE===',
    'configs\tclaude:~/.claude/settings.json\tclaude\t~/.claude/settings.json',
    b64(JSON.stringify({ statusLine: 'echo hi', disableAllHooks: true })),
    '===HM_WSL_COMPARE_FILE===',
    'configs\tcodex:~/.codex/config.toml\tcodex\t~/.codex/config.toml',
    b64('model = "gpt-5"\n'),
    '===HM_WSL_COMPARE_FILE===',
    'configs\thms:~/.hermes/config.yaml\thermes\t~/.hermes/config.yaml',
    b64('theme: dark\n'),
    '===HM_WSL_COMPARE_FILE===',
    'configs\tbad\tclaude\t',
    b64('ignored'),
    '===HM_WSL_COMPARE_END===',
  ].join('\n');

  const parsed = parseWslCompareProbeOutput(rawProbe, { distro: 'Debian', includeContent: false });
  assert.equal(parsed.host.arch, 'x64');
  assert.equal(parsed.configs.length, 3);
  assert.equal(parsed.configs[0].content, undefined);
  assert.equal(parsed.configs[1].format, 'toml');
  assert.equal(parsed.configs[2].format, 'yaml');
  assert.equal(parsed.statuslines[0].enabled, false);

  await assert.rejects(
    () => collectWslInventorySnapshot(null, { isWin: true, listWslDistrosFn: async () => ({ available: false, distros: [] }) }),
    (err) => err.code === 'WSL_UNAVAILABLE'
  );
  await assert.rejects(
    () =>
      collectWslInventorySnapshot('Missing', {
        isWin: true,
        listWslDistrosFn: async () => ({ available: true, distros: [{ name: 'Ubuntu', state: 'Running', isDefault: true }] }),
      }),
    (err) => err.code === 'WSL_DISTRO_NOT_FOUND'
  );
  await assert.rejects(
    () =>
      collectWslInventorySnapshot(null, {
        isWin: true,
        allowStart: true,
        listWslDistrosFn: async () => ({ available: true, distros: [{ name: 'Ubuntu', state: 'Stopped', isDefault: true }] }),
        scanWslDistroFn: async () => ({ harnesses: [], lsps: [] }),
        execCaptureFn: async () => ({ aborted: true }),
      }),
    (err) => err.code === 'ABORT_ERR'
  );
  await assert.rejects(
    () =>
      collectWslInventorySnapshot(null, {
        isWin: true,
        listWslDistrosFn: async () => ({ available: true, distros: [{ name: 'Ubuntu', state: 'Running', isDefault: true }] }),
        scanWslDistroFn: async () => ({ harnesses: [], lsps: [] }),
        execCaptureFn: async () => ({ timedOut: true, code: 1 }),
      }),
    (err) => err.code === 'WSL_PROBE_FAILED'
  );
});

// ── 10. src/doctor/fixers/cleanup.js ────────────────────────────────────────

test('#1140 doctor/fixers/cleanup: stale locks, artifacts, and repair fixers cover safety & error branches', async (t) => {
  const dir = makeTempDir(t, 'hm-1140-clean-');
  const home = path.join(dir, 'home');
  const cfgDir = path.join(home, '.claude');
  fs.mkdirSync(cfgDir, { recursive: true });

  // planStaleLockFix: missing, untrusted, missing file, pidless, active pid, dead pid
  assert.equal(planStaleLockFix({}).status, 'failed');
  assert.match(planStaleLockFix({ path: path.join(dir, 'outside.lock'), harness: { id: 'claude' } }, { homeDir: home }).error, /untrusted/);

  const lockFile = path.join(cfgDir, 'session.lock');
  fs.writeFileSync(lockFile, 'not-a-pid', 'utf8');
  assert.equal(planStaleLockFix({ path: lockFile, harness: { id: 'claude' } }, { homeDir: home }).status, 'skipped');

  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid }), 'utf8');
  assert.equal(planStaleLockFix({ path: lockFile, harness: { id: 'claude' } }, { homeDir: home }).status, 'skipped');

  fs.writeFileSync(lockFile, '9999999', 'utf8');
  const lockPlan = planStaleLockFix({ path: lockFile, harness: { id: 'claude' } }, { homeDir: home, isPidAlive: () => false });
  assert.equal(lockPlan.status, 'planned');

  // applyStaleLockFix: modified on disk before apply vs clean apply
  const modRes = await applyStaleLockFix(
    { ...lockPlan, lockIdentity: { ...lockPlan.lockIdentity, sha256: 'deadbeef' } },
    { homeDir: home, isPidAlive: () => false }
  );
  assert.equal(modRes.status, 'failed');
  assert.match(modRes.error, /changed on disk/);

  const backupBlocker = path.join(dir, 'backup-blocker');
  fs.writeFileSync(backupBlocker, 'not-a-dir');
  const backupDir = path.join(dir, 'backups');
  const cfgBackupDir = path.join(dir, 'cfg');
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(cfgBackupDir, { recursive: true });

  const backupFailRes = await applyStaleLockFix(lockPlan, {
    homeDir: home,
    backupDir: backupBlocker,
    configDir: cfgBackupDir,
    isPidAlive: () => false,
  });
  assert.equal(backupFailRes.status, 'failed');

  const appliedLock = await applyStaleLockFix(lockPlan, {
    homeDir: home,
    backupDir,
    configDir: cfgBackupDir,
    isPidAlive: () => false,
  });
  assert.equal(appliedLock.status, 'applied', appliedLock.error);
  assert.equal(fs.existsSync(lockFile), false);

  // planArtifactFix & applyArtifactFix
  assert.equal((await planArtifactFix({})).status, 'failed');
  const brokenDir = path.join(dir, 'pkg.broken-1');
  fs.mkdirSync(brokenDir);
  const brokenSkip = await planArtifactFix({ artifact: { path: brokenDir, type: 'broken-dir', isDirectory: true } });
  assert.equal(brokenSkip.status, 'skipped');

  const oldBin = path.join(dir, 'hm.old');
  fs.writeFileSync(oldBin, 'old');
  const oldPurge = await planArtifactFix({ artifact: { path: oldBin, type: 'old-binary', sizeBytes: 3, mtimeMs: Date.now() } });
  assert.equal(oldPurge.status, 'planned');
  assert.equal(oldPurge.fixTier, 'confirm-with-diff');

  const artPlan = { kind: 'artifact', key: 'art:1', title: 'Clean', artifacts: [{ path: oldBin, type: 'old-binary' }] };
  assert.match((await applyArtifactFix(artPlan, { cleanLeftoverArtifacts: async () => ({ backupBlocked: true, backupWarning: 'no backup' }) })).error, /--force/);
  assert.equal((await applyArtifactFix(artPlan, { cleanLeftoverArtifacts: async () => ({ cancelled: true, removedCount: 0, freedBytes: 0, errors: [] }) })).status, 'cancelled');
  assert.match(
    (await applyArtifactFix(artPlan, {
      platform: 'win32',
      cleanLeftoverArtifacts: async () => ({ removedCount: 0, freedBytes: 0, errors: [{ path: oldBin, code: 'EBUSY', type: 'old-binary', error: 'busy' }] }),
    })).error,
    /running process may hold the file open/
  );
  const artOk = await applyArtifactFix(artPlan, {
    cleanLeftoverArtifacts: async () => ({ removedCount: 1, freedBytes: 3, errors: [], backupId: 'snap-art' }),
  });
  assert.equal(artOk.status, 'applied');

  // planRepairFix & applyRepairFix
  assert.equal(planRepairFix({ harness: { id: 'codex' } }).status, 'skipped');
  const repPlan = planRepairFix({
    harness: { id: 'codex', name: 'Codex', repairAction: { cmd: 'npm', args: ['i', '-g', '@openai/codex'], label: 'reinstall' } },
  });
  assert.equal(repPlan.status, 'planned');
  assert.equal((await applyRepairFix(repPlan, { repairHostHarness: async () => ({ ok: false, code: 2 }) })).status, 'failed');
  assert.equal((await applyRepairFix(repPlan, { repairHostHarness: async () => ({ ok: true, backupId: 'b-rep' }) })).status, 'applied');
});

// ── 11. src/ecosystem/preview.js ────────────────────────────────────────────

test('#1140 ecosystem/preview: previews LSP, directories, protected auth JSON, TOML/YAML/JSON, binary, and text files', (t) => {
  const dir = makeTempDir(t, 'hm-1140-eco-prev-');

  // LSP missing config vs present config
  assert.equal(previewEcosystemItem({ kind: 'lsp', name: 'gopls', lsp: {} }).ok, false);
  const lspCfg = path.join(dir, 'opencode.json');
  fs.writeFileSync(
    lspCfg,
    JSON.stringify({ lsp: { go: { extensions: ['.go'], disabled: false, environment: { SECRET_KEY: FAKE_TOKEN } } } })
  );
  const lspOk = previewEcosystemItem({
    kind: 'lsp',
    name: 'gopls',
    lsp: { name: 'gopls', language: 'go', configKey: 'go', command: 'gopls', configPath: lspCfg, inPath: true },
  });
  assert.equal(lspOk.ok, true);
  assert.equal(lspOk.lines.join('\n').includes(FAKE_TOKEN), false);
  assert.match(lspOk.lines.join('\n'), /SECRET_KEY=\[REDACTED\]/);

  // Missing / UNC / non-existent targets
  assert.equal(previewEcosystemItem({ kind: 'config' }).ok, false);
  assert.equal(previewEcosystemItem({ kind: 'config', path: '\\\\server\\share\\x.json' }).ok, false);
  assert.equal(previewEcosystemItem({ kind: 'config', path: path.join(dir, 'nope.json') }).ok, false);

  // Directory preview
  const subDir = path.join(dir, 'skills');
  fs.mkdirSync(subDir);
  fs.writeFileSync(path.join(subDir, 'SKILL.md'), '# Skill');
  const dirPrev = previewEcosystemItem({ kind: 'directory', path: subDir });
  assert.equal(dirPrev.ok, true);
  assert.match(dirPrev.lines.join('\n'), /SKILL\.md/);

  // Protected auth JSON file
  const authFile = path.join(dir, '.credentials.json');
  fs.writeFileSync(authFile, JSON.stringify({ accessToken: FAKE_TOKEN, refreshToken: FAKE_TOKEN_2 }));
  const authPrev = previewEcosystemItem({ kind: 'config', path: authFile });
  assert.equal(authPrev.ok, true);
  assert.equal(authPrev.protected, true);
  assert.equal(authPrev.lines.join('\n').includes(FAKE_TOKEN), false);
  assert.match(authPrev.lines.join('\n'), /accessToken: \[REDACTED\]/);

  // TOML / YAML / JSONC / invalid JSON structured config summaries
  const tomlFile = path.join(dir, 'config.toml');
  fs.writeFileSync(tomlFile, 'model = "gpt-5"\n[mcp_servers.demo]\ncommand = "npx"\n');
  assert.match(previewEcosystemItem({ kind: 'config', path: tomlFile }).lines.join('\n'), /demo \(stdio\)/);

  const yamlFile = path.join(dir, 'config.yaml');
  fs.writeFileSync(yamlFile, 'model: claude\nmcpServers:\n  web:\n    url: https://example.com\n');
  assert.match(previewEcosystemItem({ kind: 'config', path: yamlFile }).lines.join('\n'), /Format:\s+YAML/);

  const badJsonFile = path.join(dir, 'broken.json');
  fs.writeFileSync(badJsonFile, '{not valid json');
  assert.match(previewEcosystemItem({ kind: 'config', path: badJsonFile }).lines.join('\n'), /unable to parse JSON structure/);

  // Binary file and plain text rule
  const binFile = path.join(dir, 'blob.dat');
  fs.writeFileSync(binFile, Buffer.from([0x61, 0x00, 0x62]));
  assert.match(previewEcosystemItem({ kind: 'file', path: binFile }).lines.join('\n'), /Binary file content intentionally omitted/);

  const ruleFile = path.join(dir, 'AGENTS.md');
  fs.writeFileSync(ruleFile, `# Rules\nUse token ${FAKE_TOKEN} never\n`);
  const rulePrev = previewEcosystemItem({ kind: 'rule', path: ruleFile });
  assert.equal(rulePrev.ok, true);
  assert.equal(rulePrev.lines.join('\n').includes(FAKE_TOKEN), false);
});

// ── 12. src/repro/backup-sbom.js ────────────────────────────────────────────

test('#1140 repro/backup-sbom: rejects a linked sboms directory for reads and writes', (t) => {
  const dir = makeTempDir(t, 'hm-1140-link-');
  const storeDir = path.join(dir, 'backups');
  const outside = path.join(dir, 'outside');
  const snapId = '20261216T080000Z-abcdef';
  fs.mkdirSync(storeDir);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(storeDir, 'sboms'), process.platform === 'win32' ? 'junction' : 'dir');

  const sbomJson = JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.6', components: [] });
  assert.equal(attachSbomToBackupSnapshot(storeDir, snapId, { sbomJson }), null);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.deepEqual(readBackupSnapshotSbom(storeDir, snapId), { ok: false, reason: 'sboms-root-symlink' });
});

test('#1140 repro/backup-sbom: validates paths, secret hygiene, attachment permissions, read, and size merging', (t) => {
  const dir = makeTempDir(t, 'hm-1140-bsbom-');
  const storeDir = path.join(dir, 'backups');
  fs.mkdirSync(storeDir, { recursive: true });

  const snapId = '20261216T080000Z-abcdef';
  assert.equal(getBackupSnapshotSbomPath(storeDir, '../bad'), null);
  assert.ok(getBackupSnapshotSbomPath(storeDir, snapId)?.endsWith(path.join('sboms', snapId, 'bom.cdx.json')));

  assert.equal(resolveAttachableBackupSbom({ attachSbom: false }), null);
  assert.equal(resolveAttachableBackupSbom({ sbomJson: '{bad' }), null);
  assert.equal(resolveAttachableBackupSbom({ sbomJson: JSON.stringify({ bomFormat: 'SPDX' }) }), null);
  assert.equal(
    resolveAttachableBackupSbom({
      sbomJson: JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.6', token: FAKE_TOKEN }),
    }),
    null
  );

  const validSbom = JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.6', components: [] });
  assert.equal(attachSbomToBackupSnapshot(path.join(dir, 'missing-store'), snapId, { sbomJson: validSbom }), null);

  const attached = attachSbomToBackupSnapshot(storeDir, snapId, { sbomJson: validSbom });
  assert.ok(attached);
  assert.equal(attached.file, 'bom.cdx.json');

  const readBack = readBackupSnapshotSbom(storeDir, snapId);
  assert.equal(readBack.ok, true);
  assert.equal(readBack.sha256, attached.sha256);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(readBack.path).mode & 0o777, 0o600);
  }

  const missingRead = readBackupSnapshotSbom(storeDir, '20261216T080000Z-000000');
  assert.equal(missingRead.ok, false);

  const sidecarSizes = { bySnapshotId: new Map([[snapId, 100]]) };
  mergeBackupSbomSizes(storeDir, sidecarSizes);
  assert.equal(sidecarSizes.bySnapshotId.get(snapId), 100 + attached.sizeBytes);
});

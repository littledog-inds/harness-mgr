import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { waitForCondition } from '../helpers/wait-for.js';
import { getLegacyCacheDir, getLegacyConfigDir } from '../../src/platform.js';
import {
  EXIT_USAGE,
  analyzeUpdateOutcome,
  applyBoundDoctorFixes,
  applySandboxBoundDoctorFixes,
  assertSandboxChildPath,
  buildFindingSignature,
  buildIssueListArgs,
  buildLocalSpawnSpec,
  buildSandboxUpdateCommand,
  buildWslCommandArgs,
  classifyUpdateDestination,
  fileGitHubBugDraft,
  resolveTrustedWslExe,
  themePaletteSignature,
  callRemoteNoQuit,
  checkSafetyGate,
  checkVersionConsistency,
  createHmRunner,
  createRemoteSession,
  createSandboxFixture,
  deriveFlowStatus,
  detectSilentAdvisories,
  evaluateDoctorRemediation,
  exactPathKey,
  fetchOpenGitHubIssues,
  formatReportMarkdown,
  isExternalHmBinary,
  isHarnessUpdateConfinedToSandbox,
  isPathInsideSandbox,
  normalizePathKey,
  parseCliArgs,
  planBugFilings,
  redactDeep,
  redactText,
  resolveSafeOutDir,
  resolveSandboxProbePath,
  restoreRemoteSessionSafe,
  runLiveMutateSuite,
  spawnCapture,
  validateRemoteUrl,
  validateSpawnCommand,
  verifySnapshotCoverage,
} from '../../scripts/live-mutate-e2e.mjs';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'live-mutate-e2e.mjs');
// A path outside the checkout that never exists; tests only need its spelling, not a file
const ABSENT_EXTERNAL_DIR = path.resolve(path.sep, 'hm-live-374-absent');

function makeTempDir(prefix = 'hm-live-mutate-374-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return fs.realpathSync.native(raw);
}

function runScript(args, extraEnv = {}) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, NO_COLOR: '1', ...extraEnv },
    encoding: 'utf8',
    shell: false,
    timeout: 60_000,
    windowsHide: true,
  });
}

// ── 1. Safety Gate: Refusal without --live-mutate ────────────────────────────
test('#374: refuses execution without --live-mutate (unless --dry-run) with exit code 2', () => {
  const res = runScript([]);
  assert.equal(res.status, EXIT_USAGE, `expected exit 2, got ${res.status} (stderr=${res.stderr})`);
  assert.match(res.stderr, /--live-mutate/i);
  assert.match(res.stderr, /dedicated test systems/i);

  const resSandbox = runScript(['--sandbox', '--json']);
  assert.equal(resSandbox.status, EXIT_USAGE, 'even --sandbox requires explicit --live-mutate or --dry-run');
  const parsed = JSON.parse(resSandbox.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.exitCode, EXIT_USAGE);
  assert.match(parsed.error, /--live-mutate/i);

  const gate = checkSafetyGate(parseCliArgs(['--local']));
  assert.equal(gate.ok, false);
  assert.equal(gate.exitCode, EXIT_USAGE);
});

// ── 2. Strict Argument Validation ────────────────────────────────────────────
test('#374: rejects missing/flag values, invalid WSL distros, unsafe URLs, and conflicting flags', () => {
  const badArgSets = [
    ['--out'],
    ['--out', '--json'],
    ['--out=--json'],
    ['--target'],
    ['--target', '--dry-run'],
    ['--target', 'mars'],
    ['--wsl', '--distro'],
    ['--wsl', '--distro', '--live-mutate'],
    ['--wsl', '--distro', 'Ubuntu; rm -rf /'],
    ['--wsl', '--distro', 'Ubuntu$(whoami)'],
    ['--wsl', '--distro', '-Ubuntu'],
    ['--distro', 'Ubuntu', '--dry-run'],
    ['--url'],
    ['--url', '--json'],
    ['--url', 'ftp://127.0.0.1:45821'],
    ['--url', 'http://user:pass@127.0.0.1:45821'],
    ['--update-target'],
    ['--update-target', '--json'],
    ['--update-target', 'claude;echo'],
    ['--timeout', '50'],
    ['--timeout', '--json'],
    ['--wsl', '--sandbox', '--dry-run'],
    ['--skip-updates', '--update-target', 'claude', '--live-mutate'],
    ['--skip-updates', '--allow-updates', '--live-mutate'],
    ['--live-mutate', '--dry-run'],
    ['--token-file', '/tmp/tok', '--local', '--dry-run'],
    ['--unknown-flag'],
  ];

  for (const args of badArgSets) {
    assert.throws(
      () => parseCliArgs(args),
      (err) => err instanceof Error && err.message.length > 0,
      `expected parseCliArgs(${JSON.stringify(args)}) to throw`
    );
  }

  // Valid WSL command construction uses bash -lc with single-quoted args (no injection)
  // Platform and wsl.exe discovery are injected, so this is identical on Windows (with or without WSL), Linux, and macOS
  const fakeWslExe = 'C:\\Windows\\System32\\wsl.exe';
  for (const [platform, expectedCommand] of [['win32', fakeWslExe], ['linux', 'wsl'], ['darwin', 'wsl']]) {
    const wslCmd = buildWslCommandArgs('Ubuntu-24.04', ['backup', 'create', '--note', "it's safe", '--json'], 'hm', { platform, wslResolver: () => fakeWslExe });
    assert.equal(wslCmd.command, expectedCommand, platform);
    assert.deepEqual(wslCmd.args.slice(0, 4), ['-d', 'Ubuntu-24.04', '--', 'bash']);
    assert.equal(wslCmd.args[4], '-lc');
    assert.match(wslCmd.args[5], /'hm' 'backup' 'create' '--note' 'it'\\''s safe' '--json'/);
  }
});

// ── 3. Backup-Failure Abort Before Any Mutation ──────────────────────────────
test('#374: aborts immediately before mutating anything if pre-mutation backup fails or is unverified', async () => {
  const calls = [];
  const makeMockRunner = ({ createFail = false, omitFromList = false }) => ({
    runHm: async (args) => {
      calls.push(args.join(' '));
      const key = args.slice(0, 2).join(' ');
      if (args[0] === '--version') return { ok: true, exitCode: 0, stdout: 'hm v2.9.1\n', stderr: '', durationMs: 5 };
      if (key === 'bug-report --json') return { ok: true, exitCode: 0, stdout: JSON.stringify({ diagnostics: { config: { density: 'comfortable', theme: 'copper-slate', bugReportEnabled: true }, harnesses: { installed: 0, items: [] }, doctor: { summary: { errors: 0, warnings: 0, info: 0 } } } }), stderr: '', durationMs: 5 };
      if (key === 'status --json') return { ok: true, exitCode: 0, stdout: JSON.stringify({ harnesses: [] }), stderr: '', durationMs: 5 };
      if (key === 'doctor --json') return { ok: true, exitCode: 0, stdout: JSON.stringify({ summary: { errors: 0, warnings: 0, info: 0 }, items: [] }), stderr: '', durationMs: 5 };
      if (key === 'config --json') return { ok: true, exitCode: 0, stdout: JSON.stringify({ config: { density: 'comfortable', theme: 'copper-slate', bugReportEnabled: true } }), stderr: '', durationMs: 5 };
      if (key === 'backup list') {
        const snapshots = omitFromList ? [] : [{ id: '20261209T120000Z-abc123' }];
        return { ok: true, exitCode: 0, stdout: JSON.stringify({ ok: true, snapshots }), stderr: '', durationMs: 5 };
      }
      if (key === 'backup create') {
        if (createFail) {
          return { ok: false, exitCode: 1, stdout: '', stderr: 'disk full', durationMs: 5 };
        }
        return { ok: true, exitCode: 0, stdout: JSON.stringify({ ok: true, snapshot: { id: '20261209T120000Z-abc123' } }), stderr: '', durationMs: 5 };
      }
      throw new Error(`Unexpected mutation command executed after backup failure: ${args.join(' ')}`);
    },
    probeBinaryVersion: async () => ({ ok: false, version: null }),
  });

  // Case A: backup create fails
  calls.length = 0;
  const opts = parseCliArgs(['--local', '--live-mutate', '--skip-updates']);
  const reportA = await runLiveMutateSuite(opts, {
    installSignals: false,
    hmRunner: makeMockRunner({ createFail: true }),
  });
  assert.equal(reportA.ok, false);
  assert.equal(reportA.precheck.abortedBeforeMutation, true);
  assert.equal(reportA.findings[0].code, 'PRECHECK_BACKUP_FAILED');
  assert.equal(calls.some((c) => c.startsWith('config density') || c.startsWith('doctor --fix') || c.startsWith('update ')), false);

  // Case B: backup created but missing from backup list --json
  calls.length = 0;
  const reportB = await runLiveMutateSuite(opts, {
    installSignals: false,
    hmRunner: makeMockRunner({ omitFromList: true }),
  });
  assert.equal(reportB.ok, false);
  assert.equal(reportB.precheck.abortedBeforeMutation, true);
  assert.equal(reportB.findings[0].code, 'PRECHECK_BACKUP_UNVERIFIED');
  assert.equal(calls.some((c) => c.startsWith('config density') || c.startsWith('doctor --fix') || c.startsWith('update ')), false);
});

// ── 4. --dry-run Zero-Mutation Guarantee in Real Sandbox ─────────────────────
test('#374: --sandbox --dry-run guarantees zero mutations to backups, config, and fixable Doctor files', () => {
  const tmp = makeTempDir('hm-live-dryrun-');
  try {
    const sb = createSandboxFixture(path.join(tmp, 'sb'));
    assert.equal(sb.env.HM_NO_AUTO_BACKUP, '1');
    // Seed a Tier 1 safe-auto fixable hook-crlf file inside sandbox
    const hooksDir = path.join(sb.homeDir, '.claude', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const hookFile = path.join(hooksDir, 'pre-tool.sh');
    fs.writeFileSync(hookFile, '#!/usr/bin/env bash\r\necho hello\r\n', 'utf8');
    fs.writeFileSync(
      path.join(sb.homeDir, '.claude', 'settings.json'),
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `"${hookFile}"` }] }],
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const cfgPath = path.join(sb.hmConfigDir, 'config.json');
    const cfgBefore = fs.readFileSync(cfgPath, 'utf8');
    const hookBefore = fs.readFileSync(hookFile, 'utf8');

    const res = runScript(['--sandbox', '--sandbox-dir', sb.root, '--dry-run', '--json']);
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nstderr: ${res.stderr}\nstdout: ${res.stdout}`);

    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.dryRun, true);
    assert.equal(report.liveMutate, false);
    assert.equal(report.precheck.backupId, null);
    assert.ok(report.flows.every((f) => f.mutated === false), 'no flow may mutate in --dry-run mode');

    // Verify ZERO disk mutations happened
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), cfgBefore, 'config.json must be untouched');
    assert.equal(fs.readFileSync(hookFile, 'utf8'), hookBefore, 'CRLF hook file must remain untouched in --dry-run');
    const backupEntries = fs.readdirSync(sb.hmBackupDir);
    assert.equal(backupEntries.length, 0, 'no backup files should be written in --dry-run');
  } finally {
    rmTemp(tmp);
  }
});

// ── 5. Real Sandbox Integration: Backup, Config Change+Revert, Doctor Safe-Only Fix, & --out Bundle ──
for (const sbName of ['sb', 'sb with space']) test(`#374: --sandbox --live-mutate executes backup lifecycle, config change+revert, real Doctor safe-only fix, and symlink-safe --out (dir "${sbName}")`, () => {
  const tmp = makeTempDir('hm-live-sandbox-');
  try {
    const sb = createSandboxFixture(path.join(tmp, sbName));
    const outDir = path.join(tmp, 'bundle-out');

    // Seed a real Tier 1 safe-auto finding (`hook-crlf`) inside the sandbox
    const hooksDir = path.join(sb.homeDir, '.claude', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const hookFile = path.join(hooksDir, 'pre-tool.sh');
    fs.writeFileSync(hookFile, '#!/usr/bin/env bash\r\necho sandbox-hook\r\n', 'utf8');
    fs.writeFileSync(
      path.join(sb.homeDir, '.claude', 'settings.json'),
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `"${hookFile}"` }] }],
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const res = runScript([
      '--sandbox',
      '--sandbox-dir',
      sb.root,
      '--live-mutate',
      '--skip-updates',
      '--out',
      outDir,
      '--json',
    ]);
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nstderr: ${res.stderr}\nstdout: ${res.stdout}`);

    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true, `expected report.ok=true, findings=${JSON.stringify(report.findings)}`);
    assert.equal(report.precheck.ok, true);
    assert.equal(report.precheck.verifiedInList, true);
    assert.ok(report.precheck.backupId, 'precheck must create a real backup snapshot ID');

    const flow1 = report.flows.find((f) => f.id === 'flow-1-backup-lifecycle');
    assert.equal(flow1?.status, 'pass');
    assert.equal(flow1?.mutated, true);

    const flow3 = report.flows.find((f) => f.id === 'flow-3-config-change-revert');
    assert.equal(flow3?.status, 'pass');
    assert.equal(flow3?.mutated, true);
    assert.equal(flow3?.before?.density, 'comfortable');
    assert.equal(flow3?.after?.changedTo, 'compact');
    assert.equal(flow3?.after?.revertedTo, 'comfortable');

    // Verify sandbox config.json was actually reverted on disk
    const finalCfg = JSON.parse(fs.readFileSync(path.join(sb.hmConfigDir, 'config.json'), 'utf8'));
    assert.equal(finalCfg.density, 'comfortable');

    // Verify Flow 4 actually fixed the CRLF hook file in sandbox and cleared the finding
    const flow4 = report.flows.find((f) => f.id === 'flow-4-doctor-safe-fix');
    assert.equal(flow4?.status, 'pass', `flow4 failed: ${JSON.stringify(flow4)}`);
    assert.equal(flow4?.mutated, true, 'expected Flow 4 to apply the seeded hook-crlf Tier 1 fix');
    assert.ok(flow4?.after?.applied >= 1, 'expected at least 1 safe-only fix applied');
    const fixedHookContent = fs.readFileSync(hookFile, 'utf8');
    assert.equal(fixedHookContent.includes('\r\n'), false, 'CRLF hook file must be normalized to LF on disk');

    // Verify --out bundle files exist and are valid
    assert.ok(fs.existsSync(path.join(outDir, 'report.json')));
    assert.ok(fs.existsSync(path.join(outDir, 'summary.md')));
    assert.ok(fs.existsSync(path.join(outDir, 'bug-drafts.json')));
    const writtenReport = JSON.parse(fs.readFileSync(path.join(outDir, 'report.json'), 'utf8'));
    assert.equal(writtenReport.ok, true);

    // Symlink-safe --out verification
    const realTarget = path.join(tmp, 'real-target');
    const linkTarget = path.join(tmp, 'symlink-out');
    fs.mkdirSync(realTarget, { recursive: true });
    let symlinkCreated = false;
    try {
      fs.symlinkSync(realTarget, linkTarget, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch {}
    if (symlinkCreated) {
      assert.throws(() => resolveSafeOutDir(linkTarget), /symlink|reparse/i);
    }
  } finally {
    rmTemp(tmp);
  }
});

// ── 6. Doctor Remediation Verification Unit Tests ────────────────────────────
test('#374: evaluateDoctorRemediation detects error regressions and uncleared applied findings', () => {
  const before = {
    summary: { errors: 1, warnings: 2, info: 0 },
    items: [
      { key: 'hook-crlf:claude:PreToolUse:/tmp/h.sh', kind: 'hook-crlf', path: '/tmp/h.sh' },
    ],
  };

  // Success case: finding cleared, errors did not increase
  const okRes = evaluateDoctorRemediation(
    before,
    { ok: true, applied: [{ key: 'hook-crlf:claude:PreToolUse:/tmp/h.sh', kind: 'hook-crlf', targetPath: '/tmp/h.sh' }], failed: [] },
    { summary: { errors: 1, warnings: 1, info: 0 }, items: [] }
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.findings.length, 0);

  // Regression case: error count increased AND applied finding still present
  const badRes = evaluateDoctorRemediation(
    before,
    { ok: true, applied: [{ key: 'hook-crlf:claude:PreToolUse:/tmp/h.sh', kind: 'hook-crlf', targetPath: '/tmp/h.sh' }], failed: [] },
    {
      summary: { errors: 2, warnings: 2, info: 0 },
      items: [{ key: 'hook-crlf:claude:PreToolUse:/tmp/h.sh', kind: 'hook-crlf', path: '/tmp/h.sh' }],
    }
  );
  assert.equal(badRes.ok, false);
  assert.ok(badRes.findings.some((f) => f.code === 'DOCTOR_ERROR_REGRESSION'));
  assert.ok(badRes.findings.some((f) => f.code === 'DOCTOR_FIX_NOT_CLEARED'));
});

// ── 7. Silent Update Failure & Version Consistency Detection ─────────────────
test('#374: detects silent update failures (exit 0 + unchanged version, npm warn install-scripts, EEXIST, broken binary)', () => {
  const beforeEntry = {
    id: 'codex',
    installed: true,
    installedVersion: '1.0.0',
    latestVersion: '1.2.0',
    updateStatus: 'outdated',
    activePath: '/usr/local/bin/codex',
  };

  // Silent failure: exit 0, version unchanged, npm warn install-scripts + EEXIST
  const silentFail = analyzeUpdateOutcome({
    targetId: 'codex',
    beforeEntry,
    updateRun: {
      ok: true,
      exitCode: 0,
      stdout: 'npm warn install-scripts lifecycle scripts have been disabled\n',
      stderr: 'npm error code EEXIST\nWarning: binary is shadowed by another copy on PATH\n',
    },
    afterEntry: { ...beforeEntry, installedVersion: '1.0.0', updateStatus: 'outdated' },
    liveProbe: { ok: true, version: '1.0.0', exitCode: 0 },
  });
  assert.equal(silentFail.ok, false);
  assert.ok(silentFail.findings.some((f) => f.code === 'SILENT_UPDATE_NO_ADVANCE' && f.severity === 'high'));
  assert.ok(silentFail.findings.some((f) => f.code === 'UPDATE_SILENT_ADVISORY'));
  const advIds = silentFail.advisories.map((a) => a.id);
  assert.ok(advIds.includes('npm-install-scripts'));
  assert.ok(advIds.includes('eexist'));
  assert.ok(advIds.includes('shadowed-path'));

  // Exit 0 but post-update binary broke
  const brokenAfter = analyzeUpdateOutcome({
    targetId: 'codex',
    beforeEntry,
    updateRun: { ok: true, exitCode: 0, stdout: 'done\n', stderr: '' },
    afterEntry: { ...beforeEntry, installed: true, installedVersion: '1.2.0', health: 'ok' },
    liveProbe: { ok: false, version: null, exitCode: 127, error: 'command not found' },
  });
  assert.equal(brokenAfter.ok, false);
  assert.ok(brokenAfter.findings.some((f) => f.code === 'UPDATE_BROKE_BINARY' && f.severity === 'high'));

  // Clean real upgrade
  const cleanUpgrade = analyzeUpdateOutcome({
    targetId: 'codex',
    beforeEntry,
    updateRun: { ok: true, exitCode: 0, stdout: 'added 1 package\n', stderr: '' },
    afterEntry: { ...beforeEntry, installedVersion: '1.2.0', updateStatus: 'up-to-date', health: 'ok' },
    liveProbe: { ok: true, version: '1.2.0', exitCode: 0 },
  });
  assert.equal(cleanUpgrade.ok, true);
  assert.equal(cleanUpgrade.findings.length, 0);
  assert.equal(cleanUpgrade.versionAdvanced, true);

  // Silent advisory pattern helper directly
  assert.equal(detectSilentAdvisories('All packages updated cleanly.').length, 0);
  assert.equal(detectSilentAdvisories('npm warn install-scripts skipped').length, 1);

  // Version consistency checker catches mismatch + updateStatus contradiction
  const consistency = checkVersionConsistency(
    [
      { id: 'claude', installed: true, installedVersion: '1.0.0', latestVersion: '1.5.0', updateStatus: 'up-to-date' },
      { id: 'gemini', installed: true, installedVersion: '2.0.0', latestVersion: '2.0.0', updateStatus: 'up-to-date' },
    ],
    new Map([
      ['claude', { ok: true, version: '1.1.0' }],
      ['gemini', { ok: true, version: '2.0.0' }],
    ])
  );
  assert.equal(consistency.ok, false);
  assert.ok(consistency.findings.some((f) => f.code === 'VERSION_MISMATCH' && f.target === 'claude'));
  assert.ok(consistency.findings.some((f) => f.code === 'UPDATE_STATUS_CONTRADICTION' && f.target === 'claude'));
});

// ── 8. Strict Redaction Across OSes & Secrets ────────────────────────────────
test('#374: redacts home paths across macOS/Linux/Windows, HM_REMOTE_TOKEN, Authorization Bearer, and API keys', () => {
  const secretTok = ['rmt', 'tok', '9876543210abcdef'].join('_');
  const fakeJwt = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxMjM0In0', 'signature123456'].join('.');
  const fakeAnthropicKey = ['sk', 'ant', 'api03', 'a'.repeat(22)].join('-');
  const fakeGhToken = ['ghp', '1234567890abcdefghijklmnop'].join('_');
  const raw = [
    'mac=/Users/alice/projects/app',
    'linux=/home/bob/.config/harness-mgr',
    'win=C:\\Users\\charlie\\AppData\\Local\\harness-mgr',
    'winFwd=D:/Users/dave/.claude/settings.json',
    `HM_REMOTE_TOKEN=${secretTok}`,
    `Authorization: Bearer ${fakeJwt}`,
    `ANTHROPIC_API_KEY=${fakeAnthropicKey}`,
    `GH_TOKEN=${fakeGhToken}`,
  ].join('\n');

  const scrubbed = redactText(raw, [secretTok]);
  assert.doesNotMatch(scrubbed, /alice|bob|charlie|dave/i);
  assert.doesNotMatch(scrubbed, new RegExp(secretTok));
  assert.doesNotMatch(scrubbed, /eyJhbGciOiJIUzI1Ni/);
  assert.equal(scrubbed.includes(fakeAnthropicKey), false);
  assert.equal(scrubbed.includes(fakeGhToken), false);
  assert.match(scrubbed, /\/Users\/<user>/);
  assert.match(scrubbed, /\/home\/<user>/);
  assert.match(scrubbed, /C:\\Users\\<user>/);

  const deep = redactDeep(
    {
      path: '/Users/alice/secret',
      authToken: 'raw-token-value',
      nested: [{ msg: 'Authorization: Bearer abcdefghijklmnop' }],
    },
    [secretTok]
  );
  assert.equal(deep.authToken, '[REDACTED]');
  assert.doesNotMatch(deep.path, /alice/);
  assert.doesNotMatch(deep.nested[0].msg, /abcdefghijklmnop/);
});

// ── 9. --file-bugs --dry-run Deduplication & bugReportEnabled Opt-Out ────────
test('#374: planBugFilings deduplicates against open GitHub issues, honors bugReportEnabled opt-out, and redacts drafts', () => {
  const fakeKey = ['sk', 'ant', 'secretkey1234567890'].join('-');
  const findings = [
    {
      id: 'silent-update-no-advance:codex',
      flow: 'harness-update',
      severity: 'high',
      code: 'SILENT_UPDATE_NO_ADVANCE',
      target: 'codex',
      title: 'Silent update failure: hm update codex exited 0 but version stayed at v1.0.0',
      detail: `Path C:\\Users\\alice\\bin\\codex stayed at 1.0.0 with ${fakeKey}`,
    },
    {
      id: 'doctor-error-regression',
      flow: 'doctor-safe-fix',
      severity: 'high',
      code: 'DOCTOR_ERROR_REGRESSION',
      target: 'doctor',
      title: 'Doctor error count increased after safe-only fix (0 -> 2)',
      detail: 'Found in /Users/bob/.claude/hooks/test.sh',
    },
  ];

  const openIssues = [
    {
      number: 401,
      title: 'bug(e2e): Silent update failure: hm update codex exited 0 but version stayed at v1.0.0',
      url: 'https://github.com/littledog-inds/harness-mgr/issues/401',
      labels: [{ name: 'type: bug' }],
    },
  ];

  const plan = planBugFilings(findings, openIssues, { bugReportEnabled: true, dryRun: true });
  assert.equal(plan.dryRun, true);
  assert.equal(plan.bugReportEnabled, true);
  assert.equal(plan.duplicates.length, 1);
  assert.equal(plan.duplicates[0].duplicateOf.number, 401);
  assert.equal(plan.toFile.length, 1);
  assert.equal(plan.filed.length, 0);
  assert.match(plan.toFile[0].title, /Doctor error count increased/i);
  assert.doesNotMatch(plan.toFile[0].body, /bob/i);
  assert.doesNotMatch(plan.drafts[0].body, /alice/i);
  assert.equal(plan.drafts[0].body.includes(fakeKey), false);

  // Opt-out via bugReportEnabled: false blocks filing while still preserving redacted local drafts
  const blocked = planBugFilings(findings, openIssues, { bugReportEnabled: false, dryRun: false });
  assert.equal(blocked.blockedByConfig, true);
  assert.equal(blocked.toFile.length, 0);
  assert.equal(blocked.skippedDisabled, 1);
});

// ── 10. Live LAN Remote (--url) Flow & Hard No-Quit Guard ────────────────────
test('#374: --url remote flow never sends quit and restores Tab 1 + Escape cleanly', async () => {
  // Hard programmatic guard blocks all quit attempts
  await assert.rejects(() => callRemoteNoQuit({}, 'quit', {}), /Safety violation.*quit/i);
  await assert.rejects(() => callRemoteNoQuit({}, 'action', { action: 'quit' }), /Safety violation.*quit/i);
  await assert.rejects(() => callRemoteNoQuit({}, 'key', { key: 'q' }), /Safety violation.*quit/i);

  const token = ['test', 'live', 'mutate', 'remote', 'tok', '123456'].join('-');
  const recordedRpc = [];
  const tuiState = {
    activeTab: 'installed',
    activeModal: null,
    loading: false,
    busy: false,
    theme: 'copper-slate',
  };

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      const rpcReq = bodyRaw ? JSON.parse(bodyRaw) : {};
      const method = String(rpcReq.method || '');
      const body = rpcReq.params || {};
      recordedRpc.push({ method, body });

      let result = {};
      if (method === 'info') {
        result = { appVersion: '2.9.1', readonly: false, mode: 'http', cols: 120, rows: 34 };
      } else if (method === 'state') {
        result = { ...tuiState, listLength: 3 };
      } else if (method === 'screen') {
        result = { text: `hm v2.9.1 [${tuiState.activeTab}] modal=${tuiState.activeModal || 'none'}` };
      } else if (method === 'diagnostics') {
        result = {
          config: { theme: tuiState.theme, bugReportEnabled: true },
          doctor: { summary: { errors: 0, warnings: 0, info: 0 } },
        };
      } else if (method === 'action') {
        if (body.action === 'open-modal') tuiState.activeModal = body.value;
        else if (body.action === 'dismiss') tuiState.activeModal = null;
        else if (body.action === 'tab') tuiState.activeTab = body.value;
        else if (body.action === 'refresh') { /* noop */ }
        result = { ...tuiState };
      } else if (method === 'key') {
        if (body.key === 'escape') tuiState.activeModal = null;
        else if (body.key === '1') tuiState.activeTab = 'installed';
        result = { ...tuiState };
      } else if (method === 'wait') {
        result = { matched: true, elapsedMs: 12, state: { ...tuiState } };
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const prevToken = process.env.HM_REMOTE_TOKEN;
  process.env.HM_REMOTE_TOKEN = token;

  try {
    const opts = parseCliArgs(['--url', baseUrl, '--live-mutate']);
    const report = await runLiveMutateSuite(opts, { installSignals: false });
    assert.equal(report.ok, true, `remote flow failed: ${JSON.stringify(report.findings)}`);
    assert.equal(report.flows[0].id, 'flow-6-remote-interactive');
    assert.equal(report.flows[0].status, 'pass');
    // Teardown restored tab 1 & dismissed modals
    assert.equal(tuiState.activeTab, 'installed');
    assert.equal(tuiState.activeModal, null);
    // NEVER sent quit!
    assert.equal(
      recordedRpc.some((r) => r.method === 'quit' || r.body?.action === 'quit' || r.body?.key === 'q'),
      false,
      'must NEVER send quit to an attached --url remote session'
    );
    // Token must not appear anywhere in serialized report
    assert.equal(JSON.stringify(report).includes(token), false, 'HM_REMOTE_TOKEN must be redacted from report');
  } finally {
    if (prevToken === undefined) delete process.env.HM_REMOTE_TOKEN;
    else process.env.HM_REMOTE_TOKEN = prevToken;
    await new Promise((resolve) => server.close(resolve));
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// Codex review regression tests (P1 1-11, P2 12-21)
// ═════════════════════════════════════════════════════════════════════════════

const SNAP_ID = '20261209T120000Z-abc123';
const MOCK_CONFIG_DIR = makeTempDir('hm-live-mutate-374-mockcfg-');
const MOCK_CONFIG_PATH = path.join(MOCK_CONFIG_DIR, 'config.json');
fs.writeFileSync(MOCK_CONFIG_PATH, '{}');
process.on('exit', () => rmTemp(MOCK_CONFIG_DIR));
const okJson = (data) => ({ ok: true, exitCode: 0, stdout: JSON.stringify(data), stderr: '', durationMs: 1 });
const failRes = (stderr = 'boom') => ({ ok: false, exitCode: 1, stdout: '', stderr, durationMs: 1 });

/** Stateful mock `hm` runner covering a whole live run; `handler` may override any command. */
function makeFullMockRunner({ handler = null, harnesses = [], density = 'comfortable' } = {}) {
  const state = { density, harnesses };
  const calls = [];
  const runner = {
    state,
    calls,
    runHm: async (args, runOpts = {}) => {
      const line = args.join(' ');
      calls.push({ line, runOpts });
      if (handler) {
        const custom = await handler(args, runOpts, state);
        if (custom) return custom;
      }
      const key = args.slice(0, 2).join(' ');
      if (args[0] === '--version') return { ok: true, exitCode: 0, stdout: 'hm v2.9.1\n', stderr: '', durationMs: 1 };
      if (key === 'bug-report --json') {
        return okJson({
          diagnostics: {
            config: { density: state.density, theme: 'copper-slate', bugReportEnabled: true },
            harnesses: { installed: state.harnesses.length, items: state.harnesses.map((h) => ({ id: h.id, version: h.installedVersion, latestVersion: h.latestVersion, updateStatus: h.updateStatus, health: 'ok' })) },
            doctor: { summary: { errors: 0, warnings: 0, info: 0 } },
          },
        });
      }
      if (key === 'backup create') return okJson({ ok: true, snapshot: { id: SNAP_ID } });
      if (key === 'backup list') return okJson({ ok: true, snapshots: [{ id: SNAP_ID }] });
      if (key === 'backup show') return okJson({ ok: true, snapshot: { id: SNAP_ID, entries: [{ path: MOCK_CONFIG_PATH, kind: 'file' }], skipped: [] } });
      if (key === 'backup diff') return okJson({ ok: true, hasErrors: false, files: [] });
      if (args[0] === 'status') return okJson({ harnesses: state.harnesses });
      if (args[0] === 'refresh') return okJson({ ok: true });
      if (key === 'doctor --json') return okJson({ summary: { errors: 0, warnings: 0, info: 0 }, items: [] });
      if (key === 'doctor --fix') return okJson({ ok: true, summary: { planned: 0 }, planned: [] });
      if (key === 'config --json') return okJson({ path: MOCK_CONFIG_PATH, config: { density: state.density, theme: 'copper-slate', bugReportEnabled: true } });
      if (key === 'config density') {
        state.density = args[2];
        return okJson({ ok: true, value: args[2] });
      }
      throw new Error(`Unexpected hm command in mock: ${line}`);
    },
    probeBinaryVersion: async (h) => ({ ok: true, version: h.installedVersion, exitCode: 0 }),
    listBackupsReadOnly: async () => ({ ok: true, skipped: false, snapshots: [], error: null }),
  };
  return runner;
}

const lines = (runner) => runner.calls.map((c) => c.line);

/** Minimal fake `hm remote` HTTP endpoint. */
async function startFakeRemote({ refuseModal = null, visibleTabs = null, beforeRespond = null, stuckModal = false, themes = null, failAnsiScreen = false } = {}) {
  const token = ['fake', 'remote', 'tok', '374', 'abcdef'].join('-');
  const rpcLog = [];
  const tui = { activeTab: 'installed', activeModal: null, loading: false, busy: false };
  // Optional theme list model: `themes = { count, saved }`; the preview index paints the ANSI palette
  const themeModel = themes ? { count: themes.count, saved: themes.saved, preview: themes.saved } : null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const rpcReq = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const method = String(rpcReq.method || '');
      const body = rpcReq.params || {};
      rpcLog.push({ method, body });
      if (failAnsiScreen && method === 'screen' && body.ansi) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'screen read failed' }));
        return;
      }
      let result = {};
      if (method === 'info') result = { appVersion: '2.9.1', readonly: false };
      else if (method === 'screen') result = { text: themeModel && body.ansi ? `\x1b[38;5;${themeModel.preview + 1}mhm [${tui.activeTab}]\x1b[0m` : `hm [${tui.activeTab}]` };
      else if (method === 'diagnostics') result = { config: { theme: 'copper-slate', bugReportEnabled: true }, doctor: { summary: {} } };
      else if (method === 'wait') result = { matched: true, elapsedMs: 1 };
      else if (method === 'action') {
        if (body.action === 'open-modal') tui.activeModal = body.value === refuseModal ? tui.activeModal : body.value;
        else if (body.action === 'tab') tui.activeTab = body.value;
      } else if (method === 'key') {
        if (themeModel && tui.activeModal === 'theme' && body.key === 'down') themeModel.preview = Math.min(themeModel.count - 1, themeModel.preview + 1);
        else if (themeModel && tui.activeModal === 'theme' && body.key === 'up') themeModel.preview = Math.max(0, themeModel.preview - 1);
        else if (body.key === 'escape' && !stuckModal) {
          tui.activeModal = null;
          if (themeModel) themeModel.preview = themeModel.saved;
        } else if (body.key === '1') tui.activeTab = 'installed';
      }
      if (method === 'state' || method === 'action' || method === 'key') {
        result = { ...tui, ...(visibleTabs ? { visibleTabs: visibleTabs.map((id) => ({ id })) } : {}) };
      }
      if (beforeRespond) await beforeRespond({ method, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const prevToken = process.env.HM_REMOTE_TOKEN;
  process.env.HM_REMOTE_TOKEN = token;
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    rpcLog,
    tui,
    interactive: () => rpcLog.filter((r) => r.method === 'key' || r.method === 'action'),
    close: async () => {
      if (prevToken === undefined) delete process.env.HM_REMOTE_TOKEN;
      else process.env.HM_REMOTE_TOKEN = prevToken;
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('#374 review P1-1: --sandbox never updates a harness whose executable or destination is outside the fixture', async () => {
  const tmp = makeTempDir('hm-live-p1-1-');
  try {
    const root = path.join(tmp, 'sb');
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    const outside = path.join(tmp, 'host-bin');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'codex'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(root, 'bin', 'inside'), '#!/bin/sh\n');

    assert.equal(isHarnessUpdateConfinedToSandbox({ activePath: path.join(outside, 'codex'), activeDir: outside }, root).ok, false);
    const selfUpdate = { cmd: 'inside', args: ['update'] };
    assert.equal(isHarnessUpdateConfinedToSandbox({ activePath: path.join(root, 'bin', 'inside'), activeDir: path.join(root, 'bin'), updateAction: selfUpdate }, root).ok, false, 'R3: a self-update destination cannot be verified from the launcher');
    // No update command: the actual destination is unknown
    assert.equal(isHarnessUpdateConfinedToSandbox({ activePath: path.join(root, 'bin', 'inside'), activeDir: path.join(root, 'bin') }, root).ok, false);
    // Executable inside, destination (package dir) outside
    assert.equal(
      isHarnessUpdateConfinedToSandbox({ activePath: path.join(root, 'bin', 'inside'), activeDir: path.join(root, 'bin'), packageDir: outside }, root).ok,
      false
    );
    // Destination unknown
    assert.equal(isHarnessUpdateConfinedToSandbox({ activePath: path.join(root, 'bin', 'inside') }, root).ok, false);
    if (process.platform !== 'win32') {
      // Shim inside the fixture that resolves to a host binary
      fs.symlinkSync(path.join(outside, 'codex'), path.join(root, 'bin', 'codex'));
      assert.equal(isHarnessUpdateConfinedToSandbox({ activePath: path.join(root, 'bin', 'codex'), activeDir: path.join(root, 'bin') }, root).ok, false);
    }

    const runner = makeFullMockRunner({
      harnesses: [
        { id: 'codex', installed: true, installedVersion: '1.0.0', latestVersion: '1.2.0', updateStatus: 'outdated', activePath: path.join(outside, 'codex'), activeDir: outside, updateAction: { cmd: 'npm', args: [] } },
      ],
    });
    const report = await runLiveMutateSuite(parseCliArgs(['--sandbox', '--live-mutate']), { installSignals: false, hmRunner: runner });
    const flow5 = report.flows.find((f) => f.id === 'flow-5-harness-update');
    assert.equal(flow5.status, 'skip');
    assert.equal(flow5.mutated, false);
    assert.equal(lines(runner).some((l) => l.startsWith('update ')), false, 'hm update must not run');
  } finally {
    rmTemp(tmp);
  }
});

test('#374 review P1-2: sandbox commands run with cwd inside the fixture and Doctor fixes outside it are refused', async () => {
  const tmp = makeTempDir('hm-live-p1-2-');
  try {
    const sb = createSandboxFixture(path.join(tmp, 'sb'));
    const hm = createHmRunner(parseCliArgs(['--sandbox', '--dry-run']), sb, new Set(), new AbortController().signal);
    assert.ok(isPathInsideSandbox(hm.cwd, sb.root), 'sandbox cwd must be inside the fixture');
    assert.notEqual(path.resolve(hm.cwd), REPO_ROOT);
    const ver = await hm.runHm(['--version']);
    assert.equal(ver.exitCode, 0, ver.stderr);

    const hostFile = path.join(tmp, 'host-hook.sh');
    const runner = makeFullMockRunner({
      handler: (args) => {
        if (args[0] === 'doctor' && args.includes('--fix') && args.includes('--dry-run')) {
          return okJson({ ok: true, summary: { planned: 1 }, planned: [{ kind: 'hook-crlf', targetPath: hostFile }] });
        }
        return null;
      },
    });
    const report = await runLiveMutateSuite(parseCliArgs(['--sandbox', '--live-mutate', '--skip-updates']), { installSignals: false, hmRunner: runner });
    const flow4 = report.flows.find((f) => f.id === 'flow-4-doctor-safe-fix');
    assert.equal(flow4.status, 'fail');
    assert.equal(flow4.mutated, false);
    assert.ok(flow4.findings.some((f) => f.code === 'DOCTOR_FIX_OUTSIDE_SANDBOX'));
    assert.equal(lines(runner).some((l) => l.startsWith('doctor --fix') && l.includes('--yes')), false, 'fix must not be applied');
  } finally {
    rmTemp(tmp);
  }
});

test('#374 review P1-3: --url --dry-run sends no keys or actions; live run restores exactly once', async () => {
  const dry = await startFakeRemote();
  try {
    const report = await runLiveMutateSuite(parseCliArgs(['--url', dry.url, '--dry-run']), { installSignals: false });
    assert.equal(report.flows[0].mutated, false);
    assert.deepEqual(dry.interactive(), [], 'dry-run teardown must stay read-only');
  } finally {
    await dry.close();
  }

  const live = await startFakeRemote();
  try {
    const report = await runLiveMutateSuite(parseCliArgs(['--url', live.url, '--live-mutate']), { installSignals: false });
    assert.equal(report.ok, true, JSON.stringify(report.findings));
    const restores = live.interactive().filter((r) => r.body.action === 'tab' && r.body.value === 'installed');
    assert.equal(restores.length, 1, 'restoreRemoteSessionSafe must run once');
    assert.equal(report.flows[0].restore.restored, true);
  } finally {
    await live.close();
  }
});

test('#374 review P1-4: baseline scans are read-only in --dry-run and before the safety backup in live mode', async () => {
  const READ_ONLY = (l) => l === '--version' || l === 'bug-report --json';
  const dryRunner = makeFullMockRunner();
  const dry = await runLiveMutateSuite(parseCliArgs(['--local', '--dry-run']), { installSignals: false, hmRunner: dryRunner });
  assert.equal(dry.ok, true, JSON.stringify(dry.findings));
  for (const l of lines(dryRunner)) {
    assert.ok(READ_ONLY(l) || (l.startsWith('doctor --fix') && l.includes('--dry-run')), `dry-run ran a non-read-only command: ${l}`);
  }

  const liveRunner = makeFullMockRunner();
  const live = await runLiveMutateSuite(parseCliArgs(['--local', '--live-mutate', '--skip-updates']), { installSignals: false, hmRunner: liveRunner });
  assert.equal(live.ok, true, JSON.stringify(live.findings));
  const all = lines(liveRunner);
  const createIdx = all.findIndex((l) => l.startsWith('backup create'));
  assert.ok(createIdx > 0);
  for (const l of all.slice(0, createIdx)) assert.ok(READ_ONLY(l), `ran before the safety backup: ${l}`);
});

const spawnSleeperAndWait =
  "const { spawn } = require('node:child_process'); const c = spawn('sleep', ['30'], { stdio: 'inherit' }); console.log(c.pid); c.on('exit', () => {});";
// Leader exits at once; the descendant keeps stdout open for 30 s
const spawnSleeperAndExit =
  "const { spawn } = require('node:child_process'); const c = spawn('sleep', ['30'], { stdio: 'inherit' }); c.unref(); process.stdout.write(String(c.pid) + '\\n', () => process.exit(0));";

// Real process startup can outlast the timeout. Keep the process and pipes real, but
// advance the timeout only after PID delivery and, where needed, launcher exit.
async function captureTimeoutWithDescendant(t, { waitForExit, ...opts }) {
  const activeChildren = new Set();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const script = waitForExit ? spawnSleeperAndExit : spawnSleeperAndWait;
    const pending = spawnCapture(process.execPath, ['-e', script], {
      ...opts, activeChildren, env: withoutV8Coverage(),
    });
    const [launcher] = activeChildren;
    const signal = AbortSignal.timeout(10_000);
    const ready = [once(launcher.stdout, 'data', { signal })];
    if (waitForExit) ready.push(once(launcher, 'exit', { signal }));
    await Promise.all(ready);
    t.mock.timers.tick(opts.timeoutMs);
    // On Windows the orphan keeps the pipes open until the drain timer fires.
    if (opts.isWin) t.mock.timers.tick(opts.pipeDrainMs - opts.timeoutMs);
    return await pending;
  } finally {
    t.mock.timers.reset();
  }
}

test('#374 review P1-5: spawnCapture timeout kills the whole process group, including descendants', { skip: process.platform === 'win32' }, async (t) => {
  const res = await captureTimeoutWithDescendant(t, { waitForExit: false, timeoutMs: 600 });
  assert.equal(res.timedOut, true);
  const grandchild = Number(String(res.stdout).trim());
  assert.ok(Number.isInteger(grandchild) && grandchild > 0, `no grandchild pid in ${JSON.stringify(res.stdout)}`);
  const reaped = await waitForCondition(
    () => {
      try {
        process.kill(grandchild, 0);
        return false;
      } catch {
        // errno ESRCH means process has exited
        return true;
      }
    },
    { intervalMs: 10, timeoutMs: 2000, throwOnTimeout: false }
  );
  assert.equal(reaped, true, 'descendant must not survive the timeout');
});

test('#374 review P1-6: interrupted config change is rolled back after the write settles, with a fresh signal, and verified', async () => {
  let teardown = null;
  let teardownDone = null;
  let setSettled = false;
  const revertCalls = [];
  const runner = makeFullMockRunner({
    handler: async (args, runOpts, state) => {
      if (args[0] === 'config' && args[1] === 'density' && args[2] === 'compact') {
        state.density = 'compact';
        // The signal arrives while the write is in flight (after the suite tracked the call)
        await new Promise((r) => setImmediate(r));
        teardownDone = teardown();
        await new Promise((r) => setTimeout(r, 40));
        setSettled = true;
        return { ok: false, exitCode: null, stdout: '', stderr: '', aborted: true, durationMs: 40 };
      }
      if (args[0] === 'config' && args[1] === 'density' && args[2] === 'comfortable') {
        revertCalls.push({ setSettled, freshSignal: Boolean(runOpts.signal) && runOpts.signal.aborted === false });
        state.density = 'comfortable';
        return okJson({ ok: true, value: 'comfortable' });
      }
      return null;
    },
  });
  const report = await runLiveMutateSuite(parseCliArgs(['--local', '--live-mutate', '--skip-updates']), {
    installSignals: false,
    hmRunner: runner,
    onTeardownHandle: (fn) => {
      teardown = fn;
    },
  });
  await teardownDone;
  assert.equal(revertCalls.length, 1, 'exactly one rollback write');
  assert.deepEqual(revertCalls[0], { setSettled: true, freshSignal: true });
  assert.equal(runner.state.density, 'comfortable');
  assert.deepEqual(report.configRollback, { attempted: true, ok: true, key: 'density', expected: 'comfortable', observed: 'comfortable' });
  const flow3 = report.flows.find((f) => f.id === 'flow-3-config-change-revert');
  assert.equal(flow3.checks.find((c) => c.name === 'config-reverted-baseline').ok, true);
});

test('#374 review P1-7: Windows launches use the { path, isBatch } shape with separate args and the safe batch launcher', () => {
  const base = { isWin: true, execPath: 'C:\\node\\node.exe', resolveWindowsCmdExe: () => 'C:\\Windows\\System32\\cmd.exe' };

  const exe = buildLocalSpawnSpec('hm', ['status', '--json'], { ...base, resolveWindowsCommand: () => ({ path: 'C:\\bin\\hm.exe', isBatch: false }), resolveWindowsNpmNodeShim: () => null });
  assert.deepEqual(exe, { ok: true, command: 'C:\\bin\\hm.exe', args: ['status', '--json'] });

  const shim = buildLocalSpawnSpec('hm', ['a b'], { ...base, resolveWindowsCommand: () => ({ path: 'C:\\npm\\hm.cmd', isBatch: true }), resolveWindowsNpmNodeShim: () => 'C:\\npm\\node_modules\\hm\\bin\\hm.js' });
  assert.deepEqual(shim, { ok: true, command: 'C:\\node\\node.exe', args: ['C:\\npm\\node_modules\\hm\\bin\\hm.js', 'a b'] });

  const batch = buildLocalSpawnSpec('tool', ['--version', 'x & calc'], { ...base, resolveWindowsCommand: () => ({ path: 'C:\\t\\tool.cmd', isBatch: true }), resolveWindowsNpmNodeShim: () => null });
  assert.equal(batch.ok, true);
  assert.equal(batch.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(batch.windowsVerbatimArguments, true);
  assert.deepEqual(batch.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(batch.args[3], '""C:\\t\\tool.cmd" "--version" "x & calc""');

  const blocked = buildLocalSpawnSpec('hm', [], { ...base, resolveWindowsCommand: () => ({ path: null, isBatch: false, blockedCwdShadow: true }), resolveWindowsNpmNodeShim: () => null });
  assert.equal(blocked.ok, false);
  const noCmd = buildLocalSpawnSpec('t', [], { ...base, resolveWindowsCmdExe: () => null, resolveWindowsCommand: () => ({ path: 'C:\\t\\t.bat', isBatch: true }), resolveWindowsNpmNodeShim: () => null });
  assert.equal(noCmd.ok, false);

  assert.deepEqual(buildLocalSpawnSpec('hm', ['x'], { isWin: false }), { ok: true, command: 'hm', args: ['x'] });
});

test('#374 review P1-8: a read error on the safety snapshot aborts the live run before Flow 2', async () => {
  for (const which of ['show', 'diff']) {
    const runner = makeFullMockRunner({
      handler: (args) => {
        if (args[0] === 'backup' && args[1] === which) {
          return which === 'diff' ? okJson({ ok: true, hasErrors: true, files: [] }) : failRes('EIO: read error');
        }
        return null;
      },
    });
    const report = await runLiveMutateSuite(parseCliArgs(['--local', '--live-mutate', '--skip-updates']), { installSignals: false, hmRunner: runner });
    assert.equal(report.ok, false);
    assert.ok(report.findings.some((f) => f.code === 'PRECHECK_BACKUP_UNREADABLE' && f.severity === 'critical'));
    assert.deepEqual(report.flows.map((f) => f.id), ['flow-1-backup-lifecycle']);
    assert.equal(
      lines(runner).some((l) => l.startsWith('refresh') || l.startsWith('config density') || l.startsWith('doctor --fix') || l.startsWith('update ')),
      false,
      `mutation ran after unreadable snapshot (${which})`
    );
  }
});

test('#374 review P1-9: Flow 3 refuses to change density when the baseline is unknown or unrecognized', async () => {
  const cases = [
    (args) => (args.join(' ') === 'config --json' ? failRes('config read failed') : null),
    (args) => (args.join(' ') === 'config --json' ? okJson({ config: { density: 'ultra-wide', bugReportEnabled: true } }) : null),
  ];
  for (const handler of cases) {
    const runner = makeFullMockRunner({ handler });
    const report = await runLiveMutateSuite(parseCliArgs(['--local', '--live-mutate', '--skip-updates']), { installSignals: false, hmRunner: runner });
    const flow3 = report.flows.find((f) => f.id === 'flow-3-config-change-revert');
    assert.equal(flow3.status, 'fail');
    assert.equal(flow3.mutated, false);
    assert.ok(flow3.findings.some((f) => f.code === 'CONFIG_BASELINE_UNKNOWN'));
    assert.equal(lines(runner).some((l) => l.startsWith('config density')), false, 'density must not be written');
  }
});

test('#374 review P1-10: sandbox fixture rejects pre-existing symlinked child paths before creating or seeding anything', { skip: process.platform === 'win32' }, () => {
  for (const child of ['home', 'hm-config', 'hm-backups']) {
    const tmp = makeTempDir('hm-live-p1-10-');
    try {
      const root = path.join(tmp, 'sb');
      const outside = path.join(tmp, 'outside');
      fs.mkdirSync(root);
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, path.join(root, child), 'dir');
      assert.throws(() => createSandboxFixture(root), /symlink|junction|escapes/i, `child ${child}`);
      assert.deepEqual(fs.readdirSync(outside), [], 'nothing may be written through the symlink');
      assert.deepEqual(fs.readdirSync(root), [child], 'no fixture directory may be created before validation');
    } finally {
      rmTemp(tmp);
    }
  }
  const tmp = makeTempDir('hm-live-p1-10b-');
  try {
    assert.throws(() => assertSandboxChildPath(path.join(tmp, 'sb'), path.join(tmp, 'elsewhere')), /outside the sandbox root/);
    // Symlinked seed file
    const root = path.join(tmp, 'sb2');
    fs.mkdirSync(path.join(root, 'hm-config'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'host-config.json'), '{}');
    fs.symlinkSync(path.join(tmp, 'host-config.json'), path.join(root, 'hm-config', 'config.json'));
    assert.throws(() => createSandboxFixture(root), /symlink/i);
    assert.equal(fs.readFileSync(path.join(tmp, 'host-config.json'), 'utf8'), '{}');
  } finally {
    rmTemp(tmp);
  }
});

test('#374 review P1-11: --file-bugs files nothing when the target bugReportEnabled preference is unknown', async () => {
  const filed = [];
  const runner = makeFullMockRunner({
    handler: (args) => (args.join(' ') === 'config --json' ? failRes('config read failed') : null),
  });
  const report = await runLiveMutateSuite(parseCliArgs(['--local', '--live-mutate', '--skip-updates', '--file-bugs']), {
    installSignals: false,
    hmRunner: runner,
    fetchOpenIssues: async () => ({ ok: true, issues: [], error: null }),
    fileBugDraft: async (draft) => {
      filed.push(draft);
      return { ok: true, url: 'https://example.invalid/1' };
    },
  });
  assert.equal(report.baseline.config, null);
  assert.equal(report.bugFiling.targetPreferenceKnown, false);
  assert.ok(report.bugFiling.drafts.length > 0, 'local drafts are kept');
  assert.equal(report.bugFiling.toFile.length, 0);
  assert.deepEqual(filed, [], 'no public issue may be filed');

  // Pure planner: only explicit `true` is opt-in
  const finding = { id: 'x', flow: 'f', severity: 'high', code: 'X', target: 't', title: 'Some failure', detail: 'd' };
  assert.equal(planBugFilings([finding], [], {}).toFile.length, 0);
  assert.equal(planBugFilings([finding], [], { bugReportEnabled: null }).toFile.length, 0);
  assert.equal(planBugFilings([finding], [], { bugReportEnabled: true }).toFile.length, 1);
});

test('#374 review P2-12: resolveSafeOutDir rejects a symlinked ancestor above the parent', { skip: process.platform === 'win32' }, () => {
  const tmp = makeTempDir('hm-live-p2-12-');
  try {
    fs.mkdirSync(path.join(tmp, 'real', 'a', 'b'), { recursive: true });
    fs.symlinkSync(path.join(tmp, 'real'), path.join(tmp, 'link'), 'dir');
    assert.throws(() => resolveSafeOutDir(path.join(tmp, 'link', 'a', 'b', 'out')), /symlinked/i);
    assert.equal(fs.existsSync(path.join(tmp, 'real', 'a', 'b', 'out')), false);
    // The OS temp alias (macOS /var -> /private/var) stays usable
    const viaAlias = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-live-p2-12b-')), 'out');
    try {
      assert.equal(resolveSafeOutDir(viaAlias), path.resolve(viaAlias));
    } finally {
      rmTemp(path.dirname(viaAlias));
    }
  } finally {
    rmTemp(tmp);
  }
});

test('#374 review P2-13: Doctor tab switch is skipped cleanly when hidden in Simple View', async () => {
  const remote = await startFakeRemote({ visibleTabs: ['installed', 'discover'] });
  try {
    const report = await runLiveMutateSuite(parseCliArgs(['--url', remote.url, '--live-mutate']), { installSignals: false });
    assert.equal(report.ok, true, JSON.stringify(report.findings));
    assert.equal(remote.interactive().some((r) => r.body.action === 'tab' && r.body.value === 'doctor'), false);
    const check = report.flows[0].checks.find((c) => c.name === 'remote-doctor-tab');
    assert.equal(check.skipped, true);
  } finally {
    await remote.close();
  }
});

test('#374 review P2-14: restoreRemoteSessionSafe verifies final state and reports restored:false on RPC or state failure', async () => {
  const mk = (final, failMethod = null) => async (_t, method) => {
    if (method === failMethod) throw new Error('rpc down');
    return method === 'state' ? final : {};
  };
  const good = await restoreRemoteSessionSafe({}, 100, { callRemote: mk({ activeTab: 'installed', activeModal: null }) });
  assert.deepEqual([good.ok, good.restored], [true, true]);
  const stuckModal = await restoreRemoteSessionSafe({}, 100, { callRemote: mk({ activeTab: 'installed', activeModal: 'theme' }) });
  assert.equal(stuckModal.restored, false);
  const wrongTab = await restoreRemoteSessionSafe({}, 100, { callRemote: mk({ activeTab: 'doctor', activeModal: null }) });
  assert.equal(wrongTab.restored, false);
  const stateDown = await restoreRemoteSessionSafe({}, 100, { callRemote: mk({ activeTab: 'installed', activeModal: null }, 'state') });
  assert.deepEqual([stateDown.restored, stateDown.rpcFailed], [false, true]);
  const keysDown = await restoreRemoteSessionSafe({}, 100, { callRemote: mk({ activeTab: 'installed', activeModal: 'help' }, 'key') });
  assert.deepEqual([keysDown.restored, keysDown.rpcFailed], [false, true]);

  // End to end: a modal that Escape cannot dismiss fails the flow
  const remote = await startFakeRemote({ stuckModal: true });
  try {
    const report = await runLiveMutateSuite(parseCliArgs(['--url', remote.url, '--live-mutate']), { installSignals: false });
    assert.equal(report.ok, false);
    assert.ok(report.findings.some((f) => f.code === 'REMOTE_RESTORE_FAILED'));
    assert.equal(report.flows[0].restore.restored, false);
  } finally {
    await remote.close();
  }
});

test('#374 review P2-15: abort stops new remote interactions and restoration waits for the in-flight one', async () => {
  // Unit: restoration waits for the in-flight interaction, runs once, and only after mutations started
  let restoreCount = 0;
  let release;
  const idle = createRemoteSession(() => ({}), async () => ({ restored: true, n: ++restoreCount }));
  assert.equal(await idle.restoreOnce(), null);
  assert.equal(restoreCount, 0);
  idle.mutationStarted = true;
  idle.inFlight = new Promise((r) => {
    release = r;
  });
  const first = idle.restoreOnce();
  const second = idle.restoreOnce();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(restoreCount, 0, 'must wait for the in-flight interaction');
  release();
  assert.equal((await first).n, 1);
  assert.equal((await second).n, 1);
  assert.equal(restoreCount, 1);

  // Suite: abort arrives while the first interactive RPC is in flight
  let teardown = null;
  let teardownDone = null;
  const remote = await startFakeRemote({
    beforeRespond: ({ method, body }) => {
      if (method === 'action' && body.action === 'open-modal' && body.value === 'theme' && !teardownDone) teardownDone = teardown();
    },
  });
  try {
    const report = await runLiveMutateSuite(parseCliArgs(['--url', remote.url, '--live-mutate']), {
      installSignals: false,
      onTeardownHandle: (fn) => {
        teardown = fn;
      },
    });
    await teardownDone;
    const sent = remote.interactive().map((r) => r.body.action ? `${r.body.action}:${r.body.value ?? ''}` : `key:${r.body.key}`);
    assert.deepEqual(sent, ['open-modal:theme', 'key:escape', 'tab:installed'], 'only restoration may follow the abort, with one Escape per open modal');
    assert.equal(report.ok, false);
    assert.equal(remote.tui.activeModal, null);
  } finally {
    await remote.close();
  }
});

test('#374 review P2-16: checkVersionConsistency separates unverified probes from real matches', () => {
  const res = checkVersionConsistency(
    [
      { id: 'claude', installed: true, installedVersion: '1.0.0' },
      { id: 'codex', installed: true, installedVersion: '2.0.0' },
      { id: 'gemini', installed: true, installedVersion: '3.0.0' },
    ],
    new Map([
      ['claude', { ok: true, version: '1.0.0' }],
      ['codex', { ok: false, version: null, exitCode: 127, error: 'not found' }],
    ])
  );
  const byId = Object.fromEntries(res.checked.map((c) => [c.id, c]));
  assert.deepEqual([byId.claude.matched, byId.claude.unverified], [true, false]);
  assert.deepEqual([byId.codex.matched, byId.codex.unverified], [false, true]);
  assert.deepEqual([byId.gemini.matched, byId.gemini.unverified], [false, true]);
  assert.deepEqual(res.unverified.map((u) => u.id), ['codex', 'gemini']);
  assert.match(res.unverified[0].reason, /probe failed/);
});

test('#374 review P2-17: an upgrade is not successful when the binary disagrees with post-update status', () => {
  const beforeEntry = { id: 'codex', installed: true, installedVersion: '1.0.0', latestVersion: '1.2.0', updateStatus: 'outdated' };
  const res = analyzeUpdateOutcome({
    targetId: 'codex',
    beforeEntry,
    updateRun: { ok: true, exitCode: 0, stdout: 'done\n', stderr: '' },
    afterEntry: { ...beforeEntry, installedVersion: '1.2.0', updateStatus: 'up-to-date', health: 'ok' },
    liveProbe: { ok: true, version: '1.0.0', exitCode: 0 },
  });
  assert.equal(res.ok, false);
  assert.equal(res.probeMatchesStatus, false);
  assert.equal(res.versionAdvanced, false);
  assert.equal(res.reachedLatest, false);
  assert.ok(res.findings.some((f) => f.code === 'UPDATE_PROBE_STATUS_MISMATCH' && f.severity === 'high'));
});

test('#374 review P2-18: failed mandatory checks fail the flow and the report', async () => {
  assert.equal(deriveFlowStatus([{ name: 'a', ok: true }], []).status, 'pass');
  assert.deepEqual(deriveFlowStatus([{ name: 'hm-refresh', ok: false }], []), { status: 'fail', mandatoryFailed: ['hm-refresh'] });
  assert.equal(deriveFlowStatus([{ name: 'opt', ok: false, mandatory: false }], []).status, 'pass');
  assert.equal(deriveFlowStatus([], [{ severity: 'medium' }], { failOnAnyFinding: false }).status, 'pass');
  assert.equal(deriveFlowStatus([], [{ severity: 'high' }], { failOnAnyFinding: false }).status, 'fail');

  for (const failing of ['refresh', 'status --fresh']) {
    const runner = makeFullMockRunner({
      handler: (args) => (args.join(' ').startsWith(failing) ? failRes(`${failing} failed`) : null),
    });
    const report = await runLiveMutateSuite(parseCliArgs(['--local', '--live-mutate', '--skip-updates']), { installSignals: false, hmRunner: runner });
    const flow2 = report.flows.find((f) => f.id === 'flow-2-refresh-version-consistency');
    assert.equal(flow2.status, 'fail', `flow 2 must fail when hm ${failing} fails`);
    assert.equal(report.ok, false);
  }
});

test('#374 review P2-19: path keys keep case on Linux/WSL and applied fixes prefer the finding key', () => {
  assert.equal(normalizePathKey('/home/u/Hook.sh/', 'linux'), '/home/u/Hook.sh');
  assert.equal(normalizePathKey('/home/u/Hook.sh', 'win32'), '/home/u/Hook.sh', 'WSL path seen from a Windows host');
  assert.equal(normalizePathKey('C:\\Users\\U\\Hook.sh', 'win32'), 'c:/users/u/hook.sh');
  assert.equal(normalizePathKey('/Users/U/Hook.sh', 'darwin'), '/users/u/hook.sh');

  const before = { summary: { errors: 0, warnings: 1 } };
  const fix = { ok: true, applied: [{ kind: 'hook-crlf', targetPath: '/home/u/Hook.sh' }], failed: [] };
  const after = { summary: { errors: 0, warnings: 1 }, items: [{ kind: 'hook-crlf', path: '/home/u/hook.sh' }] };
  assert.equal(evaluateDoctorRemediation(before, fix, after, { platform: 'linux' }).ok, true, 'different file on a case-sensitive FS');
  assert.equal(evaluateDoctorRemediation(before, fix, after, { platform: 'darwin' }).ok, false);

  // Same path, different key: the key decides
  const keyed = evaluateDoctorRemediation(
    before,
    { ok: true, applied: [{ key: 'hook-crlf:a', kind: 'hook-crlf', targetPath: '/tmp/h.sh' }], failed: [] },
    { summary: { errors: 0, warnings: 1 }, items: [{ key: 'hook-crlf:b', kind: 'hook-crlf', path: '/tmp/h.sh' }] },
    { platform: 'linux' }
  );
  assert.equal(keyed.ok, true);
});

test('#374 review P2-20: redacts Windows profile directory names that contain spaces', () => {
  assert.equal(redactText('C:\\Users\\Sample Name\\file'), 'C:\\Users\\<user>\\file');
  assert.equal(redactText('at D:/Users/Sample Name/proj/x.js:1'), 'at D:/Users/<user>/proj/x.js:1');
  assert.equal(redactText('dir C:\\Users\\charlie and more'), 'dir C:\\Users\\<user> and more');
  assert.doesNotMatch(redactText('"C:\\Users\\Mary Ann Smith\\AppData\\Local\\x"'), /Mary|Ann|Smith/);
});

test('#374 review P2-21: issue lookup requests body and search, and signatures are target-specific', async () => {
  assert.ok(buildIssueListArgs().join(' ').includes('--json number,title,url,labels,body'));

  const seen = [];
  const fetched = await fetchOpenGitHubIssues(new Set(), null, {
    resolveGh: () => '/opt/trusted/gh',
    spawnCapture: async (cmd, args) => {
      seen.push(args);
      const searched = args.includes('--search');
      return { ok: true, exitCode: 0, stderr: '', stdout: JSON.stringify(searched ? [{ number: 2, title: 'b', body: '' }, { number: 9, title: 'old', body: '[live-e2e:X:codex]' }] : [{ number: 1, title: 'a', body: '' }, { number: 2, title: 'b', body: '' }]) };
    },
  });
  assert.equal(fetched.ok, true);
  assert.deepEqual(fetched.issues.map((i) => i.number), [1, 2, 9]);
  assert.equal(seen.length, 2);
  assert.ok(seen.some((a) => a.includes('--search')));
  const searchDown = await fetchOpenGitHubIssues(new Set(), null, {
    resolveGh: () => '/opt/trusted/gh',
    spawnCapture: async (cmd, args) => (args.includes('--search') ? { ok: false, exitCode: 1, stderr: 'rate limited', stdout: '' } : { ok: true, exitCode: 0, stderr: '', stdout: '[]' }),
  });
  assert.equal(searchDown.ok, false, 'a failed search must not look like "no duplicates"');

  const mk = (target) => ({
    id: `silent-update-no-advance:${target}`,
    flow: 'harness-update',
    severity: 'high',
    code: 'SILENT_UPDATE_NO_ADVANCE',
    target,
    title: `Silent update failure: hm update ${target} exited 0 but version stayed at v1.0.0`,
    detail: 'd',
  });
  assert.equal(buildFindingSignature(mk('codex')), '[live-e2e:SILENT_UPDATE_NO_ADVANCE:codex]');
  assert.notEqual(buildFindingSignature(mk('codex')), buildFindingSignature(mk('claude')));

  const claudeIssue = { number: 7, title: mk('claude').title, body: `Signature: \`${buildFindingSignature(mk('claude'))}\`` };
  const plan = planBugFilings([mk('codex'), mk('claude')], [claudeIssue], { bugReportEnabled: true });
  assert.equal(plan.toFile.length, 1, 'codex must not deduplicate against the claude issue');
  assert.equal(plan.toFile[0].signature, '[live-e2e:SILENT_UPDATE_NO_ADVANCE:codex]');
  assert.equal(plan.duplicates.length, 1);
  assert.equal(plan.duplicates[0].duplicateOf.number, 7);
  assert.ok(plan.toFile[0].body.includes('[live-e2e:SILENT_UPDATE_NO_ADVANCE:codex]'));
});

// ═════════════════════════════════════════════════════════════════════════════
// Codex review round 2 regression tests (P1 1-7, P2 8-15)
// ═════════════════════════════════════════════════════════════════════════════

test('#374 R2 P1-1: sandbox pins the npm prefix and checks the destination of the actual update command', () => {
  const tmp = makeTempDir('hm-live-r2-1-');
  const prevUpper = process.env.NPM_CONFIG_PREFIX;
  process.env.NPM_CONFIG_PREFIX = path.join(tmp, 'host-prefix');
  try {
    const sb = createSandboxFixture(path.join(tmp, 'sb'));
    const prefixKeys = Object.keys(sb.env).filter((k) => /^npm_config_prefix$/i.test(k));
    assert.deepEqual(prefixKeys, ['npm_config_prefix'], 'host NPM_CONFIG_PREFIX must be stripped');
    assert.ok(isPathInsideSandbox(sb.env.npm_config_prefix, sb.root));
    assert.ok(isPathInsideSandbox(sb.env.npm_config_userconfig, sb.root));

    const exe = path.join(sb.binDir, 'codex');
    fs.writeFileSync(exe, '#!/bin/sh\n');
    const base = { activePath: exe, activeDir: sb.binDir, commands: ['codex'] };
    const npmGlobal = { cmd: 'npm', args: ['install', '-g', '@openai/codex@latest'] };
    assert.equal(isHarnessUpdateConfinedToSandbox({ ...base, updateAction: npmGlobal }, sb.root, { env: sb.env }).ok, true);
    // Same harness, but npm would write to a host prefix
    const hostEnv = { ...sb.env, npm_config_prefix: path.join(tmp, 'host-prefix') };
    assert.equal(isHarnessUpdateConfinedToSandbox({ ...base, updateAction: npmGlobal }, sb.root, { env: hostEnv }).ok, false);
    // Prefix not pinned, or pinned twice with different case
    assert.equal(isHarnessUpdateConfinedToSandbox({ ...base, updateAction: npmGlobal }, sb.root, { env: {} }).ok, false);
    assert.equal(classifyUpdateDestination({ ...base, updateAction: npmGlobal }, { ...sb.env, NPM_CONFIG_PREFIX: '/usr/local' }).kind, 'unverifiable');
    // Shell-wrapped, explicit --prefix, and other package managers cannot be verified
    for (const action of [
      { cmd: 'bash', args: ['-lc', 'curl https://example.invalid/install.sh | bash'] },
      { cmd: 'npm', args: ['install', '-g', '--prefix', '/usr/local', 'x'] },
      { cmd: 'brew', args: ['upgrade', 'codex'] },
      { cmd: 'codex', args: ['update'], cwd: tmp },
    ]) {
      assert.equal(isHarnessUpdateConfinedToSandbox({ ...base, updateAction: action }, sb.root, { env: sb.env }).ok, false, JSON.stringify(action));
    }
    assert.equal(isHarnessUpdateConfinedToSandbox({ ...base, updateAction: { cmd: 'codex', args: ['update'] } }, sb.root, { env: sb.env }).ok, false, 'self-update destination is unverifiable');
  } finally {
    if (prevUpper === undefined) delete process.env.NPM_CONFIG_PREFIX;
    else process.env.NPM_CONFIG_PREFIX = prevUpper;
    rmTemp(tmp);
  }
});

test('#374 R2 P1-2: sandbox containment keeps path case on macOS and Linux', { skip: process.platform === 'win32' }, () => {
  const tmp = makeTempDir('hm-live-r2-2-');
  try {
    // Neither path exists, so both are compared lexically below the same physical parent
    assert.equal(isPathInsideSandbox(path.join(tmp, 'missing', 'root', 'x'), path.join(tmp, 'missing', 'Root')), false);
    assert.equal(isPathInsideSandbox(path.join(tmp, 'missing', 'Root', 'x'), path.join(tmp, 'missing', 'Root')), true);
  } finally {
    rmTemp(tmp);
  }
});

test('#374 R2 P1-3: --sandbox never runs the kind-only `hm doctor --fix --yes` rescan', async () => {
  const tmp = makeTempDir('hm-live-r2-3-');
  try {
    const fixed = path.join(tmp, 'sb');
    const sandboxRoot = createSandboxFixture(fixed).root;
    const runner = makeFullMockRunner({
      handler: (args) => {
        if (args[0] !== 'doctor' || !args.includes('--fix')) return null;
        const inside = path.join(sandboxRoot, 'home', '.claude', 'hooks', 'a.sh');
        if (args.includes('--dry-run')) return okJson({ ok: true, summary: { planned: 1 }, planned: [{ kind: 'hook-crlf', targetPath: inside }] });
        throw new Error('hm doctor --fix --yes must never run in --sandbox');
      },
    });
    // The planned target has no matching Doctor diagnostic item, so it cannot be bound: nothing is applied
    const report2 = await runLiveMutateSuite(parseCliArgs(['--sandbox', '--sandbox-dir', fixed, '--live-mutate', '--skip-updates']), { installSignals: false, hmRunner: runner });
    const flow4 = report2.flows.find((f) => f.id === 'flow-4-doctor-safe-fix');
    assert.equal(flow4.status, 'skip');
    assert.equal(flow4.mutated, false);
    assert.equal(flow4.checks.find((c) => c.name === 'doctor-plan-bound-to-checked-items').ok, false);
    assert.equal(lines(runner).some((l) => l.startsWith('doctor --fix') && l.includes('--yes')), false);
  } finally {
    rmTemp(tmp);
  }
});

test('#374 R2 P1-4: spawnCapture never hangs on a descendant that holds the pipes after the leader exits', { skip: process.platform === 'win32' }, async (t) => {
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const drained = await spawnCapture(process.execPath, ['-e', spawnSleeperAndExit], {
    env: withoutV8Coverage(),
    timeoutMs: 20_000,
    pipeDrainMs: 300,
  });
  assert.equal(drained.pipesAbandoned, true);
  assert.equal(drained.exitCode, 0);
  // R3 P2-7: the capture is incomplete, so it is not a success, and the owned group is killed
  assert.equal(drained.incompleteCapture, true);
  assert.equal(drained.ok, false);
  assert.ok(drained.durationMs < 5_000, `took ${drained.durationMs}ms`);
  const orphan = Number(drained.stdout.trim());
  assert.ok(orphan > 0);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(alive(orphan), false, 'descendant that held the pipes must be killed before the pipes are abandoned');

  // Timeout arrives AFTER the leader exited: the owned group is still signalled
  const timed = await captureTimeoutWithDescendant(t, {
    waitForExit: true,
    timeoutMs: 600,
    pipeDrainMs: 15_000,
  });
  assert.equal(timed.timedOut, true);
  assert.equal(timed.ok, false);
  assert.ok(timed.durationMs < 5_000, `took ${timed.durationMs}ms`);
  const child = Number(timed.stdout.trim());
  assert.ok(child > 0);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(alive(child), false, 'lingering descendant must be killed on timeout');
});

test('#374 R2 P1-5: WSL commands use the trusted absolute wsl.exe on Windows and refuse when it is missing', async () => {
  const trusted = 'C:\\Windows\\System32\\wsl.exe';
  const spec = buildWslCommandArgs('Ubuntu', ['status'], 'hm', { isWin: true, resolveWslExe: () => trusted });
  assert.equal(spec.command, trusted);
  assert.throws(() => buildWslCommandArgs('Ubuntu', ['status'], 'hm', { isWin: true, resolveWslExe: () => null }), /Trusted wsl\.exe not found/);
  assert.throws(() => buildWslCommandArgs('Ubuntu', ['status'], 'hm', { isWin: true, resolveWslExe: () => 'wsl.exe' }), /Trusted wsl\.exe not found/);

  // R3 P1-5: the root comes only from the kernel `\\SystemRoot` link; SystemRoot/WINDIR env values are never used
  const fakeFs = (present, kernelRoot = 'C:\\Windows') => ({
    statSync: (p) => (present.includes(p) ? { isFile: () => true } : (() => { throw new Error('ENOENT'); })()),
    realpathSync: (p) => {
      if (p === '\\\\?\\GLOBALROOT\\SystemRoot' && kernelRoot) return kernelRoot;
      throw new Error('ENOENT');
    },
  });
  assert.equal(resolveTrustedWslExe({ fs: fakeFs([trusted]) }), trusted);
  assert.equal(resolveTrustedWslExe({ fs: fakeFs(['C:\\Windows\\Sysnative\\wsl.exe']) }), 'C:\\Windows\\Sysnative\\wsl.exe');
  assert.equal(resolveTrustedWslExe({ fs: fakeFs([]) }), null);
  assert.equal(resolveTrustedWslExe({ fs: fakeFs(['D:\\Windows\\System32\\wsl.exe'], 'D:\\Windows') }), 'D:\\Windows\\System32\\wsl.exe');
  // A spoofed env root with a planted wsl.exe is ignored
  const evil = 'D:\\Evil\\System32\\wsl.exe';
  assert.equal(resolveTrustedWslExe({ env: { SystemRoot: 'D:\\Evil', WINDIR: 'D:\\Evil' }, fs: fakeFs([evil, trusted]) }), trusted);
  // No authoritative root: refuse, with no SystemRoot/WINDIR or C:\\Windows fallback
  assert.equal(resolveTrustedWslExe({ env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows' }, fs: fakeFs([trusted], null) }), null);
  assert.equal(resolveTrustedWslExe({ fs: fakeFs([trusted]), resolveSystemRoot: () => 'relative\\dir' }), null);
});

test('#374 R2 P1-6: every gh call uses the trusted executable and nothing runs when none is found', async () => {
  const ghPath = path.resolve(path.sep, 'opt', 'trusted', 'gh');
  const cmds = [];
  const run = async (cmd, args) => {
    cmds.push(cmd);
    return { ok: true, exitCode: 0, stderr: '', stdout: args.includes('create') ? 'https://example.invalid/issues/1\n' : '[]' };
  };
  const ok = await fetchOpenGitHubIssues(new Set(), null, { resolveGh: () => ghPath, spawnCapture: run });
  assert.equal(ok.ok, true);
  const filed = await fileGitHubBugDraft({ title: 't', body: 'b' }, new Set(), null, { resolveGh: () => ghPath, spawnCapture: run });
  assert.equal(filed.ok, true);
  assert.deepEqual(cmds, [ghPath, ghPath, ghPath]);

  cmds.length = 0;
  for (const resolveGh of [() => null, () => 'gh', () => { throw new Error('boom'); }]) {
    const missing = await fetchOpenGitHubIssues(new Set(), null, { resolveGh, spawnCapture: run });
    assert.deepEqual([missing.ok, missing.ghUnavailable], [false, true]);
    const notFiled = await fileGitHubBugDraft({ title: 't', body: 'b' }, new Set(), null, { resolveGh, spawnCapture: run });
    assert.deepEqual([notFiled.ok, notFiled.ghUnavailable], [false, true]);
  }
  assert.deepEqual(cmds, [], 'no gh command may run without a trusted executable');

  // --dry-run --file-bugs: a failed lookup files nothing and is reported
  const runner = makeFullMockRunner();
  let fileCalls = 0;
  const report = await runLiveMutateSuite(parseCliArgs(['--dry-run', '--file-bugs']), {
    installSignals: false,
    hmRunner: runner,
    fetchOpenIssues: () => fetchOpenGitHubIssues(new Set(), null, { resolveGh: () => null, spawnCapture: run }),
    fileBugDraft: async () => {
      fileCalls += 1;
      return { ok: true, url: 'x' };
    },
  });
  assert.equal(report.bugFiling.ghUnavailable, true);
  assert.match(report.bugFiling.issueLookupWarning, /No trusted GitHub CLI/);
  assert.equal(fileCalls, 0);
});

test('#374 R2 P1-7: a lower post-update version is rejected even when the harness was not outdated', () => {
  const run = { exitCode: 0, stdout: '', stderr: '' };
  const down = analyzeUpdateOutcome({
    targetId: 'codex',
    beforeEntry: { installedVersion: '1.2.0', latestVersion: '1.2.0', updateStatus: 'current' },
    updateRun: run,
    afterEntry: { installed: true, installedVersion: '1.1.0' },
    liveProbe: { ok: true, version: '1.1.0' },
  });
  assert.equal(down.wasOutdated, false);
  assert.equal(down.downgraded, true);
  assert.equal(down.ok, false);
  assert.ok(down.findings.some((f) => f.code === 'UPDATE_DOWNGRADED'));
  // Status still reports the old version but the real binary is lower
  const probeDown = analyzeUpdateOutcome({
    targetId: 'codex',
    beforeEntry: { installedVersion: '1.2.0', latestVersion: '1.2.0', updateStatus: 'current' },
    updateRun: run,
    afterEntry: { installed: true, installedVersion: '1.2.0' },
    liveProbe: { ok: true, version: '1.0.0' },
  });
  assert.ok(probeDown.findings.some((f) => f.code === 'UPDATE_DOWNGRADED'));
  const same = analyzeUpdateOutcome({
    targetId: 'codex',
    beforeEntry: { installedVersion: '1.2.0', latestVersion: '1.2.0', updateStatus: 'current' },
    updateRun: run,
    afterEntry: { installed: true, installedVersion: '1.2.0' },
    liveProbe: { ok: true, version: '1.2.0' },
  });
  assert.deepEqual([same.ok, same.downgraded], [true, false]);
});

test('#374 R2 P2-8: --dry-run never creates or seeds anything inside a user-provided --sandbox-dir', () => {
  const tmp = makeTempDir('hm-live-r2-8-');
  try {
    const missing = path.join(tmp, 'not-created');
    const empty = path.join(tmp, 'empty');
    fs.mkdirSync(empty);
    const seeded = path.join(tmp, 'seeded');
    fs.mkdirSync(path.join(seeded, 'hm-config'), { recursive: true });
    fs.writeFileSync(path.join(seeded, 'hm-config', 'config.json'), JSON.stringify({ density: 'compact', bugReportEnabled: false }));

    const preview = createSandboxFixture(seeded, { preview: true });
    try {
      assert.equal(preview.preview, true);
      assert.equal(isPathInsideSandbox(preview.root, seeded), false, 'preview fixture must live outside the user directory');
      assert.equal(JSON.parse(fs.readFileSync(path.join(preview.hmConfigDir, 'config.json'), 'utf8')).density, 'compact');
      assert.deepEqual(fs.readdirSync(seeded), ['hm-config']);
    } finally {
      preview.cleanup();
    }
    assert.equal(fs.existsSync(preview.root), false, 'preview copy is disposable');

    for (const dir of [missing, empty]) {
      const res = runScript(['--sandbox', '--sandbox-dir', dir, '--dry-run', '--json']);
      assert.equal(res.status, 0, `stderr: ${res.stderr}\nstdout: ${res.stdout}`);
      const report = JSON.parse(res.stdout);
      // R3 P2-13: report paths are redacted (temp can be under the user profile); check cleanup on the real path
      assert.equal(report.target.sandboxPreviewOf, redactText(dir));
      const previewName = String(report.target.sandboxRoot).split(/[\\/]/).pop();
      assert.match(previewName, /^hm-live-mutate-preview-/);
      assert.equal(fs.existsSync(path.join(fs.realpathSync.native(os.tmpdir()), previewName)), false);
    }
    assert.equal(fs.existsSync(missing), false, 'a missing --sandbox-dir must not be created in --dry-run');
    assert.deepEqual(fs.readdirSync(empty), [], 'an existing --sandbox-dir must not be seeded in --dry-run');
  } finally {
    rmTemp(tmp);
  }
});

test('#374 R2 P2-9: a failed post-update status scan is not reported as a broken binary', async () => {
  const before = { installedVersion: '1.0.0', latestVersion: '1.2.0', updateStatus: 'outdated' };
  const run = { exitCode: 0, stdout: '', stderr: '' };
  const scanDown = analyzeUpdateOutcome({
    targetId: 'codex',
    beforeEntry: before,
    updateRun: run,
    afterEntry: null,
    liveProbe: { ok: true, version: '1.2.0' },
    statusScan: { ok: false, timedOut: true, exitCode: null },
  });
  const codes = scanDown.findings.map((f) => f.code);
  assert.deepEqual(codes, ['UPDATE_STATUS_SCAN_FAILED']);
  assert.equal(scanDown.ok, false);
  // Scan succeeded and the harness is gone: that IS a broken binary
  const gone = analyzeUpdateOutcome({ targetId: 'codex', beforeEntry: before, updateRun: run, afterEntry: null, statusScan: { ok: true } });
  assert.ok(gone.findings.some((f) => f.code === 'UPDATE_BROKE_BINARY'));
  assert.equal(gone.findings.some((f) => f.code === 'UPDATE_STATUS_SCAN_FAILED'), false);

  // Suite: status scan times out after the update
  let updated = false;
  const runner = makeFullMockRunner({
    harnesses: [{ id: 'codex', installed: true, installedVersion: '1.0.0', latestVersion: '1.2.0', updateStatus: 'outdated', activePath: '/opt/codex/bin/codex', updateAction: { cmd: 'npm', args: [] } }],
    handler: (args) => {
      if (args[0] === 'update') {
        updated = true;
        return { ok: true, exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
      }
      if (args[0] === 'status' && updated) return { ok: false, exitCode: null, stdout: '', stderr: '', timedOut: true, durationMs: 1 };
      return null;
    },
  });
  const report = await runLiveMutateSuite(parseCliArgs(['--live-mutate']), { installSignals: false, hmRunner: runner });
  const flow5 = report.flows.find((f) => f.id === 'flow-5-harness-update');
  assert.equal(flow5.status, 'fail');
  assert.deepEqual(flow5.findings.map((f) => f.code), ['UPDATE_STATUS_SCAN_FAILED']);
});

test('#374 R2 P2-10: Windows .ps1 shims run through a trusted PowerShell with -File', () => {
  const base = { isWin: true, resolveWindowsNpmNodeShim: () => null, resolveWindowsCmdExe: () => 'C:\\Windows\\System32\\cmd.exe' };
  const shim = 'C:\\npm\\tool.ps1';
  const resolveBoth = (cmd) => (cmd === 'pwsh' ? { path: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', isBatch: false } : { path: shim, isBatch: false });
  const viaPwsh = buildLocalSpawnSpec('tool', ['--version'], { ...base, resolveWindowsCommand: resolveBoth });
  assert.deepEqual(viaPwsh, {
    ok: true,
    command: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', shim, '--version'],
  });
  const noPwsh = (cmd) => (cmd === 'pwsh' ? { path: null, isBatch: false, blockedCwdShadow: true } : { path: shim, isBatch: false });
  const ps51 = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const viaPs51 = buildLocalSpawnSpec('tool', ['--version'], { ...base, resolveWindowsCommand: noPwsh, resolveWindowsPowerShellExe: () => ps51 });
  assert.equal(viaPs51.command, ps51);
  assert.equal(viaPs51.args[3], '-File');
  const none = buildLocalSpawnSpec('tool', ['--version'], { ...base, resolveWindowsCommand: noPwsh, resolveWindowsPowerShellExe: () => null });
  assert.equal(none.ok, false);
});

test('#374 R2 P2-11: restoreRemoteSessionSafe sends Escape only while a modal is open', async () => {
  const run = async (modals) => {
    const sent = [];
    const stack = [...modals];
    const res = await restoreRemoteSessionSafe({}, 100, {
      callRemote: async (_t, method, params) => {
        if (method === 'state') return { activeTab: 'installed', activeModal: stack[stack.length - 1] ?? null };
        sent.push(method === 'key' ? `key:${params.key}` : `action:${params.action}`);
        if (method === 'key' && params.key === 'escape') stack.pop();
        return {};
      },
    });
    return { sent, res };
  };
  const none = await run([]);
  assert.deepEqual(none.sent, ['action:tab']);
  assert.equal(none.res.restored, true);
  const one = await run(['help']);
  assert.deepEqual(one.sent, ['key:escape', 'action:tab']);
  const two = await run(['settings', 'theme']);
  assert.deepEqual(two.sent, ['key:escape', 'key:escape', 'action:tab']);
  assert.equal(two.res.restored, true);
});

test('#374 R2 P2-12: theme check reads the active palette and needs the opened modal to be `theme`', async () => {
  const frame = (fg) => `\x1b[38;2;${fg}m title \x1b[0m\x1b[48;5;236m body \x1b[1m bold`;
  assert.equal(themePaletteSignature(frame('1;2;3')), themePaletteSignature(frame('1;2;3')));
  assert.notEqual(themePaletteSignature(frame('1;2;3')), themePaletteSignature(frame('9;9;9')));
  assert.equal(themePaletteSignature('plain text \x1b[1mbold\x1b[0m'), null);

  // A session that opens a different modal for the theme request fails the check
  let remote = null;
  remote = await startFakeRemote({
    beforeRespond: ({ method, body }) => {
      if (method === 'action' && body.action === 'open-modal' && body.value === 'theme') remote.tui.activeModal = 'help';
    },
  });
  try {
    const report = await runLiveMutateSuite(parseCliArgs(['--url', remote.url, '--live-mutate']), { installSignals: false });
    const flow = report.flows[0];
    assert.equal(flow.checks.find((c) => c.name === 'remote-theme-modal-is-theme').ok, false);
    assert.ok(report.findings.some((f) => f.code === 'REMOTE_THEME_REVERT_FAILED'));
    assert.equal(remote.interactive().some((r) => r.body.key === 'down'), false, 'no preview key without the theme modal');
  } finally {
    await remote.close();
  }
});

test('#374 R2 P2-13: identical code:target findings in one run give one draft with combined details', () => {
  const mk = (n, severity = 'medium') => ({
    id: `update-silent-advisory:codex:${n}`,
    flow: 'harness-update',
    severity,
    code: 'UPDATE_SILENT_ADVISORY',
    target: 'codex',
    title: 'Silent advisory during hm update codex',
    detail: `advisory detail ${n}`,
  });
  const plan = planBugFilings([mk(1), mk(2, 'high'), mk(1), { ...mk(3), target: 'gemini' }], [], { bugReportEnabled: true });
  assert.equal(plan.totalFindings, 4);
  assert.equal(plan.uniqueFindings, 2);
  assert.equal(plan.drafts.length, 2);
  assert.equal(plan.toFile.length, 2);
  const codex = plan.drafts.find((d) => d.signature.includes('codex'));
  assert.equal(codex.severity, 'high');
  assert.deepEqual(codex.findingIds, ['update-silent-advisory:codex:1', 'update-silent-advisory:codex:2']);
  assert.match(codex.body, /advisory detail 1\n\nadvisory detail 2/);
  assert.equal(codex.body.match(/advisory detail 1/g).length, 1);

  const dup = planBugFilings([mk(1), mk(2)], [{ number: 7, title: 'x', body: codex.signature }], { bugReportEnabled: true });
  assert.equal(dup.duplicates.length, 1);
  assert.equal(dup.toFile.length, 0);
});

test('#374 R2 P2-14: issue drafts use the target privacy-filtered environment and omit arch when system info is not shared', async () => {
  const finding = { id: 'x', flow: 'f', severity: 'high', code: 'X', target: 't', title: 'T', detail: 'D' };
  const envLine = (meta) => planBugFilings([finding], [], { targetMeta: { mode: 'wsl', hmVersion: 'hm v1', ...meta } }).drafts[0].body.match(/\*\*Environment:\*\* (.*)/)[1];
  assert.equal(envLine({ platform: 'linux', arch: 'riscv64', shareSystemInfo: true }), '`wsl` (linux/riscv64, hm hm v1)');
  assert.equal(envLine({ platform: 'linux', arch: 'riscv64', shareSystemInfo: false }), '`wsl` (linux, hm hm v1)');
  assert.equal(envLine({ platform: 'linux', arch: null, shareSystemInfo: true }), '`wsl` (linux, hm hm v1)');
  assert.equal(envLine({}), '`wsl` (unknown, hm hm v1)', 'never falls back to the runner process platform or arch');

  // Suite: the target opted out of system info
  const runner = makeFullMockRunner({
    handler: (args) => {
      if (args.slice(0, 2).join(' ') !== 'bug-report --json') return null;
      return okJson({
        diagnostics: {
          config: { density: 'unrecognized', theme: 'copper-slate', bugReportEnabled: true },
          environment: { platform: 'plan9', arch: null, systemInfoOptedOut: true },
          harnesses: { installed: 0, items: [] },
          doctor: { summary: { errors: 0, warnings: 0, info: 0 } },
        },
      });
    },
  });
  const report = await runLiveMutateSuite(parseCliArgs(['--live-mutate', '--skip-updates']), {
    installSignals: false,
    hmRunner: runner,
    fetchOpenIssues: async () => ({ ok: true, issues: [] }),
  });
  assert.deepEqual(report.baseline.environment, { platform: 'plan9', arch: null, shareSystemInfo: false });
  if (report.bugFiling?.drafts?.length) {
    for (const d of report.bugFiling.drafts) {
      assert.match(d.body, /\(plan9, hm /);
      assert.equal(d.body.includes(process.arch), false);
    }
  }
});

test('#374 R2 P2-15: sandbox fixture works in a directory whose name contains a space', () => {
  const tmp = makeTempDir('hm-live-r2-15-');
  try {
    const sb = createSandboxFixture(path.join(tmp, 'sandbox with space'));
    assert.match(sb.root, / with space$/);
    const res = runScript(['--sandbox', '--sandbox-dir', sb.root, '--dry-run', '--json']);
    assert.equal(res.status, 0, `stderr: ${res.stderr}\nstdout: ${res.stdout}`);
    assert.equal(JSON.parse(res.stdout).ok, true);
  } finally {
    rmTemp(tmp);
  }
});

// ── R3 review regressions ────────────────────────────────────────────────────
test('#374 R3 P1-2: the sandbox update runs the exact checked sandbox-local command, never `hm update`', async () => {
  const tmp = makeTempDir('hm-live-r3-2-');
  try {
    const fixed = path.join(tmp, 'sb');
    const sb = createSandboxFixture(fixed);
    const exe = path.join(sb.binDir, 'tool');
    fs.writeFileSync(exe, '#!/bin/sh\n', { mode: 0o755 });
    const harness = { id: 'tool', installed: true, installedVersion: '1.0.0', latestVersion: '1.2.0', updateStatus: 'outdated', activePath: exe, activeDir: sb.binDir, commands: ['tool'], updateAction: { cmd: 'npm', args: ['install', '-g', 'tool@latest'] } };
    const nodeDir = path.join(tmp, 'node-dir');
    fs.mkdirSync(nodeDir);
    const npmCli = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    fs.mkdirSync(path.dirname(npmCli), { recursive: true });
    fs.writeFileSync(npmCli, '');
    const fakeNode = { execPath: path.join(nodeDir, 'node') };

    const spec = buildSandboxUpdateCommand(harness, sb, fakeNode);
    assert.equal(spec.ok, true, spec.reason);
    // R6: the npm CLI script runs with the running Node binary, never through `#!/usr/bin/env node`
    assert.equal(spec.command, fakeNode.execPath);
    assert.deepEqual(spec.args, [npmCli, 'install', '-g', 'tool@latest', '--ignore-scripts']);
    assert.ok(isPathInsideSandbox(spec.cwd, sb.root));
    assert.ok(isPathInsideSandbox(spec.env.npm_config_prefix, sb.root));
    // PATH holds only the Node directory and the fixture bin directory; Node is first, so a fixture `node` cannot replace it
    assert.deepEqual(spec.env.PATH.split(path.delimiter), [nodeDir, sb.binDir]);
    assert.deepEqual(Object.keys(spec.env).filter((k) => k.toLowerCase() === 'path'), ['PATH']);

    // Refused: executable outside the fixture, working directory outside, npm not beside Node, self-update
    const outside = path.join(tmp, 'host-bin');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'tool'), '#!/bin/sh\n');
    assert.equal(buildSandboxUpdateCommand({ ...harness, activePath: path.join(outside, 'tool'), activeDir: outside }, sb, fakeNode).ok, false);
    assert.equal(buildSandboxUpdateCommand({ ...harness, updateAction: { ...harness.updateAction, cwd: tmp } }, sb, fakeNode).ok, false);
    const noNpm = buildSandboxUpdateCommand(harness, sb, { execPath: path.join(outside, 'node') });
    assert.equal(noNpm.ok, false);
    assert.match(noNpm.reason, /refusing a host PATH lookup/);
    // A launcher inside the fixture can delegate to a host installation: self-updates never run
    const selfUpdate = buildSandboxUpdateCommand({ ...harness, updateAction: { cmd: 'tool', args: ['update'] } }, sb, fakeNode);
    assert.equal(selfUpdate.ok, false);
    assert.match(selfUpdate.reason, /self-update destination cannot be verified/);

    // Suite: the bound command runs through `runDirect`; `hm update` never runs
    const realSpec = buildSandboxUpdateCommand(harness, sb);
    if (realSpec.ok) {
      assert.match(realSpec.args[0], /npm-cli\.js$/);
      const direct = [];
      const runner = makeFullMockRunner({ harnesses: [harness] });
      runner.runDirect = async (command, args, runOpts) => {
        direct.push({ command, args, cwd: runOpts.cwd, pathEnv: runOpts.env.PATH });
        runner.state.harnesses = [{ ...harness, installedVersion: '1.2.0', updateStatus: 'current' }];
        return { ok: true, exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
      };
      const report = await runLiveMutateSuite(parseCliArgs(['--sandbox', '--sandbox-dir', fixed, '--live-mutate']), { installSignals: false, hmRunner: runner });
      const flow5 = report.flows.find((f) => f.id === 'flow-5-harness-update');
      assert.equal(flow5.status, 'pass', JSON.stringify(flow5));
      assert.equal(lines(runner).some((l) => l.startsWith('update ')), false, '`hm update` must not run in --sandbox');
      assert.deepEqual(direct, [{ command: process.execPath, args: realSpec.args, cwd: sb.workDir, pathEnv: [path.dirname(process.execPath), sb.binDir].join(path.delimiter) }]);
      assert.equal(flow5.checks.find((c) => c.name === 'update-bound-to-sandbox-command').ok, true);
    }

    // A runner that cannot run a bound command never falls back to `hm update`
    const noDirect = makeFullMockRunner({ harnesses: [harness] });
    const skipped = await runLiveMutateSuite(parseCliArgs(['--sandbox', '--sandbox-dir', fixed, '--live-mutate']), { installSignals: false, hmRunner: noDirect });
    assert.equal(skipped.flows.find((f) => f.id === 'flow-5-harness-update').status, 'skip');
    assert.equal(lines(noDirect).some((l) => l.startsWith('update ')), false);
  } finally {
    rmTemp(tmp);
  }
});

test('#374 R3 P1-3: sandbox Doctor fixes are applied in-process only to the checked plan items inside the fixture', async () => {
  const tmp = makeTempDir('hm-live-r3-3-');
  try {
    const sb = createSandboxFixture(path.join(tmp, 'sb'));
    const hooksDir = path.join(sb.homeDir, '.claude', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const inside = path.join(hooksDir, 'a.sh');
    const other = path.join(hooksDir, 'b.sh');
    const hostFile = path.join(tmp, 'host-hook.sh');
    const crlf = '#!/bin/sh\r\necho hi\r\n';
    for (const f of [inside, other, hostFile]) fs.writeFileSync(f, crlf, { mode: 0o755 });
    const item = (p) => ({ key: `hook-crlf:${p}`, kind: 'hook-crlf', severity: 'warn', title: 'CRLF shebang', path: p });

    // The Doctor scan also lists an unchecked fixture hook and a host hook: only the checked one is fixed
    const res = await applySandboxBoundDoctorFixes({
      items: [item(hostFile), item(other), item(inside)],
      plannedFixes: [{ kind: 'hook-crlf', targetPath: inside }],
      sandbox: sb,
    });
    assert.equal(res.bound, true, res.reason);
    assert.equal(res.data.ok, true, JSON.stringify(res.data));
    assert.deepEqual(res.data.applied.map((r) => fs.realpathSync.native(r.targetPath)), [fs.realpathSync.native(inside)]);
    assert.equal(fs.readFileSync(inside, 'utf8'), '#!/bin/sh\necho hi\n');
    assert.equal(fs.readFileSync(other, 'utf8'), crlf, 'an unchecked fixture file must not change');
    assert.equal(fs.readFileSync(hostFile, 'utf8'), crlf, 'a host file must not change');
    assert.ok(fs.readdirSync(path.join(sb.hmBackupDir, 'snapshots')).length > 0, 'the pre-mutation backup stays inside the fixture');

    // A checked target with no matching diagnostic item, or a target outside the fixture: nothing is applied
    const calls = [];
    const spyDeps = { planDoctorFixes: async () => (calls.push('plan'), { tier1: [] }), applyDoctorFix: async () => (calls.push('apply'), {}) };
    const noItem = await applySandboxBoundDoctorFixes({ items: [item(hostFile)], plannedFixes: [{ kind: 'hook-crlf', targetPath: other }], sandbox: sb, deps: spyDeps });
    assert.equal(noItem.bound, false);
    const outsidePlan = await applySandboxBoundDoctorFixes({ items: [item(hostFile)], plannedFixes: [{ kind: 'hook-crlf', targetPath: hostFile }], sandbox: sb, deps: spyDeps });
    assert.equal(outsidePlan.bound, false);
    const wrongKind = await applySandboxBoundDoctorFixes({ items: [item(other)], plannedFixes: [{ kind: 'stale-lock', targetPath: other }], sandbox: sb, deps: spyDeps });
    assert.equal(wrongKind.bound, false);
    assert.equal(calls.includes('apply'), false);

    // The in-process plan points at a different file than the checked one: refused before any apply
    const drift = await applySandboxBoundDoctorFixes({
      items: [item(other)],
      plannedFixes: [{ kind: 'hook-crlf', targetPath: other }],
      sandbox: sb,
      deps: { planDoctorFixes: async () => ({ tier1: [{ kind: 'hook-crlf', status: 'planned', targetPath: hostFile }] }), applyDoctorFix: spyDeps.applyDoctorFix },
    });
    assert.equal(drift.bound, false);
    assert.equal(calls.includes('apply'), false);
    assert.equal(fs.readFileSync(other, 'utf8'), crlf);
  } finally {
    rmTemp(tmp);
  }
});

test('#374 R3 P1-4: no Flow 3/4 write happens unless the safety snapshot captured every existing mutation target', async () => {
  const a = path.resolve(path.sep, 'cfg', 'config.json');
  const b = path.resolve(path.sep, 'hooks', 'a.sh');
  const file = (p) => ({ path: p, kind: 'file' });
  assert.deepEqual(verifySnapshotCoverage({ entries: [file(a), file(b)], skipped: [] }, [{ label: 'config', path: a }, { label: 'hook', path: b }]), { ok: true, checked: 2, uncaptured: [] });
  const missing = verifySnapshotCoverage({ entries: [file(a)] }, [{ label: 'hook', path: b }]);
  assert.equal(missing.ok, false);
  assert.match(missing.uncaptured[0].reason, /not in the snapshot entries/);
  // Listed in `skipped` wins, even when an entry with the same path exists
  const skippedCov = verifySnapshotCoverage({ entries: [file(a)], skipped: [{ path: a, reason: 'protected-auth' }] }, [{ label: 'config', path: a }]);
  assert.equal(skippedCov.ok, false);
  assert.match(skippedCov.uncaptured[0].reason, /protected-auth/);
  assert.equal(verifySnapshotCoverage(null, [{ label: 'config', path: a }]).ok, false);
  assert.equal(verifySnapshotCoverage({ entries: [file(a)] }, [{ label: 'config', path: null }]).ok, false, 'unknown path counts as uncaptured');
  // A symlink entry stores the link, not the content that a write changes
  const linkCov = verifySnapshotCoverage({ entries: [{ path: a, kind: 'symlink', symlinkTarget: '/home/u/.dotfiles/config.json' }] }, [{ label: 'config', path: a }]);
  assert.equal(linkCov.ok, false);
  assert.match(linkCov.uncaptured[0].reason, /symlink entry/);
  // Exact identity: POSIX case and backslashes are significant; only Windows paths on win32 fold
  for (const platform of ['linux', 'darwin']) {
    assert.equal(verifySnapshotCoverage({ entries: [file('/h/Hook.sh')] }, [{ label: 'hook', path: '/h/hook.sh' }], { platform }).ok, false, platform);
    assert.equal(verifySnapshotCoverage({ entries: [file('/h/a\\b.sh')] }, [{ label: 'hook', path: '/h/a/b.sh' }], { platform }).ok, false, platform);
  }
  assert.equal(verifySnapshotCoverage({ entries: [file('C:\\Users\\U\\Hook.sh')] }, [{ label: 'hook', path: 'c:/users/u/hook.sh' }], { platform: 'win32' }).ok, true);
  assert.notEqual(exactPathKey('/h/Hook.sh', 'darwin'), exactPathKey('/h/hook.sh', 'darwin'));

  const tmp = makeTempDir('hm-live-r3-4-');
  try {
    const configPath = path.join(tmp, 'config.json');
    const hookPath = path.join(tmp, 'hook.sh');
    fs.writeFileSync(configPath, '{}');
    fs.writeFileSync(hookPath, '#!/bin/sh\r\n');
    const run = async (snapshot) => {
      const bound = [];
      const runner = makeFullMockRunner({
        handler: (args, _o, state) => {
          const key = args.slice(0, 2).join(' ');
          if (key === 'backup show') return okJson({ ok: true, snapshot: { id: SNAP_ID, ...snapshot } });
          if (key === 'config --json') return okJson({ path: configPath, config: { density: state.density, theme: 'copper-slate', bugReportEnabled: true } });
          if (key === 'doctor --fix' && args.includes('--dry-run')) return okJson({ ok: true, summary: { planned: 1 }, planned: [{ kind: 'hook-crlf', targetPath: hookPath }] });
          if (key === 'doctor --fix') throw new Error('the kind-only `hm doctor --fix --yes` rescan must never run');
          return null;
        },
      });
      const report = await runLiveMutateSuite(parseCliArgs(['--local', '--live-mutate', '--skip-updates']), {
        installSignals: false,
        hmRunner: runner,
        applyBoundDoctorFixes: async ({ plannedFixes }) => {
          bound.push(plannedFixes.map((p) => p.targetPath));
          return { bound: true, reason: null, data: { ok: true, applied: [{ kind: 'hook-crlf', targetPath: hookPath, ok: true, status: 'applied' }], skipped: [], failed: [] } };
        },
      });
      return { runner, bound, flow3: report.flows.find((f) => f.id === 'flow-3-config-change-revert'), flow4: report.flows.find((f) => f.id === 'flow-4-doctor-safe-fix') };
    };
    const wroteConfig = (r) => lines(r).some((l) => l.startsWith('config density'));

    for (const snapshot of [
      { entries: [] },
      { entries: [file(configPath), file(hookPath)], skipped: [{ path: configPath, reason: 'read-error' }, { path: hookPath, reason: 'read-error' }] },
      { entries: [{ path: configPath, kind: 'symlink' }, { path: hookPath, kind: 'symlink' }] },
    ]) {
      const res = await run(snapshot);
      for (const flow of [res.flow3, res.flow4]) {
        assert.equal(flow.status, 'fail');
        assert.equal(flow.mutated, false);
        assert.ok(flow.findings.some((f) => f.code === 'SNAPSHOT_TARGET_UNCAPTURED'));
      }
      assert.equal(wroteConfig(res.runner), false, 'config must not be written');
      assert.deepEqual(res.bound, [], 'Doctor fix must not be applied');
    }

    const covered = await run({ entries: [file(configPath), file(hookPath)], skipped: [] });
    assert.equal(covered.flow3.status, 'pass', JSON.stringify(covered.flow3.findings));
    assert.equal(covered.flow3.checks.find((c) => c.name === 'config-target-captured-by-safety-snapshot').ok, true);
    assert.equal(covered.flow4.checks.find((c) => c.name === 'doctor-targets-captured-by-safety-snapshot').ok, true);
    assert.equal(wroteConfig(covered.runner), true);
    // Local runs apply ONLY the checked targets, in-process; the CLI rescan never runs
    assert.deepEqual(covered.bound, [[hookPath]]);
    assert.equal(covered.flow4.mutated, true);
  } finally {
    rmTemp(tmp);
  }
});

test('#374 R4: local Doctor fixes bind to the checked targets; a hook that appears after the check is not changed', async () => {
  const tmp = makeTempDir('hm-live-r4-doc-');
  try {
    const checkedHook = path.join(tmp, 'checked.sh');
    const lateHook = path.join(tmp, 'late.sh');
    const crlf = '#!/bin/sh\r\necho hi\r\n';
    for (const f of [checkedHook, lateHook]) fs.writeFileSync(f, crlf, { mode: 0o755 });
    const item = (p) => ({ key: `hook-crlf:${p}`, kind: 'hook-crlf', severity: 'warn', title: 'CRLF shebang', path: p });
    const backups = [];
    const res = await applyBoundDoctorFixes({
      items: [item(checkedHook), item(lateHook)],
      plannedFixes: [{ kind: 'hook-crlf', targetPath: checkedHook }],
      cwd: tmp,
      applyOpts: { createBackup: async (_action, targets) => (backups.push(targets), { ok: true, snapshot: { id: SNAP_ID } }) },
    });
    assert.equal(res.bound, true, res.reason);
    assert.equal(res.data.applied.length, 1, JSON.stringify(res.data));
    assert.equal(fs.readFileSync(checkedHook, 'utf8'), '#!/bin/sh\necho hi\n');
    assert.equal(fs.readFileSync(lateHook, 'utf8'), crlf, 'a hook outside the checked plan must not change');
    assert.equal(backups.length, 1);
    // A plan item with no file target (for example a registry PATH fix) cannot be bound: nothing runs
    const noTarget = await applyBoundDoctorFixes({ items: [item(lateHook)], plannedFixes: [{ kind: 'path-hygiene', targetPath: null }], cwd: tmp });
    assert.equal(noTarget.bound, false);
    assert.equal(fs.readFileSync(lateHook, 'utf8'), crlf);
  } finally {
    rmTemp(tmp);
  }

  // WSL: the plan cannot be bound, so Flow 4 applies nothing
  const runner = makeFullMockRunner({
    handler: (args) => {
      if (args[0] !== 'doctor' || !args.includes('--fix')) return null;
      if (args.includes('--dry-run')) return okJson({ ok: true, summary: { planned: 1 }, planned: [{ kind: 'hook-crlf', targetPath: '/home/u/.claude/hooks/a.sh' }] });
      throw new Error('hm doctor --fix --yes must never run');
    },
  });
  runner.pathExists = async () => false;
  const report = await runLiveMutateSuite(parseCliArgs(['--wsl', '--live-mutate', '--skip-updates']), { installSignals: false, hmRunner: runner });
  const flow4 = report.flows.find((f) => f.id === 'flow-4-doctor-safe-fix');
  assert.equal(flow4.status, 'skip');
  assert.equal(flow4.mutated, false);
});

test('#374 R4: fresh installs keep no config file, stale status selects no update, and --timeout limits the update', async () => {
  // No config.json on the target: Flow 3 is skipped, so the run does not create one
  const absent = makeFullMockRunner();
  absent.pathExists = async () => false;
  const r1 = await runLiveMutateSuite(parseCliArgs(['--local', '--live-mutate', '--skip-updates']), { installSignals: false, hmRunner: absent });
  const flow3 = r1.flows.find((f) => f.id === 'flow-3-config-change-revert');
  assert.equal(flow3.status, 'skip');
  assert.equal(lines(absent).some((l) => l.startsWith('config density')), false);

  // Fresh status scan fails: no update is selected from the baseline status
  const outdated = { id: 'codex', installed: true, installedVersion: '1.0.0', latestVersion: '1.2.0', updateStatus: 'outdated', activePath: '/opt/codex/bin/codex', updateAction: { cmd: 'npm', args: [] } };
  const stale = makeFullMockRunner({ harnesses: [outdated], handler: (args) => (args[0] === 'status' && args.includes('--fresh') ? failRes('scan failed') : null) });
  const r2 = await runLiveMutateSuite(parseCliArgs(['--local', '--live-mutate']), { installSignals: false, hmRunner: stale });
  assert.equal(r2.flows.find((f) => f.id === 'flow-5-harness-update').status, 'skip');
  assert.equal(lines(stale).some((l) => l.startsWith('update ')), false);

  // An explicit --timeout is the update limit; without one the longer update default applies
  for (const [extra, expected] of [[['--timeout', '1000'], 1000], [[], 180_000]]) {
    const timed = makeFullMockRunner({ harnesses: [outdated], handler: (args) => (args[0] === 'update' ? { ok: true, exitCode: 0, stdout: '', stderr: '', durationMs: 1 } : null) });
    await runLiveMutateSuite(parseCliArgs(['--local', '--live-mutate', ...extra]), { installSignals: false, hmRunner: timed });
    assert.equal(timed.calls.find((c) => c.line.startsWith('update ')).runOpts.timeoutMs, expected);
  }

  // Dry-run summaries carry no executable path: the probe is skipped, not reported as a failed binary
  const dry = makeFullMockRunner({ harnesses: [outdated] });
  let probes = 0;
  dry.probeBinaryVersion = async () => ((probes += 1), { ok: false, version: null, exitCode: null, error: 'No executable path or command' });
  const r4 = await runLiveMutateSuite(parseCliArgs(['--local', '--dry-run']), { installSignals: false, hmRunner: dry });
  assert.equal(probes, 0);
  assert.match(r4.flows.find((f) => f.id === 'flow-2-refresh-version-consistency').after.unverified[0].reason, /not probed/);
});

test('#374 R4: sandbox children get no host output directories, and a failed first screen read arms no restore', async () => {
  const tmp = makeTempDir('hm-live-r4-env-');
  const hostKeys = { NODE_V8_COVERAGE: path.join(tmp, 'cov'), NODE_OPTIONS: '--max-old-space-size=64', TMPDIR: tmp, TEMP: tmp, TMP: tmp };
  const prev = {};
  for (const [k, v] of Object.entries(hostKeys)) {
    prev[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    const sb = createSandboxFixture(path.join(tmp, 'sb'));
    assert.equal(Object.keys(sb.env).some((k) => /^(NODE_V8_COVERAGE|NODE_OPTIONS)$/i.test(k)), false);
    for (const k of ['TMPDIR', 'TEMP', 'TMP']) assert.equal(sb.env[k], path.join(sb.root, 'tmp'));
    assert.deepEqual(Object.keys(sb.env).filter((k) => /^(tmpdir|temp|tmp)$/i.test(k)).sort(), ['TEMP', 'TMP', 'TMPDIR']);
  } finally {
    for (const k of Object.keys(hostKeys)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    rmTemp(tmp);
  }

  // The first ANSI screen read fails before any mutation request: teardown sends no key and no action
  const remote = await startFakeRemote({ failAnsiScreen: true });
  try {
    const report = await runLiveMutateSuite(parseCliArgs(['--url', remote.url, '--live-mutate']), { installSignals: false });
    assert.equal(report.flows[0].mutated, false);
    assert.ok(report.findings.some((f) => f.code === 'REMOTE_FLOW_ERROR'));
    assert.deepEqual(remote.interactive(), [], 'no restore keys when nothing was mutated');
  } finally {
    await remote.close();
  }
});

test('#374 R3 P2-6: a non-absolute `pwsh` resolution never skips the Windows PowerShell fallback', () => {
  const base = { isWin: true, resolveWindowsNpmNodeShim: () => null, resolveWindowsCmdExe: () => 'C:\\Windows\\System32\\cmd.exe' };
  const shim = 'C:\\npm\\tool.ps1';
  const ps51 = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  for (const barePath of ['pwsh', 'pwsh.exe', '.\\pwsh.exe']) {
    const resolveBare = (cmd) => (cmd === 'pwsh' ? { path: barePath, isBatch: false } : { path: shim, isBatch: false });
    const spec = buildLocalSpawnSpec('tool', ['--version'], { ...base, resolveWindowsCommand: resolveBare, resolveWindowsPowerShellExe: () => ps51 });
    assert.equal(spec.command, ps51, barePath);
    const none = buildLocalSpawnSpec('tool', ['--version'], { ...base, resolveWindowsCommand: resolveBare, resolveWindowsPowerShellExe: () => null });
    assert.equal(none.ok, false, 'a bare pwsh is never spawned');
  }
});

test('#374 R3 P2-8: sandbox strips every case variant of the npm cache and logs overrides and pins them in the fixture', () => {
  const tmp = makeTempDir('hm-live-r3-8-');
  const hostKeys = { NPM_CONFIG_CACHE: 'host-cache', npm_config_cache: 'host-cache-2', Npm_Config_Logs_Dir: 'host-logs', NPM_CONFIG_LOGS_DIR: 'host-logs-2' };
  const prev = {};
  for (const [k, v] of Object.entries(hostKeys)) {
    prev[k] = process.env[k];
    process.env[k] = path.join(tmp, v);
  }
  try {
    const sb = createSandboxFixture(path.join(tmp, 'sb'));
    const npmKeys = Object.keys(sb.env).filter((k) => /^npm_config_(cache|logs[-_]dir)$/i.test(k));
    assert.deepEqual(npmKeys.sort(), ['npm_config_cache', 'npm_config_logs_dir']);
    assert.equal(sb.env.npm_config_cache, path.join(sb.root, 'npm-cache'));
    assert.equal(sb.env.npm_config_logs_dir, path.join(sb.root, 'npm-logs'));
    for (const d of [sb.env.npm_config_cache, sb.env.npm_config_logs_dir]) {
      assert.ok(fs.statSync(d).isDirectory());
      assert.ok(isPathInsideSandbox(d, sb.root));
    }
  } finally {
    for (const k of Object.keys(hostKeys)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    rmTemp(tmp);
  }
});

test('#374 R3 P2-9: sandbox accepts `npm install -g --prefix` only when the prefix is inside the fixture', () => {
  const tmp = makeTempDir('hm-live-r3-9-');
  try {
    const sb = createSandboxFixture(path.join(tmp, 'sb'));
    const exe = path.join(sb.binDir, 'tool');
    fs.writeFileSync(exe, '');
    const base = { activePath: exe, activeDir: sb.binDir };
    const confined = (args) => isHarnessUpdateConfinedToSandbox({ ...base, updateAction: { cmd: 'npm', args } }, sb.root, { env: sb.env }).ok;
    const insidePrefix = path.join(sb.root, 'alt-prefix');
    const outsidePrefix = path.join(tmp, 'host-prefix');
    assert.equal(confined(['install', '-g', '--prefix', insidePrefix, 'tool@latest']), true);
    assert.equal(confined(['install', '-g', `--prefix=${sb.npmPrefixDir}`, 'tool@latest']), true);
    assert.deepEqual(classifyUpdateDestination({ ...base, updateAction: { cmd: 'npm', args: ['install', '-g', `--prefix=${insidePrefix}`, 'x'] } }, sb.env), { kind: 'npm-global', destinations: [insidePrefix] });
    // Outside, relative, missing, repeated, or a symlink that leaves the fixture: refused
    assert.equal(confined(['install', '-g', '--prefix', outsidePrefix, 'tool@latest']), false);
    assert.equal(confined(['install', '-g', `--prefix=${outsidePrefix}`, 'tool@latest']), false);
    assert.equal(confined(['install', '-g', '--prefix=relative/dir', 'tool@latest']), false);
    assert.equal(confined(['install', '-g', 'tool@latest', '--prefix']), false);
    assert.equal(confined(['install', '-g', '--prefix', insidePrefix, `--prefix=${outsidePrefix}`, 'tool@latest']), false);
    assert.equal(confined(['install', '--prefix', insidePrefix, 'tool@latest']), false, 'still needs -g');
    if (process.platform !== 'win32') {
      fs.mkdirSync(outsidePrefix);
      const link = path.join(sb.root, 'link-prefix');
      fs.symlinkSync(outsidePrefix, link);
      assert.equal(confined(['install', '-g', '--prefix', link, 'tool@latest']), false, 'prefix must PHYSICALLY resolve inside the fixture');
    }
  } finally {
    rmTemp(tmp);
  }
});

test('#374 R3 P2-10: a failed fixture validation removes the auto-created preview copy', (t) => {
  const tmp = makeTempDir('hm-live-r3-10-');
  try {
    // `home` is a FILE in the user directory: the copy succeeds, then validation of the copy fails
    const seeded = path.join(tmp, 'seeded');
    fs.mkdirSync(seeded);
    fs.writeFileSync(path.join(seeded, 'home'), 'not a directory');
    // Track this call's real preview path. Other workers share the system temp directory.
    const mkdir = t.mock.method(fs, 'mkdtempSync');
    assert.throws(() => createSandboxFixture(seeded, { preview: true }), /unexpected file type/);
    const previews = mkdir.mock.calls.map(({ result }) => result).filter((dir) => path.basename(dir).startsWith('hm-live-mutate-preview-'));
    assert.equal(previews.length, 1, 'validation must run on a preview copy');
    assert.equal(fs.existsSync(previews[0]), false, 'the temp preview copy must be removed on a validation failure');
    assert.deepEqual(fs.readdirSync(seeded), ['home'], 'the user directory is never removed or changed');

    // A user-provided live sandbox directory is never removed on failure
    assert.throws(() => createSandboxFixture(seeded), /unexpected file type/);
    assert.ok(fs.existsSync(path.join(seeded, 'home')));
  } finally {
    rmTemp(tmp);
  }
});

test('#374 R3 P2-11: corrupt backup manifests are reported, not counted as an empty store', async () => {
  const tmp = makeTempDir('hm-live-r3-11-');
  try {
    const sb = createSandboxFixture(path.join(tmp, 'sb'));
    const hm = createHmRunner(parseCliArgs(['--sandbox', '--dry-run']), sb, new Set(), new AbortController().signal);
    const empty = await hm.listBackupsReadOnly();
    assert.equal(empty.ok, true);
    assert.deepEqual(empty.scanErrors, []);
    fs.mkdirSync(path.join(sb.hmBackupDir, 'snapshots'), { recursive: true });
    fs.mkdirSync(path.join(sb.hmBackupDir, 'blobs'), { recursive: true });
    fs.writeFileSync(path.join(sb.hmBackupDir, 'snapshots', `${SNAP_ID}.json`), '{ not json');
    const corrupt = await hm.listBackupsReadOnly();
    assert.equal(corrupt.ok, true, corrupt.error);
    assert.deepEqual(corrupt.snapshots, []);
    assert.equal(corrupt.scanErrors.length, 1);

    const suite = async (scanErrors) => {
      const runner = makeFullMockRunner();
      runner.listBackupsReadOnly = async () => ({ ok: true, skipped: false, snapshots: [], scanErrors, error: null });
      const report = await runLiveMutateSuite(parseCliArgs(['--local', '--dry-run']), { installSignals: false, hmRunner: runner });
      return { report, flow1: report.flows.find((f) => f.id === 'flow-1-backup-lifecycle') };
    };
    const clean = await suite([]);
    assert.equal(clean.flow1.status, 'pass');
    assert.equal(clean.report.baseline.backupScanErrorCount, 0);
    const damaged = await suite([{ path: path.join(tmp, 'x.json'), error: 'unreadable manifest' }]);
    assert.equal(damaged.flow1.status, 'fail');
    assert.equal(damaged.flow1.checks.find((c) => c.name === 'backup-manifests-readable').ok, false);
    assert.ok(damaged.report.findings.some((f) => f.code === 'BACKUP_MANIFEST_UNREADABLE'));
    assert.equal(damaged.report.baseline.backupScanErrorCount, 1);
    assert.equal(damaged.report.ok, false);
  } finally {
    rmTemp(tmp);
  }
});

test('#374 R3 P2-12: theme preview selects a different theme from the last entry and needs a palette change', async () => {
  const runRemote = async (themes) => {
    const remote = await startFakeRemote({ themes });
    try {
      const report = await runLiveMutateSuite(parseCliArgs(['--url', remote.url, '--live-mutate']), { installSignals: false });
      return { report, check: report.flows[0].checks.find((c) => c.name === 'remote-theme-preview-applied'), keys: remote.interactive().filter((r) => r.method === 'key').map((r) => r.body.key) };
    } finally {
      await remote.close();
    }
  };
  // Saved theme is the LAST of three: `down` changes nothing, so the check goes `up`
  const last = await runRemote({ count: 3, saved: 2 });
  assert.equal(last.check.ok, true);
  assert.notEqual(last.check.mandatory, false, 'mandatory when the session exposes ANSI colors');
  assert.deepEqual(last.keys.slice(0, 3), ['down', 'up', 'escape']);
  assert.equal(last.report.ok, true, JSON.stringify(last.report.findings));
  // Not on the last entry: one `down` is enough
  const first = await runRemote({ count: 3, saved: 0 });
  assert.equal(first.check.ok, true);
  assert.deepEqual(first.keys.slice(0, 2), ['down', 'escape']);
  // The palette never changes: the flow fails
  const frozen = await runRemote({ count: 1, saved: 0 });
  assert.equal(frozen.check.ok, false);
  assert.ok(frozen.report.findings.some((f) => f.code === 'REMOTE_THEME_PREVIEW_NOT_APPLIED'));
  assert.equal(frozen.report.flows[0].status, 'fail');
  // No ANSI colors: nothing to compare, so the check is informational
  const plain = await runRemote(null);
  assert.equal(plain.check.skipped, true);
  assert.equal(plain.report.ok, true, JSON.stringify(plain.report.findings));
});

test('#374 R3 P2-14: only successful filings count as filed and failed attempts list their errors', async () => {
  const tmp = makeTempDir('hm-live-r3-14-');
  const prevCfgDir = process.env.HM_CONFIG_DIR;
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ bugReportEnabled: true }));
  process.env.HM_CONFIG_DIR = tmp;
  try {
    const runner = makeFullMockRunner({
      handler: (args) => (args[0] === 'refresh' || (args[0] === 'status' && args.includes('--fresh')) ? failRes('boom') : null),
    });
    let n = 0;
    const report = await runLiveMutateSuite(parseCliArgs(['--local', '--live-mutate', '--skip-updates', '--file-bugs']), {
      installSignals: false,
      hmRunner: runner,
      fetchOpenIssues: async () => ({ ok: true, issues: [], error: null }),
      fileBugDraft: async () => ((n += 1) === 1 ? { ok: true, url: 'https://example.invalid/issues/1' } : { ok: false, url: null, error: 'gh issue create failed' }),
    });
    assert.ok(report.bugFiling.toFile.length >= 2, `expected two drafts to file, got ${report.bugFiling.toFile.length}`);
    assert.equal(report.bugFiling.filed.length, report.bugFiling.toFile.length);
    assert.equal(report.bugFiling.filedCount, 1);
    assert.equal(report.bugFiling.filingErrors.length, report.bugFiling.toFile.length - 1);
    assert.equal(report.bugFiling.filingErrors[0].error, 'gh issue create failed');
    const md = formatReportMarkdown(report);
    assert.match(md, /\*\*Filed:\*\* 1\n/);
    assert.match(md, new RegExp(`\\*\\*Filing errors:\\*\\* ${report.bugFiling.toFile.length - 1}\\n`));
    assert.match(md, /gh issue create failed/);
  } finally {
    if (prevCfgDir === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = prevCfgDir;
    rmTemp(tmp);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// Round 5 review regression tests (HIGH 1-5, MEDIUM 6-10)
// ═════════════════════════════════════════════════════════════════════════════

const R5_OUTDATED = { id: 'codex', installed: true, installedVersion: '1.0.0', latestVersion: '1.2.0', updateStatus: 'outdated', activePath: '/opt/codex/bin/codex', updateAction: { cmd: 'npm', args: [] } };
const flow5Of = (report) => report.flows.find((f) => f.id === 'flow-5-harness-update');

test('#374 R5 H1: the sandbox npm update never runs package lifecycle scripts', () => {
  const tmp = makeTempDir('hm-live-r5-1-');
  try {
    const sb = createSandboxFixture(path.join(tmp, 'sb'));
    const exe = path.join(sb.binDir, 'tool');
    fs.writeFileSync(exe, '#!/bin/sh\n', { mode: 0o755 });
    const nodeDir = path.join(tmp, 'node-dir');
    fs.mkdirSync(nodeDir);
    fs.mkdirSync(path.join(nodeDir, 'node_modules', 'npm', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), '');
    const harness = { id: 'tool', activePath: exe, activeDir: sb.binDir, commands: ['tool'], updateAction: { cmd: 'npm', args: ['install', '-g', 'tool@latest'] } };
    // A host override (any case) must not switch the scripts back on
    const hostile = { ...sb, env: { ...sb.env, NPM_CONFIG_IGNORE_SCRIPTS: 'false' } };
    const spec = buildSandboxUpdateCommand(harness, hostile, { execPath: path.join(nodeDir, 'node') });
    assert.equal(spec.ok, true, spec.reason);
    assert.equal(spec.args.at(-1), '--ignore-scripts');
    assert.deepEqual(Object.entries(spec.env).filter(([k]) => /^npm_config_ignore[-_]scripts$/i.test(k)), [['npm_config_ignore_scripts', 'true']]);
  } finally {
    rmTemp(tmp);
  }
});

test('#374 R5 H2: --sandbox version probes never execute a harness outside the fixture', { skip: process.platform === 'win32' }, async () => {
  const tmp = makeTempDir('hm-live-r5-2-');
  try {
    const sb = createSandboxFixture(path.join(tmp, 'sb'));
    const marker = path.join(tmp, 'host-ran');
    const hostDir = path.join(tmp, 'host-bin');
    fs.mkdirSync(hostDir);
    const hostExe = path.join(hostDir, 'hosttool');
    fs.writeFileSync(hostExe, `#!/bin/sh\ntouch '${marker}'\necho 9.9.9\n`, { mode: 0o755 });
    fs.symlinkSync(hostExe, path.join(sb.binDir, 'linked'));
    const inside = path.join(sb.binDir, 'tool');
    fs.writeFileSync(inside, '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 });

    assert.equal(resolveSandboxProbePath(hostExe, sb), null);
    assert.equal(resolveSandboxProbePath('hosttool', sb), null, 'a bare name is never resolved through PATH');
    assert.equal(resolveSandboxProbePath('linked', sb), null, 'a fixture symlink to a host binary is outside');
    assert.equal(resolveSandboxProbePath('tool', sb), inside);

    const hm = createHmRunner(parseCliArgs(['--sandbox', '--live-mutate']), sb, new Set(), new AbortController().signal);
    for (const h of [{ activePath: hostExe }, { commands: ['hosttool'] }, { activePath: path.join(sb.binDir, 'linked') }]) {
      const probe = await hm.probeBinaryVersion(h);
      assert.equal(probe.skipped, true, JSON.stringify(h));
      assert.match(probe.error, /outside the sandbox fixture/);
    }
    assert.equal(fs.existsSync(marker), false, 'the host executable must never run');
    const ok = await hm.probeBinaryVersion({ activePath: inside });
    assert.equal(ok.version, '1.2.3', JSON.stringify(ok));
  } finally {
    rmTemp(tmp);
  }
});

test('#374 R5 H3: Flow 5 never updates from a stale latest version (latestCheckFailed)', async () => {
  const stale = { ...R5_OUTDATED, latestCheckFailed: true };
  for (const extra of [[], ['--update-target', 'codex']]) {
    const runner = makeFullMockRunner({ harnesses: [stale] });
    const report = await runLiveMutateSuite(parseCliArgs(['--local', '--live-mutate', ...extra]), { installSignals: false, hmRunner: runner });
    assert.equal(flow5Of(report).status, 'skip', extra.join(' '));
    assert.equal(flow5Of(report).mutated, false);
    assert.equal(lines(runner).some((l) => l.startsWith('update ')), false, 'hm update must not run');
  }
  const explicit = makeFullMockRunner({ harnesses: [stale] });
  const r = await runLiveMutateSuite(parseCliArgs(['--local', '--live-mutate', '--update-target', 'codex']), { installSignals: false, hmRunner: explicit });
  assert.equal(flow5Of(r).checks[0].name, 'latest-version-check-fresh');
});

test('#374 R5 H4: an exited launcher pid is never tree-killed on Windows; the drain failure is still reported', { skip: process.platform === 'win32' }, async (t) => {
  const kills = [];
  // Windows branch on POSIX: the leader exits at once, a descendant holds the pipes, then the timeout arrives
  const res = await captureTimeoutWithDescendant(t, {
    waitForExit: true,
    timeoutMs: 500,
    pipeDrainMs: 900,
    isWin: true,
    killProcessTree: (c) => kills.push(c.pid),
  });
  try {
    assert.deepEqual(kills, [], 'no signal to an exited (reusable) pid');
    assert.equal(res.pipesAbandoned, true);
    assert.equal(res.timedOut, true);
    assert.equal(res.ok, false);
  } finally {
    // Only a checked positive pid: `Number('')` is 0, and `kill(0)` signals the test runner's own group
    const orphan = Number(res.stdout.trim());
    if (Number.isInteger(orphan) && orphan > 1) {
      try {
        process.kill(orphan, 'SIGKILL');
      } catch {}
    }
  }
  // A launcher that is still alive is stopped once
  const live = await spawnCapture(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    env: withoutV8Coverage(), // #431: SIGKILLed fixture
    timeoutMs: 500,
    isWin: true,
    killProcessTree: (c) => (kills.push(c.pid), c.kill('SIGKILL')),
  });
  assert.equal(live.timedOut, true);
  assert.equal(kills.length, 1);
});

test('#374 R5 H5: emergency teardown stops each child once (no second signal)', { skip: process.platform === 'win32' }, async () => {
  const tmp = makeTempDir('hm-live-r5-5-');
  try {
    // Fake `hm`: records every SIGTERM, then exits like a CLI that finishes its own cleanup
    const fakeHm = path.join(tmp, 'fake-hm.cjs');
    fs.writeFileSync(
      fakeHm,
      `const fs = require('node:fs');
const f = ${JSON.stringify(path.join(tmp, 'sig-'))} + process.pid;
process.on('SIGTERM', () => { fs.appendFileSync(f, 'T'); setTimeout(() => process.exit(0), 600); });
fs.writeFileSync(f, ''); // Signal readiness only after the handler is installed.
setInterval(() => {}, 1000);
`
    );
    const sigFiles = () => fs.readdirSync(tmp).filter((n) => n.startsWith('sig-'));
    let teardown = null;
    const suite = runLiveMutateSuite(parseCliArgs(['--local', '--dry-run', '--hm-bin', fakeHm]), { installSignals: false, onTeardownHandle: (fn) => (teardown = fn) });
    await waitForCondition(() => sigFiles().length >= 2, { intervalMs: 10, timeoutMs: 10_000, throwOnTimeout: false });
    assert.equal(sigFiles().length, 2, 'both baseline children started');
    await teardown();
    await suite;
    for (const n of sigFiles()) assert.equal(fs.readFileSync(path.join(tmp, n), 'utf8'), 'T', `${n} must record exactly one stop signal`);
  } finally {
    rmTemp(tmp);
  }
});

test('#374 R5 M6: in-process Doctor fixers are skipped when the hm under test is an external binary', async () => {
  assert.equal(isExternalHmBinary(parseCliArgs(['--local', '--live-mutate'])), false);
  assert.equal(isExternalHmBinary(parseCliArgs(['--local', '--live-mutate', '--use-path-hm'])), true);
  assert.equal(isExternalHmBinary(parseCliArgs(['--sandbox', '--live-mutate', '--hm-bin', path.join(ABSENT_EXTERNAL_DIR, 'other-hm.js')])), true);
  assert.equal(isExternalHmBinary(parseCliArgs(['--wsl', '--live-mutate'])), false);

  const runner = makeFullMockRunner({
    handler: (args) => {
      if (args[0] !== 'doctor' || !args.includes('--fix')) return null;
      if (args.includes('--dry-run')) return okJson({ ok: true, summary: { planned: 1 }, planned: [{ kind: 'hook-crlf', targetPath: path.join(ABSENT_EXTERNAL_DIR, 'hm-r5-absent-hook.sh') }] });
      throw new Error('hm doctor --fix --yes must never run');
    },
  });
  runner.pathExists = async () => false;
  let applied = 0;
  const report = await runLiveMutateSuite(parseCliArgs(['--local', '--live-mutate', '--skip-updates', '--hm-bin', path.join(ABSENT_EXTERNAL_DIR, 'other-hm.js')]), {
    installSignals: false,
    hmRunner: runner,
    applyBoundDoctorFixes: async () => ((applied += 1), { bound: true, data: { ok: true, applied: [], skipped: [], failed: [] } }),
  });
  const flow4 = report.flows.find((f) => f.id === 'flow-4-doctor-safe-fix');
  assert.equal(applied, 0);
  assert.equal(flow4.status, 'skip');
  assert.equal(flow4.mutated, false);
  assert.match(flow4.checks.find((c) => c.name === 'doctor-plan-bound-to-checked-items').reason, /^external-bin-inprocess-skip/);
});

test('#374 R5 M7: the dry-run update preview does not claim eligibility that the read-only summary cannot show', async () => {
  const runner = makeFullMockRunner({ harnesses: [R5_OUTDATED] });
  const report = await runLiveMutateSuite(parseCliArgs(['--local', '--dry-run']), { installSignals: false, hmRunner: runner });
  const flow5 = flow5Of(report);
  assert.equal(flow5.status, 'skip');
  assert.doesNotMatch(flow5.summary, /would run/);
  assert.match(flow5.summary, /eligibility is not checked/);
  assert.equal(flow5.checks[0].name, 'update-eligibility-from-full-status');
});

test('#374 R5 M8: an explicit --timeout limits version probes and remote requests', async () => {
  const remote = await startFakeRemote();
  try {
    await runLiveMutateSuite(parseCliArgs(['--url', remote.url, '--live-mutate', '--timeout', '4000']), { installSignals: false });
    assert.equal(remote.rpcLog.find((r) => r.method === 'wait').body.timeoutMs, 3000);
  } finally {
    await remote.close();
  }
  if (process.platform === 'win32') return;
  const tmp = makeTempDir('hm-live-r5-8-');
  try {
    const slow = path.join(tmp, 'slow');
    fs.writeFileSync(slow, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    const hm = createHmRunner(parseCliArgs(['--local', '--dry-run', '--timeout', '1000']), null, new Set(), new AbortController().signal);
    const t0 = Date.now();
    const probe = await hm.probeBinaryVersion({ activePath: slow });
    assert.equal(probe.ok, false);
    assert.ok(Date.now() - t0 < 6_000, 'the probe must stop at --timeout, before the 10 s probe default');
  } finally {
    rmTemp(tmp);
  }
});

test('#374 R5 M9: Escape is sent only when the help modal is open', async () => {
  const remote = await startFakeRemote({ refuseModal: 'help' });
  try {
    const report = await runLiveMutateSuite(parseCliArgs(['--url', remote.url, '--live-mutate']), { installSignals: false });
    const sent = remote.interactive();
    const idx = sent.findIndex((r) => r.body.action === 'open-modal' && r.body.value === 'help');
    assert.ok(idx >= 0);
    assert.notEqual(sent[idx + 1]?.body.key, 'escape', 'no Escape when the help modal did not open');
    assert.ok(report.findings.some((f) => f.code === 'REMOTE_MODAL_DISMISS_FAILED'));
  } finally {
    await remote.close();
  }
});

test('#374 R5 M10: a URL parse error never prints the raw URL', () => {
  const marker = ['pw', 'r5', 'marker'].join('-');
  const raw = `${['http://user', marker].join(':')}@[bad?token=${marker}`;
  for (const fn of [() => validateRemoteUrl(raw), () => parseCliArgs(['--url', raw, '--dry-run'])]) {
    assert.throws(fn, (err) => /Invalid `--url` value/.test(err.message) && !err.message.includes(marker) && !err.message.includes('user'));
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// Round 6 review regression tests
// ═════════════════════════════════════════════════════════════════════════════

test('#374 R6: a pending legacy-directory migration stops the live run before any hm command changes disk', async () => {
  const tmp = makeTempDir('hm-live-r6-legacy-');
  const keys = ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'LOCALAPPDATA', 'HM_CONFIG_DIR'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env.XDG_CONFIG_HOME = path.join(tmp, 'cfg');
    process.env.XDG_CACHE_HOME = path.join(tmp, 'cache');
    process.env.LOCALAPPDATA = path.join(tmp, 'local');
    delete process.env.HM_CONFIG_DIR;
    const hm = createHmRunner(parseCliArgs(['--local', '--live-mutate']), null, new Set(), new AbortController().signal);
    assert.deepEqual(await hm.legacyMigrationPending(), { pending: false, paths: [] });
    fs.mkdirSync(getLegacyCacheDir(), { recursive: true });
    assert.ok(isPathInsideSandbox(getLegacyConfigDir(), tmp), 'the test never looks at the real profile');
    const res = await hm.legacyMigrationPending();
    assert.equal(res.pending, true);
    assert.deepEqual(res.paths, [getLegacyCacheDir()]);
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    rmTemp(tmp);
  }

  for (const pending of [true, null]) {
    const runner = makeFullMockRunner();
    runner.legacyMigrationPending = async () => ({ pending, paths: ['/x/.config/harness-manager'], error: 'exit 2' });
    const report = await runLiveMutateSuite(parseCliArgs(['--local', '--live-mutate']), { installSignals: false, hmRunner: runner });
    assert.equal(report.ok, false);
    assert.equal(report.precheck.abortedBeforeMutation, true);
    assert.match(report.precheck.error, /legacy harness-manager directory/);
    // Only the read-only baseline ran: no `hm backup create`, no status, no config
    assert.deepEqual(lines(runner).sort(), ['--version', 'bug-report --json']);
  }
});

test('#374 R6: one stop request per child, truncated output is incomplete, and selector conflicts are refused', { skip: process.platform === 'win32' }, async () => {
  const tmp = makeTempDir('hm-live-r6-stop-');
  try {
    // Timeout and abort both arrive while the child is alive: it must see ONE SIGTERM
    const log = path.join(tmp, 'sig');
    const ready = path.join(tmp, 'ready');
    // Paths reach the child as argv, never as generated source text
    const src = "const fs = require('node:fs'); const [log, ready] = process.argv.slice(1); process.on('SIGTERM', () => { fs.appendFileSync(log, 'T'); setTimeout(() => process.exit(0), 500); }); fs.writeFileSync(ready, ''); setInterval(() => {}, 1000);";
    const ac = new AbortController();
    const run = spawnCapture(process.execPath, ['-e', src, log, ready], { env: withoutV8Coverage(), timeoutMs: 1500, signal: ac.signal });
    await waitForCondition(() => fs.existsSync(ready), { intervalMs: 10, timeoutMs: 2000, throwOnTimeout: false });
    await new Promise((r) => setTimeout(r, 1550));
    ac.abort();
    const res = await run;
    assert.equal(res.timedOut, true);
    assert.equal(fs.readFileSync(log, 'utf8'), 'T');
  } finally {
    rmTemp(tmp);
  }

  const big = await spawnCapture(process.execPath, ['-e', 'process.stdout.write("x".repeat(5000))'], { maxCaptureBytes: 1000 });
  assert.equal(big.exitCode, 0);
  assert.equal(big.stdout.length, 1000);
  assert.equal(big.outputTruncated, true);
  assert.equal(big.ok, false, 'a truncated capture is never a success');

  assert.throws(() => parseCliArgs(['--local', '--dry-run', '--hm-bin', path.join(ABSENT_EXTERNAL_DIR, 'x.js'), '--use-path-hm']), /Conflicting options: `--hm-bin` and `--use-path-hm`/);
});

test('#492: validateSpawnCommand and spawnCapture reject bare shells, unsafe command names, control chars, and NUL bytes', async () => {
  assert.equal(validateSpawnCommand(process.execPath, ['--version']).ok, true);
  assert.equal(validateSpawnCommand('hm', ['status']).ok, true);
  for (const bad of ['', '   ', ' hm', 'hm ', 'hm\n', 'sh', 'sh.exe', 'bash', 'bash.exe', 'CMD.EXE', 'pwsh', 'pwsh.exe', 'hm;id', '../evil', 'hm\nfoo', 'hm\0']) {
    assert.equal(validateSpawnCommand(bad, []).ok, false, `expected ${JSON.stringify(bad)} to be rejected`);
  }
  assert.equal(validateSpawnCommand('C:/tools/hm', [], { isWin: false }).ok, false, 'Windows drive path must be rejected on POSIX');
  assert.equal(validateSpawnCommand('C:/tools/hm', [], { isWin: true }).ok, true, 'Windows drive path accepted on Windows');
  assert.equal(validateSpawnCommand('\\\\server\\share\\hm.exe', [], { isWin: true }).ok, true, 'Windows UNC path accepted on Windows');
  assert.equal(validateSpawnCommand('\\tools\\hm.exe', [], { isWin: true }).ok, false, 'Windows drive-relative path must be rejected');
  assert.equal(validateSpawnCommand('/tools/hm.exe', [], { isWin: true }).ok, false, 'Windows slash-rooted path without drive must be rejected');
  const posixSpace = validateSpawnCommand('/usr/local/bin/tool ', [], { isWin: false });
  assert.equal(posixSpace.ok, true);
  assert.equal(posixSpace.command, '/usr/local/bin/tool ', 'exact POSIX path must be preserved without trimming');
  assert.equal(validateSpawnCommand('hm', ['ok', 'bad\0arg']).ok, false);
  assert.equal(validateSpawnCommand(process.execPath, '--version').ok, false, 'non-array args must be rejected');
  const blocked = await spawnCapture('sh', ['-c', 'echo nope']);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errorCode, 'ERR_INVALID_COMMAND');
});

test('#374 R6: POSIX home names with spaces are redacted whole, and a dry-run does not report an unlisted target as not installed', async () => {
  assert.equal(redactText('/home/Example User/settings.json'), '/home/<user>/settings.json');
  assert.equal(redactText('open /Users/Jane Q Doe/.claude/x failed'), 'open /Users/<user>/.claude/x failed');
  assert.equal(redactText('/home/bob/x'), '/home/<user>/x');

  const runner = makeFullMockRunner({ harnesses: [R5_OUTDATED] });
  const report = await runLiveMutateSuite(parseCliArgs(['--local', '--dry-run', '--update-target', 'custom-31']), { installSignals: false, hmRunner: runner });
  const flow5 = flow5Of(report);
  assert.equal(flow5.status, 'skip');
  assert.equal(report.findings.some((f) => f.code === 'UPDATE_TARGET_NOT_INSTALLED'), false);
  assert.match(flow5.summary, /cannot establish/);
});

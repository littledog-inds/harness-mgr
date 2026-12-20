import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from './helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_HM = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempDir(prefix = 'hm-art-tier-914-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return fs.realpathSync.native(raw);
}

function createIsolatedEnv(rootDir, extra = {}) {
  const isoHome = path.join(rootDir, 'home');
  const isoLocal = path.join(isoHome, 'AppData', 'Local');
  const isoAppData = path.join(isoHome, 'AppData', 'Roaming');
  const isoConfig = path.join(isoLocal, 'harness-mgr');
  const localBin = path.join(isoHome, '.local', 'bin');
  fs.mkdirSync(isoLocal, { recursive: true });
  fs.mkdirSync(isoAppData, { recursive: true });
  fs.mkdirSync(isoConfig, { recursive: true });
  fs.mkdirSync(localBin, { recursive: true });
  return {
    isoHome,
    isoLocal,
    isoConfig,
    localBin,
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
      PATH: localBin,
      NO_COLOR: '1',
      ...extra,
    },
  };
}

function runCli(args, env, cwd) {
  return spawnSync(process.execPath, [BIN_HM, ...args], {
    env,
    cwd,
    encoding: 'utf8',
    timeout: 30000,
    input: '',
  });
}

test('#914: single retained .old binary is manual-guided (isItemAutoFixable === false) with hm clean --purge guidance', async () => {
  const { runDoctorDiagnostics } = await import('../src/doctor.js');
  const {
    FIX_TIERS,
    getItemFixTier,
    isItemAutoFixable,
    planDoctorFix,
    planDoctorFixes,
    buildTier3RemediationSteps,
  } = await import('../src/doctor-fixers.js');

  const tmp = makeTempDir();
  try {
    const singleOld = path.join(tmp, 'grok.exe.old');
    fs.writeFileSync(singleOld, 'rollback-binary', 'utf8');

    const diag = runDoctorDiagnostics({
      harnesses: [],
      artifacts: [{ name: 'grok.exe.old', path: singleOld, type: 'old-binary', isDirectory: false, sizeBytes: 15 }],
      homeDir: tmp,
      cwd: tmp,
      pathEnv: tmp,
      configFiles: [],
      keepLatestOldBackup: true,
    });

    const artItem = diag.items.find((it) => it.key === `art:${singleOld}`);
    assert.ok(artItem, 'artifact finding should be emitted');
    assert.equal(artItem.fixTier, FIX_TIERS.MANUAL_GUIDED);
    assert.equal(getItemFixTier(artItem), FIX_TIERS.MANUAL_GUIDED);
    assert.equal(isItemAutoFixable(artItem), false);
    assert.match(artItem.detail, /hm clean --purge/);
    assert.equal(diag.summary.byTier['safe-auto'], 0);
    assert.ok(diag.summary.byTier['manual-guided'] >= 1);

    const steps = buildTier3RemediationSteps(artItem, { homeDir: tmp });
    assert.ok(steps.some((s) => /hm clean --purge/.test(s)), `expected hm clean --purge guidance, got: ${steps.join(' | ')}`);

    for (const opts of [{}, { safeOnly: true }, { kindFilter: 'artifact' }]) {
      const bundle = await planDoctorFixes(diag, opts);
      assert.equal(
        bundle.planned.filter((p) => p.kind === 'artifact').length,
        0,
        `expected no planned artifact fixes for opts=${JSON.stringify(opts)}`
      );
      assert.equal(bundle.tier1.length, 0);
      const skippedArt = bundle.skipped.find((s) => s.key === `art:${singleOld}`);
      assert.ok(skippedArt, 'retained .old should appear in skipped');
      assert.equal(skippedArt.fixTier, FIX_TIERS.MANUAL_GUIDED);
      assert.match(skippedArt.reason || '', /hm clean --purge/);
      assert.ok(
        Array.isArray(skippedArt.remediationSteps) && skippedArt.remediationSteps.some((s) => /hm clean --purge/.test(s)),
        'skipped retained .old should include hm clean --purge remediation steps'
      );
    }

    // Single-item planning agrees by default and still supports explicit { purge: true }
    const singlePlan = await planDoctorFix(artItem);
    assert.equal(singlePlan.status, 'noop');
    assert.equal(singlePlan.fixTier, FIX_TIERS.MANUAL_GUIDED);
    assert.match(singlePlan.reason || '', /hm clean --purge/);

    const purgePlan = await planDoctorFix(artItem, { purge: true });
    assert.equal(purgePlan.status, 'planned');
    assert.equal(purgePlan.fixTier, FIX_TIERS.SAFE_AUTO);
  } finally {
    rmTemp(tmp);
  }
});

test('#914: multiple .old binaries classify older as safe-auto and newest as manual-guided, agreeing with planDoctorFixes', async () => {
  const { runDoctorDiagnostics } = await import('../src/doctor.js');
  const { FIX_TIERS, getItemFixTier, isItemAutoFixable, planDoctorFixes } = await import('../src/doctor-fixers.js');

  const tmp = makeTempDir();
  try {
    const older = path.join(tmp, 'claude.exe.old.1');
    const newer = path.join(tmp, 'claude.exe.old.2');
    const otherSingle = path.join(tmp, 'grok.exe.old');
    const brokenDir = path.join(tmp, 'codex.broken-42');
    fs.writeFileSync(older, 'older-copy', 'utf8');
    fs.writeFileSync(newer, 'newer-copy', 'utf8');
    fs.writeFileSync(otherSingle, 'single-grok', 'utf8');
    fs.mkdirSync(brokenDir);

    const tOld = Math.floor((Date.now() - 120_000) / 1000);
    const tNew = Math.floor((Date.now() - 10_000) / 1000);
    fs.utimesSync(older, tOld, tOld);
    fs.utimesSync(newer, tNew, tNew);

    const diag = runDoctorDiagnostics({
      harnesses: [],
      artifacts: [
        { name: 'claude.exe.old.1', path: older, type: 'old-binary', isDirectory: false, sizeBytes: 10 },
        { name: 'claude.exe.old.2', path: newer, type: 'old-binary', isDirectory: false, sizeBytes: 10 },
        { name: 'grok.exe.old', path: otherSingle, type: 'old-binary', isDirectory: false, sizeBytes: 11 },
        { name: 'codex.broken-42', path: brokenDir, type: 'broken-dir', isDirectory: true, sizeBytes: 0 },
      ],
      homeDir: tmp,
      cwd: tmp,
      pathEnv: tmp,
      configFiles: [],
      keepLatestOldBackup: true,
    });

    const olderItem = diag.items.find((it) => it.key === `art:${older}`);
    const newerItem = diag.items.find((it) => it.key === `art:${newer}`);
    const otherItem = diag.items.find((it) => it.key === `art:${otherSingle}`);
    const brokenItem = diag.items.find((it) => it.key === `art:${brokenDir}`);

    assert.equal(olderItem.fixTier, FIX_TIERS.SAFE_AUTO);
    assert.equal(isItemAutoFixable(olderItem), true);

    assert.equal(newerItem.fixTier, FIX_TIERS.MANUAL_GUIDED);
    assert.equal(isItemAutoFixable(newerItem), false);

    assert.equal(otherItem.fixTier, FIX_TIERS.MANUAL_GUIDED);
    assert.equal(isItemAutoFixable(otherItem), false);

    assert.equal(brokenItem.fixTier, FIX_TIERS.MANUAL_GUIDED);
    assert.equal(isItemAutoFixable(brokenItem), false);
    assert.match(brokenItem.detail, /hm clean --all/);

    // Raw broken-dir item (even without pre-tagged artifactRetention or isDirectory) is manual-guided
    const rawBroken = { kind: 'artifact', key: `art:${brokenDir}`, artifact: { name: 'codex.broken-42', path: brokenDir, type: 'broken-dir' } };
    assert.equal(getItemFixTier(rawBroken), FIX_TIERS.MANUAL_GUIDED);
    assert.equal(isItemAutoFixable(rawBroken), false);

    for (const opts of [{}, { safeOnly: true }]) {
      const bundle = await planDoctorFixes(diag, opts);
      assert.equal(bundle.tier1.length, 1);
      assert.equal(bundle.tier1[0].fixTier, FIX_TIERS.SAFE_AUTO);
      assert.deepEqual(
        bundle.tier1[0].artifacts.map((a) => a.path),
        [older],
        'only the older .old copy must be planned for deletion'
      );

      const skippedByKey = new Map(bundle.skipped.map((s) => [s.key, s]));
      assert.equal(skippedByKey.get(`art:${newer}`)?.fixTier, FIX_TIERS.MANUAL_GUIDED);
      assert.equal(skippedByKey.get(`art:${otherSingle}`)?.fixTier, FIX_TIERS.MANUAL_GUIDED);
      assert.equal(skippedByKey.get(`art:${brokenDir}`)?.fixTier, FIX_TIERS.MANUAL_GUIDED);
      assert.match(skippedByKey.get(`art:${brokenDir}`)?.reason || '', /hm clean --all/);
      assert.equal(skippedByKey.has(`art:${older}`), false);
    }
  } finally {
    rmTemp(tmp);
  }
});

test('#914: keepLatestOldBackup=false makes single .old safe-auto and planned, while broken-dir stays manual-guided', async () => {
  const { runDoctorDiagnostics } = await import('../src/doctor.js');
  const { FIX_TIERS, isItemAutoFixable, planDoctorFixes } = await import('../src/doctor-fixers.js');

  const tmp = makeTempDir();
  try {
    const singleOld = path.join(tmp, 'grok.exe.old');
    const brokenDir = path.join(tmp, 'grok.broken-7');
    fs.writeFileSync(singleOld, 'old-bytes', 'utf8');
    fs.mkdirSync(brokenDir);

    const diag = runDoctorDiagnostics({
      harnesses: [],
      artifacts: [
        { name: 'grok.exe.old', path: singleOld, type: 'old-binary', isDirectory: false, sizeBytes: 9 },
        { name: 'grok.broken-7', path: brokenDir, type: 'broken-dir', isDirectory: true, sizeBytes: 0 },
      ],
      homeDir: tmp,
      cwd: tmp,
      pathEnv: tmp,
      configFiles: [],
      keepLatestOldBackup: false,
    });

    const oldItem = diag.items.find((it) => it.key === `art:${singleOld}`);
    const dirItem = diag.items.find((it) => it.key === `art:${brokenDir}`);
    assert.equal(oldItem.fixTier, FIX_TIERS.SAFE_AUTO);
    assert.equal(isItemAutoFixable(oldItem), true);
    assert.equal(dirItem.fixTier, FIX_TIERS.MANUAL_GUIDED);
    assert.equal(isItemAutoFixable(dirItem), false);

    // planDoctorFixes inherits diagnostics.keepLatestOldBackup === false without needing extra opts
    const bundle = await planDoctorFixes(diag);
    assert.equal(bundle.tier1.length, 1);
    assert.deepEqual(bundle.tier1[0].artifacts.map((a) => a.path), [singleOld]);
    const skippedArtifacts = bundle.skipped.filter((s) => s.kind === 'artifact');
    assert.deepEqual(
      skippedArtifacts.map((s) => s.key),
      [`art:${brokenDir}`]
    );
    assert.equal(skippedArtifacts[0].fixTier, FIX_TIERS.MANUAL_GUIDED);
  } finally {
    rmTemp(tmp);
  }
});

test('#914: computeInMemoryDoctorDiagnostics and TUI inspector agree on retained .old vs older .old vs broken-dir', async () => {
  const { computeInMemoryDoctorDiagnostics } = await import('../src/doctor-worker.js');
  const { FIX_TIERS, isItemAutoFixable } = await import('../src/doctor-fixers.js');
  const { buildDoctorInspectorPanel, getDoctorDisplayItems } = await import('../src/tui/doctor.js');

  const winOlder = 'C:\\Users\\demo\\.local\\bin\\grok.exe.old.1';
  const winNewer = 'C:\\Users\\demo\\.local\\bin\\grok.exe.old.2';
  const winBroken = 'C:\\Users\\demo\\.local\\bin\\grok.broken-99';

  const artifacts = [
    { name: 'grok.exe.old.1', path: winOlder, type: 'old-binary', isDirectory: false, sizeBytes: 1024, mtimeMs: 1000 },
    { name: 'grok.exe.old.2', path: winNewer, type: 'old-binary', isDirectory: false, sizeBytes: 1024, mtimeMs: 2000 },
    { name: 'grok.broken-99', path: winBroken, type: 'broken-dir', isDirectory: true, sizeBytes: 0, mtimeMs: 1500 },
  ];

  const memDiag = computeInMemoryDoctorDiagnostics({ harnesses: [], artifacts, ecosystem: null, keepLatestOldBackup: true });
  const older = memDiag.items.find((it) => it.key === `art:${winOlder}`);
  const newer = memDiag.items.find((it) => it.key === `art:${winNewer}`);
  const broken = memDiag.items.find((it) => it.key === `art:${winBroken}`);

  assert.equal(older.fixTier, FIX_TIERS.SAFE_AUTO);
  assert.equal(isItemAutoFixable(older), true);
  assert.equal(newer.fixTier, FIX_TIERS.MANUAL_GUIDED);
  assert.equal(isItemAutoFixable(newer), false);
  assert.equal(broken.fixTier, FIX_TIERS.MANUAL_GUIDED);
  assert.equal(isItemAutoFixable(broken), false);

  // Fallback TUI doctor items (when doctorDiagnostics is not yet populated) agree too
  const fallbackItems = getDoctorDisplayItems({ harnesses: [], artifacts, config: { keepLatestOldBackup: true } });
  const fbNewer = fallbackItems.find((it) => it.key === `art:${winNewer}`);
  assert.equal(fbNewer.fixTier, FIX_TIERS.MANUAL_GUIDED);
  assert.equal(isItemAutoFixable(fbNewer), false);

  const panel = buildDoctorInspectorPanel({ doctorDiagnostics: memDiag, artifacts }, newer, 80, 22).join('\n');
  assert.match(panel, /Manual guided/);
  assert.match(panel, /hm clean --purge/);
});

test('#914: CLI hm doctor --json fixTier and hm doctor --fix --dry-run --json planned/skipped agree on every artifact', () => {
  const tmp = makeTempDir('hm-cli-914-');
  try {
    const iso = createIsolatedEnv(tmp);
    const singleGrok = path.join(iso.localBin, 'grok.exe.old');
    const claudeOld1 = path.join(iso.localBin, 'claude.old.1');
    const claudeOld2 = path.join(iso.localBin, 'claude.old.2');
    const codexBroken = path.join(iso.localBin, 'codex.broken-123');
    fs.writeFileSync(singleGrok, 'single-grok-old', 'utf8');
    fs.writeFileSync(claudeOld1, 'claude-older', 'utf8');
    fs.writeFileSync(claudeOld2, 'claude-newer', 'utf8');
    fs.mkdirSync(codexBroken);

    const tOld = Math.floor((Date.now() - 120_000) / 1000);
    const tNew = Math.floor((Date.now() - 10_000) / 1000);
    fs.utimesSync(claudeOld1, tOld, tOld);
    fs.utimesSync(claudeOld2, tNew, tNew);

    const assertCliAgreement = (keepLatestOldBackup) => {
      fs.writeFileSync(
        path.join(iso.isoConfig, 'config.json'),
        JSON.stringify({ keepLatestOldBackup }, null, 2),
        'utf8'
      );

      const docRes = runCli(['doctor', '--json'], iso.env, tmp);
      assert.equal(docRes.status, 0, `hm doctor --json failed: ${docRes.stderr}\n${docRes.stdout}`);
      const docJson = JSON.parse(docRes.stdout);
      const docArtifacts = docJson.items.filter((it) => it.kind === 'artifact');
      assert.equal(docArtifacts.length, 4, `expected 4 artifact items, got ${docArtifacts.length}`);

      const fixRes = runCli(['doctor', '--fix', '--dry-run', '--json'], iso.env, tmp);
      assert.equal(fixRes.status, 0, `hm doctor --fix --dry-run failed: ${fixRes.stderr}\n${fixRes.stdout}`);
      const fixJson = JSON.parse(fixRes.stdout);

      const fixKindRes = runCli(['doctor', '--fix', 'artifact', '--dry-run', '--json'], iso.env, tmp);
      assert.equal(fixKindRes.status, 0, `hm doctor --fix artifact --dry-run failed: ${fixKindRes.stderr}\n${fixKindRes.stdout}`);
      const fixKindJson = JSON.parse(fixKindRes.stdout);
      assert.deepEqual(
        fixKindJson.skipped.map((s) => ({ key: s.key, fixTier: s.fixTier })),
        fixJson.skipped.filter((s) => s.kind === 'artifact').map((s) => ({ key: s.key, fixTier: s.fixTier })),
        'kind-filtered and unfiltered --fix --dry-run must agree on skipped artifacts'
      );

      const skippedByKey = new Map(fixJson.skipped.filter((s) => s.kind === 'artifact').map((s) => [s.key, s]));
      const plannedArtifacts = fixJson.planned.filter((p) => p.kind === 'artifact');

      const safeAutoDocItems = docArtifacts.filter((it) => it.fixTier === 'safe-auto');
      const manualDocItems = docArtifacts.filter((it) => it.fixTier === 'manual-guided');

      assert.equal(safeAutoDocItems.length + manualDocItems.length, docArtifacts.length);
      if (safeAutoDocItems.length > 0) {
        assert.equal(plannedArtifacts.length, 1, 'safe-auto artifacts should produce one planned batch');
        assert.equal(plannedArtifacts[0].fixTier, 'safe-auto');
      } else {
        assert.equal(plannedArtifacts.length, 0);
      }

      for (const it of manualDocItems) {
        const skipped = skippedByKey.get(it.key);
        assert.ok(skipped, `manual-guided artifact ${it.key} must be in --fix --dry-run skipped`);
        assert.equal(skipped.fixTier, 'manual-guided');
        assert.equal(skipped.fixTierBadge, '[manual]');
      }
      for (const it of safeAutoDocItems) {
        assert.equal(skippedByKey.has(it.key), false, `safe-auto artifact ${it.key} must NOT be skipped`);
      }

      return { docByKey: new Map(docArtifacts.map((it) => [it.key, it])), fixJson, skippedByKey };
    };

    // 1. Default keepLatestOldBackup: true -> grok.exe.old, claude.old.2, codex.broken-123 are manual-guided; claude.old.1 is safe-auto
    const on = assertCliAgreement(true);
    assert.equal(on.docByKey.get(`art:${singleGrok}`)?.fixTier, 'manual-guided');
    assert.equal(on.docByKey.get(`art:${singleGrok}`)?.fixTierBadge, '[manual]');
    assert.equal(on.docByKey.get(`art:${claudeOld2}`)?.fixTier, 'manual-guided');
    assert.equal(on.docByKey.get(`art:${codexBroken}`)?.fixTier, 'manual-guided');
    assert.equal(on.docByKey.get(`art:${claudeOld1}`)?.fixTier, 'safe-auto');
    assert.match(on.skippedByKey.get(`art:${singleGrok}`)?.reason || '', /hm clean --purge/);
    assert.match(on.skippedByKey.get(`art:${codexBroken}`)?.reason || '', /hm clean --all/);

    // 2. keepLatestOldBackup: false -> all 3 .old binaries are safe-auto & planned; codex.broken-123 remains manual-guided & skipped
    const off = assertCliAgreement(false);
    assert.equal(off.docByKey.get(`art:${singleGrok}`)?.fixTier, 'safe-auto');
    assert.equal(off.docByKey.get(`art:${claudeOld1}`)?.fixTier, 'safe-auto');
    assert.equal(off.docByKey.get(`art:${claudeOld2}`)?.fixTier, 'safe-auto');
    assert.equal(off.docByKey.get(`art:${codexBroken}`)?.fixTier, 'manual-guided');
  } finally {
    rmTemp(tmp);
  }
});

test('#1190: artifact Tier 3 remediation emits valid hm commands (no hm config set)', async () => {
  const { ARTIFACT_RETENTION, buildArtifactRemediationSteps } = await import('../src/doctor/artifacts.js');
  const { buildTier3RemediationSteps } = await import('../src/doctor-fixers.js');
  const { parseCliArgs } = await import('../src/cli/shared.js');
  const { validateHmCommand } = await import('./helpers/doc-commands.js');

  const collectHmCommands = (steps) => {
    const cmds = [];
    for (const step of steps) {
      for (const m of step.matchAll(/`(hm [^`]+)`/g)) {
        cmds.push(m[1]);
      }
    }
    return cmds;
  };

  const cases = [
    {
      label: 'retained POSIX .old',
      item: {
        kind: 'artifact',
        key: 'art:/home/demo/.local/bin/grok.old',
        artifactRetention: ARTIFACT_RETENTION.RETAINED_LATEST_OLD,
        artifact: { name: 'grok.old', path: '/home/demo/.local/bin/grok.old', type: 'old-binary', isDirectory: false },
      },
      safePath: '~/.local/bin/grok.old',
      homeDir: '/home/demo',
      expectedCmds: ['hm clean --purge', 'hm clean --purge --dry-run', 'hm config keep-backup off', 'hm doctor'],
      expectConfigKeepBackupOff: true,
    },
    {
      label: 'retained Windows .old',
      item: {
        kind: 'artifact',
        key: 'art:C:\\Users\\demo\\.local\\bin\\grok.exe.old',
        artifactRetention: ARTIFACT_RETENTION.RETAINED_LATEST_OLD,
        artifact: { name: 'grok.exe.old', path: 'C:\\Users\\demo\\.local\\bin\\grok.exe.old', type: 'old-binary', isDirectory: false },
      },
      safePath: '~\\.local\\bin\\grok.exe.old',
      homeDir: 'C:\\Users\\demo',
      expectedCmds: ['hm clean --purge', 'hm clean --purge --dry-run', 'hm config keep-backup off', 'hm doctor'],
      expectConfigKeepBackupOff: true,
    },
    {
      label: 'broken-dir',
      item: {
        kind: 'artifact',
        key: 'art:/home/demo/.local/bin/codex.broken-42',
        artifactRetention: ARTIFACT_RETENTION.BROKEN_DIR,
        artifact: { name: 'codex.broken-42', path: '/home/demo/.local/bin/codex.broken-42', type: 'broken-dir', isDirectory: true },
      },
      safePath: '~/.local/bin/codex.broken-42',
      homeDir: '/home/demo',
      expectedCmds: ['hm clean --all', 'hm clean --all --dry-run', 'hm doctor'],
      expectConfigKeepBackupOff: false,
    },
  ];

  for (const tc of cases) {
    const directSteps = buildArtifactRemediationSteps(tc.item, tc.safePath);
    const tier3Steps = buildTier3RemediationSteps(tc.item, { homeDir: tc.homeDir });
    for (const [source, steps] of [['buildArtifactRemediationSteps', directSteps], ['buildTier3RemediationSteps', tier3Steps]]) {
      assert.ok(Array.isArray(steps) && steps.length > 0, `${tc.label} (${source}) must emit steps`);
      for (const step of steps) {
        assert.doesNotMatch(step, /\bhm\s+config\s+set\b/i, `${tc.label} (${source}) must not emit hm config set`);
      }
      const cmds = collectHmCommands(steps);
      for (const expected of tc.expectedCmds) {
        assert.ok(cmds.includes(expected), `${tc.label} (${source}) missing command "${expected}" in: ${cmds.join(', ')}`);
      }
      if (tc.expectConfigKeepBackupOff) {
        assert.ok(steps.some((s) => s.includes('`hm config keep-backup off`')), `${tc.label} (${source}) missing \`hm config keep-backup off\``);
      }
      for (const cmd of cmds) {
        const validated = validateHmCommand(cmd);
        assert.equal(validated.template, false, `${tc.label} (${source}): "${cmd}" must be a concrete command`);
        const parsed = parseCliArgs(cmd.split(/\s+/).slice(1));
        assert.equal(parsed.cliArgError, null, `${tc.label} (${source}): parseCliArgs("${cmd}") failed: ${parsed.cliArgError}`);
        if (cmd === 'hm config keep-backup off') {
          assert.equal(parsed.cmd, 'config');
          assert.deepEqual(parsed.positional, ['keep-backup', 'off']);
        }
      }
    }
  }

  // The CLI checks argument counts before the docs helper checks the config key.
  assert.throws(() => validateHmCommand('hm config set keep-backup off'), { code: 'UNEXPECTED_ARG' });
  assert.throws(() => validateHmCommand('hm config set'), { code: 'UNKNOWN_SUBCOMMAND' });

  // Execute the emitted `hm config keep-backup off` command end-to-end against the real CLI
  const tmp = makeTempDir('hm-cli-1190-');
  try {
    const iso = createIsolatedEnv(tmp);
    const okRes = runCli(['config', 'keep-backup', 'off', '--json'], iso.env, tmp);
    assert.equal(okRes.status, 0, `hm config keep-backup off failed: ${okRes.stderr}\n${okRes.stdout}`);
    const okJson = JSON.parse(okRes.stdout);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.key, 'keepLatestOldBackup');
    assert.equal(okJson.value, false);

    const badRes = runCli(['config', 'set', 'keep-backup', 'off', '--json'], iso.env, tmp);
    assert.equal(badRes.status, 2, 'hm config set keep-backup off must fail with exit code 2');
  } finally {
    rmTemp(tmp);
  }

  // Audit src/ for any other `hm config set` occurrences
  const walkJs = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkJs(full));
      else if (entry.name.endsWith('.js')) out.push(full);
    }
    return out;
  };
  const srcFiles = walkJs(path.join(REPO_ROOT, 'src'));
  const offenders = srcFiles.filter((f) => /\bhm\s+config\s+set\b/i.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(offenders, [], `Found invalid "hm config set" references in src/: ${offenders.join(', ')}`);
});

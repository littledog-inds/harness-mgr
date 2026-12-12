import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildCleanupCommandsForInstall,
  checkHmInstallHygiene,
} from '../src/doctor.js';
import {
  FIX_TIERS,
  FIX_TIER_BY_KIND,
  FIXABLE_DOCTOR_KINDS,
  getFixTierForKind,
  getItemFixTier,
  isItemAutoFixable,
  planDoctorFix,
  planHmShadowedFix,
  executeHmShadowedFix,
  doesHmRemovalOverlapKeep,
  applyDoctorFix,
} from '../src/doctor-fixers.js';
import { runDoctorFixCli } from '../src/cli/doctor.js';
import { CliError } from '../src/cli/shared.js';
import { createTuiActions, doesDoctorPlanDeleteFiles } from '../src/tui/actions.js';
import { createActionMenuController } from '../src/tui/action-menu.js';
import { buildDedupePickerModal } from '../src/tui/modals.js';
import { buildDoctorInspectorPanel } from '../src/tui/doctor.js';
import { stripAnsi } from '../src/ansi.js';
import { rmTemp } from './helpers/rm-temp.js';

function makeTempDir(t) {
  // realpathSync.native expands Windows 8.3 short names (RUNNER~1 -> runneradmin); the JS realpathSync does not
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-362-')));
  t.after(() => {
    try {
      rmTemp(dir);
    } catch {}
  });
  return dir;
}

function writeFile(filePath, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  if (process.platform !== 'win32' && mode) {
    try {
      fs.chmodSync(filePath, mode);
    } catch {}
  }
  return filePath;
}

function createFakeHmPackage(dir, { version = '2.8.1', mode = 'release' } = {}) {
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  const entry = path.join(dir, 'bin', 'hm.js');
  writeFile(entry, '#!/usr/bin/env node\nconsole.log("hm");\n', 0o755);
  writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'harness-mgr', version, bin: { hm: './bin/hm.js', 'harness-mgr': './bin/hm.js' } }, null, 2)
  );
  if (mode === 'release') {
    writeFile(
      path.join(dir, '.hm-installer-release.json'),
      JSON.stringify({ managedBy: 'harness-mgr-installer', mode: 'release', version }, null, 2)
    );
  } else if (mode === 'git') {
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  }
  return entry;
}

function createWindowsLegacyReleaseShim(binDir, entryPath, { includeMjs = true, includePs1 = true } = {}) {
  fs.mkdirSync(binDir, { recursive: true });
  const hmCmd = writeFile(
    path.join(binDir, 'hm.cmd'),
    '@echo off\r\n:: harness-mgr-shim\r\nnode "%~dp0hm-shim.mjs" %*\r\n'
  );
  const hmShimJson = writeFile(
    path.join(binDir, 'hm-shim.json'),
    JSON.stringify({ managedBy: 'harness-mgr-shim', entry: entryPath }, null, 2)
  );
  const hmShimMjs = includeMjs
    ? writeFile(
        path.join(binDir, 'hm-shim.mjs'),
        '// harness-mgr-shim\n// new URL(\'./hm-shim.json\', import.meta.url)\n'
      )
    : path.join(binDir, 'hm-shim.mjs');
  const hmShimPs1 = includePs1
    ? writeFile(
        path.join(binDir, 'hm-shim.ps1'),
        "# harness-mgr-shim\nJoin-Path $PSScriptRoot 'hm-shim.json'\n"
      )
    : path.join(binDir, 'hm-shim.ps1');
  return { hmCmd, hmShimJson, hmShimMjs, hmShimPs1 };
}

function createWindowsNpmGlobalInstall(npmBin, { version = '2.9.0' } = {}) {
  const pkgDir = path.join(npmBin, 'node_modules', 'harness-mgr');
  const entry = createFakeHmPackage(pkgDir, { version, mode: 'npm' });
  const cmdContent = '@ECHO off\r\n"%~dp0\\node_modules\\harness-mgr\\bin\\hm.js" %*\r\n';
  const hmCmd = writeFile(path.join(npmBin, 'hm.cmd'), cmdContent);
  writeFile(path.join(npmBin, 'harness-mgr.cmd'), cmdContent);
  return { npmBin, pkgDir, entry, hmCmd };
}

function createPosixLegacyWrapper(binDir, entryPath) {
  const escaped = entryPath.replace(/'/g, "'\\''");
  return writeFile(
    path.join(binDir, 'hm'),
    `#!/usr/bin/env sh\n# harness-mgr-shim\nset -eu\nexec node '${escaped}' "$@"\n`,
    0o755
  );
}

// ── 1. buildCleanupCommandsForInstall filters missing optional shim files on disk ──
test('#362: buildCleanupCommandsForInstall only includes existing shim files on disk', (t) => {
  const tmp = makeTempDir(t);
  const localBin = path.join(tmp, '.local', 'bin');
  const releaseApp = path.join(tmp, 'AppData', 'Local', 'harness-mgr', 'app');
  const entry = createFakeHmPackage(releaseApp, { version: '2.8.1', mode: 'release' });
  // Only create hm.cmd and hm-shim.json; omit optional hm-shim.mjs and hm-shim.ps1
  const shims = createWindowsLegacyReleaseShim(localBin, entry, { includeMjs: false, includePs1: false });

  const cmds = buildCleanupCommandsForInstall(
    {
      execPath: shims.hmCmd,
      binDir: localBin,
      entryPath: entry,
      installDir: releaseApp,
      installType: 'release',
      shimKind: 'hm-installer-shim',
      hasVerifiedReleaseMarker: true,
      hasUnownedLauncher: false,
      stale: false,
      ownedShimFiles: [shims.hmCmd, shims.hmShimJson, shims.hmShimMjs, shims.hmShimPs1],
    },
    'active',
    { isWin: true, safetyCtx: { env: {}, platform: 'win32', localAppDataDir: path.join(tmp, 'AppData', 'Local') } }
  );

  const shimCmd = cmds.find((c) => c.commandKind === 'remove-files');
  assert.ok(shimCmd, 'Expected remove-files command for existing shims');
  assert.ok(shimCmd.command.includes('hm.cmd'));
  assert.ok(shimCmd.command.includes('hm-shim.json'));
  assert.equal(shimCmd.command.includes('hm-shim.mjs'), false, 'Absent hm-shim.mjs must not appear in Remove-Item');
  assert.equal(shimCmd.command.includes('hm-shim.ps1'), false, 'Absent hm-shim.ps1 must not appear in Remove-Item');
  assert.deepEqual(shimCmd.rawPaths, [shims.hmCmd, shims.hmShimJson]);

  // Fallback to verified active shim execPath when ownedShimFiles only listed absent companions
  const fallbackCmds = buildCleanupCommandsForInstall(
    {
      execPath: shims.hmCmd,
      binDir: localBin,
      entryPath: entry,
      installDir: releaseApp,
      installType: 'release',
      shimKind: 'hm-installer-shim',
      hasVerifiedReleaseMarker: false,
      ownedShimFiles: [shims.hmShimMjs, shims.hmShimPs1],
    },
    'active',
    { isWin: true, safetyCtx: { env: {}, platform: 'win32' } }
  );
  const fbShim = fallbackCmds.find((c) => c.commandKind === 'remove-files');
  assert.ok(fbShim, 'Expected fallback to verified existing execPath');
  assert.deepEqual(fbShim.rawPaths, [shims.hmCmd]);

  // When no shim files exist on disk at all, never emit broken Remove-Item
  fs.unlinkSync(shims.hmCmd);
  fs.unlinkSync(shims.hmShimJson);
  const emptyCmds = buildCleanupCommandsForInstall(
    {
      execPath: shims.hmCmd,
      binDir: localBin,
      installType: 'release',
      shimKind: 'hm-installer-shim',
      ownedShimFiles: [shims.hmCmd, shims.hmShimJson, shims.hmShimMjs],
    },
    'active',
    { isWin: true, safetyCtx: { env: {}, platform: 'win32' } }
  );
  assert.equal(
    emptyCmds.some((c) => c.commandKind === 'remove-files'),
    false,
    'Must not emit Remove-Item when no shim files exist on disk'
  );
});

// ── 2. Tier 2 classification + structured metadata on hm-shadowed ──
test('#362: hm-shadowed is Tier 2 confirm-with-diff and carries structured install metadata', (t) => {
  assert.equal(FIX_TIER_BY_KIND['hm-shadowed'], FIX_TIERS.CONFIRM_WITH_DIFF);
  assert.equal(getFixTierForKind('hm-shadowed'), FIX_TIERS.CONFIRM_WITH_DIFF);
  assert.ok(FIXABLE_DOCTOR_KINDS.includes('hm-shadowed'));

  const tmp = makeTempDir(t);
  const localBin = path.join(tmp, 'home', '.local', 'bin');
  const localAppData = path.join(tmp, 'home', 'AppData', 'Local');
  const releaseApp = path.join(localAppData, 'harness-mgr', 'app');
  const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');

  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.1', mode: 'release' });
  createWindowsLegacyReleaseShim(localBin, releaseEntry);
  createWindowsNpmGlobalInstall(npmBin, { version: '2.9.0' });

  const hygiene = checkHmInstallHygiene({
    pathEnv: `${localBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    localAppDataDir: localAppData,
    env: {},
  });

  const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');
  assert.ok(item, 'Expected hm-shadowed diagnostic item');
  assert.equal(getItemFixTier(item), FIX_TIERS.CONFIRM_WITH_DIFF);
  assert.equal(isItemAutoFixable(item), true);
  assert.ok(item.activeInstall);
  assert.equal(item.shadowedInstalls.length, 1);
  assert.equal(item.allInstalls.length, 2);
  assert.equal(item.installs.length, 2);
});

// ── 3. Planner selects recommended keep target & honors explicit overrides ──
test('#362: planHmShadowedFix picks highest semver / npm over release and honors keepIndex & keepPath', async (t) => {
  const tmp = makeTempDir(t);
  const localBin = path.join(tmp, 'home', '.local', 'bin');
  const localAppData = path.join(tmp, 'home', 'AppData', 'Local');
  const releaseApp = path.join(localAppData, 'harness-mgr', 'app');
  const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');

  // Case A: legacy release v2.8.1 active shadows npm v2.9.0 -> recommends npm [2]
  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.1', mode: 'release' });
  const shims = createWindowsLegacyReleaseShim(localBin, releaseEntry);
  const npm = createWindowsNpmGlobalInstall(npmBin, { version: '2.9.0' });

  const hygiene = checkHmInstallHygiene({
    pathEnv: `${localBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    localAppDataDir: localAppData,
    env: {},
  });
  const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');

  const plan = await planHmShadowedFix(item, { platform: 'win32', currentEntryPath: npm.entry });
  assert.equal(plan.ok, true);
  assert.equal(plan.status, 'planned');
  assert.equal(plan.fixTier, FIX_TIERS.CONFIRM_WITH_DIFF);
  assert.equal(plan.recommendedKeepIndex, 2);
  assert.equal(plan.kept.installType, 'npm');
  assert.equal(plan.kept.version, '2.9.0');
  assert.equal(plan.removed.length, 1);
  assert.equal(plan.removed[0].installType, 'release');
  assert.equal(plan.unambiguousAutoSafe, true);
  assert.equal(plan.configPreserved, true);

  // Explicit keepIndex=1 keeps release and plans npm uninstall
  const keepReleasePlan = await planHmShadowedFix(item, { keepIndex: 1, platform: 'win32', currentEntryPath: npm.entry });
  assert.equal(keepReleasePlan.status, 'planned');
  assert.equal(keepReleasePlan.kept.installType, 'release');
  assert.equal(keepReleasePlan.removed.length, 1);
  assert.equal(keepReleasePlan.removed[0].installType, 'npm');

  // Explicit keepPath honors path selection
  const keepByPathPlan = await planHmShadowedFix(item, { keepPath: shims.hmCmd, platform: 'win32', currentEntryPath: npm.entry });
  assert.equal(keepByPathPlan.status, 'planned');
  assert.equal(keepByPathPlan.kept.execPath, shims.hmCmd);

  // Case B: equal version tie (2.9.0 vs 2.9.0) -> prefers npm over legacy release even when release is active
  writeFile(
    path.join(releaseApp, 'package.json'),
    JSON.stringify({ name: 'harness-mgr', version: '2.9.0', bin: { hm: './bin/hm.js' } })
  );
  const tieHygiene = checkHmInstallHygiene({
    pathEnv: `${localBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    localAppDataDir: localAppData,
    env: {},
  });
  const tiePlan = await planHmShadowedFix(tieHygiene.items[0], { platform: 'win32', currentEntryPath: npm.entry });
  assert.equal(tiePlan.kept.installType, 'npm', 'npm must win equal-semver tie over legacy release');
  assert.equal(tiePlan.unambiguousAutoSafe, true);

  // Case C: two npm installs with same version -> ambiguous for unattended --yes
  const npmBin2 = path.join(tmp, 'home', 'npm2');
  createWindowsNpmGlobalInstall(npmBin2, { version: '2.9.0' });
  const ambigHygiene = checkHmInstallHygiene({
    pathEnv: `${npmBin};${npmBin2}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    env: {},
  });
  const ambigPlan = await planHmShadowedFix(ambigHygiene.items[0], { platform: 'win32', currentEntryPath: npm.entry });
  assert.equal(ambigPlan.status, 'planned');
  assert.equal(ambigPlan.unambiguousAutoSafe, false);
  assert.match(ambigPlan.autoYesUnsafeReason || '', /equal version/i);
});

// ── 4. Safe execution removes legacy release shims + app/ while preserving config.json & backups ──
test('#362: executeHmShadowedFix removes legacy release shims and app/ while preserving config.json and backups', async (t) => {
  const tmp = makeTempDir(t);
  const localBin = path.join(tmp, 'home', '.local', 'bin');
  const localAppData = path.join(tmp, 'home', 'AppData', 'Local');
  const stateDir = path.join(localAppData, 'harness-mgr');
  const releaseApp = path.join(stateDir, 'app');
  const configPath = writeFile(path.join(stateDir, 'config.json'), JSON.stringify({ theme: 'tokyo-night' }));
  const backupFile = writeFile(path.join(stateDir, 'backups', 'snap-1.json'), '{"ok":true}');
  const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');

  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.1', mode: 'release' });
  const shims = createWindowsLegacyReleaseShim(localBin, releaseEntry, { includeMjs: true, includePs1: false });
  const npm = createWindowsNpmGlobalInstall(npmBin, { version: '2.9.0' });

  const hygiene = checkHmInstallHygiene({
    pathEnv: `${localBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    localAppDataDir: localAppData,
    env: {},
  });
  const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');
  const plan = await planDoctorFix(item, { platform: 'win32', currentEntryPath: npm.entry });
  assert.equal(plan.status, 'planned');

  const res = await applyDoctorFix(plan, { platform: 'win32' });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.status, 'applied');
  assert.equal(res.configPreserved, true);
  assert.equal(res.kept.execPath, npm.hmCmd);
  assert.equal(res.removed.length, 1);

  // Legacy shims and release app/ dir are gone
  assert.equal(fs.existsSync(shims.hmCmd), false);
  assert.equal(fs.existsSync(shims.hmShimJson), false);
  assert.equal(fs.existsSync(shims.hmShimMjs), false);
  assert.equal(fs.existsSync(releaseApp), false);

  // User config.json, backups, parent harness-mgr dir, and kept npm install are intact
  assert.equal(fs.existsSync(stateDir), true);
  assert.equal(fs.existsSync(configPath), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), { theme: 'tokyo-night' });
  assert.equal(fs.existsSync(backupFile), true);
  assert.equal(fs.existsSync(npm.hmCmd), true);
  assert.equal(fs.existsSync(npm.entry), true);
});

// ── 5. POSIX wrapper + app/ removal preserves ~/.config/harness-mgr/config.json ──
test('#362: POSIX legacy release wrapper and app/ removal preserves config.json', async (t) => {
  const tmp = makeTempDir(t);
  const homeDir = path.join(tmp, 'home');
  const localBin = path.join(homeDir, '.local', 'bin');
  const releaseApp = path.join(homeDir, '.local', 'share', 'harness-mgr', 'app');
  const configPath = writeFile(path.join(homeDir, '.config', 'harness-mgr', 'config.json'), '{"theme":"nord"}');
  const npmPrefix = path.join(tmp, 'usr-local');
  const npmBin = path.join(npmPrefix, 'bin');
  const npmPkgDir = path.join(npmPrefix, 'lib', 'node_modules', 'harness-mgr');

  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.0', mode: 'release' });
  const wrapperPath = createPosixLegacyWrapper(localBin, releaseEntry);
  const npmEntry = createFakeHmPackage(npmPkgDir, { version: '2.9.0', mode: 'npm' });
  const npmBinScript = writeFile(
    path.join(npmBin, 'hm'),
    `#!/usr/bin/env sh\nexec node '${npmEntry.replace(/'/g, "'\\''")}' "$@"\n`,
    0o755
  );

  const hygiene = checkHmInstallHygiene({
    validDirs: [localBin, npmBin],
    platform: 'linux',
    homeDir,
    env: {},
  });
  const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');
  assert.ok(item, 'Expected POSIX hm-shadowed item');

  const plan = await planHmShadowedFix(item, { platform: 'linux', homeDir, currentEntryPath: npmEntry });
  assert.equal(plan.status, 'planned');
  assert.equal(plan.kept.execPath, npmBinScript);

  const res = await executeHmShadowedFix(plan, { platform: 'linux' });
  assert.equal(res.ok, true, res.error);
  assert.equal(fs.existsSync(wrapperPath), false);
  assert.equal(fs.existsSync(releaseApp), false);
  assert.equal(fs.existsSync(configPath), true);
  assert.equal(fs.existsSync(npmBinScript), true);
});

// ── 6. Verified npm uninstall uses shell: false with --prefix ──
test('#362: removing shadowed npm install invokes npm uninstall -g --prefix with shell: false', async (t) => {
  const tmp = makeTempDir(t);
  const localBin = path.join(tmp, 'home', '.local', 'bin');
  const localAppData = path.join(tmp, 'home', 'AppData', 'Local');
  const releaseApp = path.join(localAppData, 'harness-mgr', 'app');
  const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');

  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.9.1', mode: 'release' });
  createWindowsLegacyReleaseShim(localBin, releaseEntry);
  createWindowsNpmGlobalInstall(npmBin, { version: '2.8.0' });

  const hygiene = checkHmInstallHygiene({
    pathEnv: `${localBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    localAppDataDir: localAppData,
    env: {},
  });
  const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');

  const plan = await planHmShadowedFix(item, { platform: 'win32', currentEntryPath: releaseEntry });
  assert.equal(plan.status, 'planned');
  assert.equal(plan.kept.installType, 'release');
  assert.equal(plan.removed[0].installType, 'npm');

  const calls = [];
  const res = await executeHmShadowedFix(plan, {
    platform: 'win32',
    runCommand: async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { ok: true, code: 0 };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'npm');
  assert.deepEqual(calls[0].args, ['uninstall', '-g', '--prefix', npmBin, 'harness-mgr']);
  assert.equal(calls[0].opts.shell, false);
});

// ── 7. Refuses removing git checkout, manual install, sole install, and handles EBUSY safely ──
test('#362: refuses git checkout, manual binary, sole install, and handles EBUSY without half-deleting', async (t) => {
  const tmp = makeTempDir(t);

  // 7a. Sole install refused
  const solePlan = await planHmShadowedFix({
    kind: 'hm-shadowed',
    activeInstall: { execPath: path.join(tmp, 'hm.cmd'), installType: 'npm', version: '2.9.0' },
    shadowedInstalls: [],
  });
  assert.equal(solePlan.status, 'skipped');
  assert.match(solePlan.reason || '', /sole installation|Fewer than 2/i);

  // 7b. Git checkout + manual binary -> neither removable
  const gitRepo = path.join(tmp, 'src', 'harness-mgr');
  const gitEntry = createFakeHmPackage(gitRepo, { version: '2.9.1', mode: 'git' });
  const gitBin = path.join(tmp, 'git-bin');
  const gitLauncher = writeFile(
    path.join(gitBin, 'hm.cmd'),
    `@echo off\r\nnode "${gitEntry}" %*\r\n`
  );
  const manualBin = path.join(tmp, 'manual-bin');
  const manualLauncher = writeFile(path.join(manualBin, 'hm.cmd'), '@echo off\r\necho custom\r\n');

  const gitManualItem = {
    kind: 'hm-shadowed',
    key: 'hm-shadowed:path',
    activeInstall: {
      execPath: gitLauncher,
      binDir: gitBin,
      entryPath: gitEntry,
      installDir: gitRepo,
      installType: 'git',
      version: '2.9.1',
      shims: [gitLauncher],
    },
    shadowedInstalls: [
      {
        execPath: manualLauncher,
        binDir: manualBin,
        installDir: null,
        installType: 'manual',
        version: null,
        shims: [manualLauncher],
      },
    ],
    platform: 'win32',
  };
  assert.equal(isItemAutoFixable(gitManualItem), false);
  const gitManualPlan = await planHmShadowedFix(gitManualItem, { platform: 'win32', currentEntryPath: gitEntry });
  assert.equal(gitManualPlan.status, 'skipped');
  assert.equal(gitManualPlan.removed.length, 0);
  assert.equal(gitManualPlan.unambiguousAutoSafe, false);
  assert.ok(gitManualPlan.manualGuidance.length > 0);
  assert.equal(fs.existsSync(gitEntry), true);
  assert.equal(fs.existsSync(manualLauncher), true);

  // 7c. EBUSY on shim unlink aborts BEFORE removing app/ (no half-deleted state)
  const localBin = path.join(tmp, '.local', 'bin');
  const localAppData = path.join(tmp, 'AppData', 'Local');
  const releaseApp = path.join(localAppData, 'harness-mgr', 'app');
  const npmBin = path.join(tmp, 'npm');
  const relEntry = createFakeHmPackage(releaseApp, { version: '2.8.1', mode: 'release' });
  const shims = createWindowsLegacyReleaseShim(localBin, relEntry);
  const npm = createWindowsNpmGlobalInstall(npmBin, { version: '2.9.0' });

  const hygiene = checkHmInstallHygiene({
    pathEnv: `${localBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    localAppDataDir: localAppData,
    env: {},
  });
  const busyItem = hygiene.items.find((it) => it.kind === 'hm-shadowed');
  const busyPlan = await planHmShadowedFix(busyItem, { platform: 'win32', currentEntryPath: relEntry });
  assert.equal(busyPlan.status, 'planned');
  assert.ok(busyPlan.warnings.some((w) => /currently running hm process/i.test(w)));

  const busyRes = await executeHmShadowedFix(busyPlan, {
    platform: 'win32',
    unlinkFile: () => {
      const err = new Error('resource busy or locked');
      /** @type {any} */ (err).code = 'EBUSY';
      throw err;
    },
  });
  assert.equal(busyRes.ok, false);
  assert.match(busyRes.error || '', /EBUSY/);
  assert.equal(fs.existsSync(releaseApp), true, 'app/ dir must NOT be deleted when shim unlink hits EBUSY');
  assert.equal(fs.existsSync(shims.hmCmd), true);
  assert.equal(fs.existsSync(npm.hmCmd), true);
});

// ── 8. CLI integration: --dry-run, --json, --no-input exit code 2, --yes safety gate, interactive TTY ──
test('#362: CLI runDoctorFixCli handles --dry-run, --json, --no-input exit 2, --yes, and interactive chooser', async (t) => {
  const tmp = makeTempDir(t);
  const localBin = path.join(tmp, 'home', '.local', 'bin');
  const localAppData = path.join(tmp, 'home', 'AppData', 'Local');
  const stateDir = path.join(localAppData, 'harness-mgr');
  const releaseApp = path.join(stateDir, 'app');
  const configPath = writeFile(path.join(stateDir, 'config.json'), '{"preserved":true}');
  const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');

  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.1', mode: 'release' });
  const shims = createWindowsLegacyReleaseShim(localBin, releaseEntry);
  const npm = createWindowsNpmGlobalInstall(npmBin, { version: '2.9.0' });

  const makeDiag = () => {
    const hygiene = checkHmInstallHygiene({
      pathEnv: `${localBin};${npmBin}`,
      platform: 'win32',
      pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
      localAppDataDir: localAppData,
      env: {},
    });
    return { items: hygiene.items, hmInstall: hygiene };
  };

  const captureLogs = async (fn) => {
    const out = [];
    const origLog = console.log;
    console.log = (...args) => out.push(args.join(' '));
    const prevCode = process.exitCode;
    process.exitCode = 0;
    try {
      await fn();
      return { stdout: out.join('\n'), exitCode: process.exitCode };
    } finally {
      console.log = origLog;
      process.exitCode = prevCode;
    }
  };

  // 8a. --dry-run --json mutates nothing and emits kept/removed/skipped/dryRun/configPreserved
  const dryRes = await captureLogs(() =>
    runDoctorFixCli(
      { flags: new Set(['--fix', '--dry-run', '--json']), noInput: true, isInteractive: () => false },
      {
        diagnostics: makeDiag(),
        effectiveFormat: 'json',
        targetCwd: tmp,
        kindFilter: 'hm-shadowed',
        safeOnly: false,
        dryRun: true,
        assumeYes: false,
        formatBytes: (b) => `${b} B`,
      }
    )
  );
  assert.equal(dryRes.exitCode, 0);
  const dryJson = JSON.parse(dryRes.stdout);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.configPreserved, true);
  assert.equal(dryJson.kept.installType, 'npm');
  assert.equal(dryJson.removed.length, 1);
  assert.equal(dryJson.removed[0].installType, 'release');
  assert.equal(Array.isArray(dryJson.skipped), true);
  assert.equal(fs.existsSync(shims.hmCmd), true, '--dry-run must not delete shims');
  assert.equal(fs.existsSync(releaseApp), true, '--dry-run must not delete app/');

  // 8b. Non-interactive (--no-input) without --yes refuses with exit code 2 (CONFIRMATION_REQUIRED)
  await assert.rejects(
    () =>
      runDoctorFixCli(
        { flags: new Set(['--fix', '--no-input']), noInput: true, isInteractive: () => false },
        {
          diagnostics: makeDiag(),
          effectiveFormat: 'text',
          targetCwd: tmp,
          kindFilter: 'hm-shadowed',
          safeOnly: false,
          dryRun: false,
          assumeYes: false,
          formatBytes: (b) => `${b} B`,
        }
      ),
    (err) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.exitCode, 2);
      assert.equal(err.code, 'CONFIRMATION_REQUIRED');
      assert.ok(err.hint && err.hint.includes('--yes'));
      return true;
    }
  );
  assert.equal(fs.existsSync(shims.hmCmd), true);

  // 8c. Interactive TTY chooser: prompts for KEEP choice + confirmation; cancellation mutates nothing
  const promptCalls = [];
  await captureLogs(() =>
    runDoctorFixCli(
      {
        flags: new Set(['--fix']),
        isInteractive: () => true,
        promptLine: async (q) => {
          promptCalls.push(q);
          return '2'; // Keep npm
        },
        promptConfirm: async (q) => {
          promptCalls.push(q);
          return false; // Cancel
        },
      },
      {
        diagnostics: makeDiag(),
        effectiveFormat: 'text',
        targetCwd: tmp,
        kindFilter: 'hm-shadowed',
        safeOnly: false,
        dryRun: false,
        assumeYes: false,
        formatBytes: (b) => `${b} B`,
      }
    )
  );
  assert.equal(promptCalls.length, 2);
  assert.equal(fs.existsSync(shims.hmCmd), true, 'Declining confirmation must not mutate disk');

  // 8d. Non-interactive with --yes + --json applies unambiguous removal and preserves config.json
  const yesRes = await captureLogs(() =>
    runDoctorFixCli(
      { flags: new Set(['--fix', '--yes', '--json']), noInput: true, isInteractive: () => false },
      {
        diagnostics: makeDiag(),
        effectiveFormat: 'json',
        targetCwd: tmp,
        kindFilter: 'hm-shadowed',
        safeOnly: false,
        dryRun: false,
        assumeYes: true,
        formatBytes: (b) => `${b} B`,
      }
    )
  );
  assert.equal(yesRes.exitCode, 0);
  const yesJson = JSON.parse(yesRes.stdout);
  assert.equal(yesJson.ok, true);
  assert.equal(yesJson.dryRun, false);
  assert.equal(yesJson.configPreserved, true);
  assert.equal(yesJson.kept.execPath, npm.hmCmd);
  assert.equal(yesJson.removed.length, 1);
  assert.equal(fs.existsSync(shims.hmCmd), false);
  assert.equal(fs.existsSync(releaseApp), false);
  assert.equal(fs.existsSync(configPath), true);

  // 8e. --yes refuses cleanly when an unremovable git install is present
  const gitRepo = path.join(tmp, 'repo');
  const gitEntry = createFakeHmPackage(gitRepo, { version: '2.8.0', mode: 'git' });
  const gitBin = path.join(tmp, 'git-bin');
  const gitLauncher = writeFile(path.join(gitBin, 'hm.cmd'), `@echo off\r\nnode "${gitEntry}" %*\r\n`);
  const mixedDiag = {
    items: [
      {
        kind: 'hm-shadowed',
        key: 'hm-shadowed:path',
        activeInstall: {
          execPath: npm.hmCmd,
          binDir: npmBin,
          entryPath: npm.entry,
          installDir: npm.pkgDir,
          installType: 'npm',
          pkgInfo: { name: 'harness-mgr', version: '2.9.0' },
          version: '2.9.0',
          shims: [npm.hmCmd],
        },
        shadowedInstalls: [
          {
            execPath: gitLauncher,
            binDir: gitBin,
            entryPath: gitEntry,
            installDir: gitRepo,
            installType: 'git',
            version: '2.8.0',
            shims: [gitLauncher],
          },
        ],
        platform: 'win32',
      },
    ],
  };
  await assert.rejects(
    () =>
      runDoctorFixCli(
        { flags: new Set(['--fix', '--yes']), noInput: true, isInteractive: () => false },
        {
          diagnostics: mixedDiag,
          effectiveFormat: 'text',
          targetCwd: tmp,
          kindFilter: 'hm-shadowed',
          safeOnly: false,
          dryRun: false,
          assumeYes: true,
          formatBytes: (b) => `${b} B`,
        }
      ),
    (err) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.exitCode, 1);
      assert.equal(err.code, 'UNSAFE_HM_SHADOWED_FIX');
      return true;
    }
  );
  assert.equal(fs.existsSync(gitEntry), true);
});

// ── 9. TUI Doctor fix dispatch for hm-shadowed (chooser -> confirm -> apply -> refresh) ──
test('#362: TUI Doctor dispatches hm-shadowed chooser, confirm modal, execution, and refresh', async (t) => {
  const tmp = makeTempDir(t);
  const localBin = path.join(tmp, 'home', '.local', 'bin');
  const localAppData = path.join(tmp, 'home', 'AppData', 'Local');
  const stateDir = path.join(localAppData, 'harness-mgr');
  const releaseApp = path.join(stateDir, 'app');
  const configPath = writeFile(path.join(stateDir, 'config.json'), '{"tui":true}');
  const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');

  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.1', mode: 'release' });
  const shims = createWindowsLegacyReleaseShim(localBin, releaseEntry);
  const npm = createWindowsNpmGlobalInstall(npmBin, { version: '2.9.0' });

  const hygiene = checkHmInstallHygiene({
    pathEnv: `${localBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    localAppDataDir: localAppData,
    env: {},
  });
  const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');
  assert.ok(item);

  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'hm-shadowed', status: 'planned' }), true);

  // Inspector renders hm-shadowed details + action hint
  const inspectorLines = buildDoctorInspectorPanel({ inspectorScroll: 0 }, item, 72, 20);
  const inspectorText = stripAnsi(inspectorLines.join('\n'));
  assert.match(inspectorText, /Multiple hm Installs/);
  assert.match(inspectorText, /choose kept & fix/);
  assert.match(inspectorText, /config\.json/);

  let refreshCount = 0;
  let renderCount = 0;
  const state = {
    picker: null,
    confirm: null,
    textModal: null,
    statusMessage: '',
    harnesses: [],
    artifacts: [],
  };
  const runtime = { exited: false };
  const actions = createTuiActions({
    state,
    runtime,
    services: {},
    core: {
      render: () => {
        renderCount++;
      },
      setNotice: (_kind, msg) => {
        state.statusMessage = msg;
      },
      refreshAll: async () => {
        refreshCount++;
      },
      runInModal: async (_title, fn) => fn(() => {}, new AbortController().signal),
    },
  });
  const actionMenu = createActionMenuController({
    state,
    actions,
    services: {},
    core: {
      render: () => {
        renderCount++;
      },
      setNotice: (_kind, msg) => {
        state.statusMessage = msg;
      },
      runInModal: async (_title, fn) => fn(() => {}, new AbortController().signal),
    },
  });

  // Step 1: triggering fix opens chooser modal pre-selecting recommended npm copy [2] (index 1)
  await actions.confirmApplyDoctorItemFix(item);
  assert.ok(state.picker, 'Expected chooser modal state.picker to open');
  assert.equal(state.picker.kind, 'hm-shadowed');
  assert.equal(state.picker.copies.length, 2);
  assert.equal(state.picker.selected, 1, 'Recommended npm copy should be pre-selected');

  // Picker modal renders cleanly with recommended marker
  const pickerLines = buildDedupePickerModal(state.picker, 84, 20);
  const pickerText = stripAnsi(pickerLines.join('\n'));
  assert.match(pickerText, /Resolve Shadowed hm Installs/);
  assert.match(pickerText, /\[recommended\]/);

  // Step 2: confirming picker selection opens destructive confirm modal (Cancel preselected)
  await actionMenu.confirmDedupeSelection(state.picker);
  assert.equal(state.picker, null);
  assert.ok(state.confirm, 'Expected destructive Tier 2 confirm modal');
  assert.equal(state.confirm.destructive, true);
  assert.equal(state.confirm.selected, 1, 'Cancel must be preselected');
  const confirmText = stripAnsi(state.confirm.lines.join('\n'));
  assert.match(confirmText, /KEEP:/);
  assert.match(confirmText, /REMOVE:/);
  assert.match(confirmText, /config\.json/);

  // Step 3: confirming executes cleanup, preserves config.json, and refreshes Doctor diagnostics
  await state.confirm.onConfirm();
  assert.equal(fs.existsSync(shims.hmCmd), false);
  assert.equal(fs.existsSync(releaseApp), false);
  assert.equal(fs.existsSync(configPath), true);
  assert.equal(fs.existsSync(npm.hmCmd), true);
  assert.equal(refreshCount, 1);
  assert.ok(renderCount > 0);
});

// ── 10. Codex R1 #1: Reject stale keep selection & revalidate kept target before deleting ──
test('#362 R1 #1: rejects stale keep selection and aborts execution if kept entry or symlink vanished', async (t) => {
  const tmp = makeTempDir(t);
  const localBin = path.join(tmp, 'home', '.local', 'bin');
  const localAppData = path.join(tmp, 'home', 'AppData', 'Local');
  const releaseApp = path.join(localAppData, 'harness-mgr', 'app');
  const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');

  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.1', mode: 'release' });
  const shims = createWindowsLegacyReleaseShim(localBin, releaseEntry);
  const npm = createWindowsNpmGlobalInstall(npmBin, { version: '2.9.0' });

  const staleItem = {
    kind: 'hm-shadowed',
    key: 'hm-shadowed:path',
    platform: 'win32',
    activeInstall: {
      execPath: shims.hmCmd,
      binDir: localBin,
      entryPath: releaseEntry,
      installDir: releaseApp,
      installType: 'release',
      shimKind: 'hm-installer-shim',
      version: '2.8.1',
      stale: true,
      hasVerifiedReleaseMarker: true,
      ownedShimFiles: [shims.hmCmd, shims.hmShimJson, shims.hmShimMjs, shims.hmShimPs1],
      shims: [shims.hmCmd],
    },
    shadowedInstalls: [
      {
        execPath: npm.hmCmd,
        binDir: npmBin,
        entryPath: npm.entry,
        installDir: npm.pkgDir,
        installType: 'npm',
        pkgInfo: { name: 'harness-mgr', version: '2.9.0' },
        version: '2.9.0',
        stale: false,
        shims: [npm.hmCmd],
      },
    ],
  };

  // Explicit keepIndex / keepPath / keepType targeting stale install must fail safely
  for (const opts of [{ keepIndex: 1 }, { keepPath: shims.hmCmd }, { keepType: 'release' }]) {
    const p = await planHmShadowedFix(staleItem, { platform: 'win32', ...opts });
    assert.equal(p.ok, false);
    assert.equal(p.status, 'failed');
    assert.deepEqual(p.removed, []);
    assert.match(p.error || '', /stale|broken/i);
  }

  // Default recommendation when ALL installs are stale must also fail safely
  const allStaleItem = {
    ...staleItem,
    shadowedInstalls: [{ ...staleItem.shadowedInstalls[0], stale: true }],
  };
  const allStalePlan = await planHmShadowedFix(allStaleItem, { platform: 'win32' });
  assert.equal(allStalePlan.ok, false);
  assert.equal(allStalePlan.status, 'failed');
  assert.deepEqual(allStalePlan.removed, []);

  // Revalidate kept entryPath before deleting anything: vanish kept bin/hm.js after planning
  const hygiene = checkHmInstallHygiene({
    pathEnv: `${localBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    localAppDataDir: localAppData,
    env: {},
  });
  const plan = await planHmShadowedFix(hygiene.items[0], { platform: 'win32', currentEntryPath: npm.entry });
  assert.equal(plan.status, 'planned');
  assert.equal(plan.kept.execPath, npm.hmCmd);

  fs.unlinkSync(npm.entry); // Kept launcher hm.cmd still exists, but its target entryPath vanished!
  const execRes = await executeHmShadowedFix(plan, { platform: 'win32' });
  assert.equal(execRes.ok, false);
  assert.equal(execRes.status, 'failed');
  assert.deepEqual(execRes.removed, []);
  assert.match(execRes.error || '', /entry point no longer exists|target changed or is missing/i);
  assert.equal(fs.existsSync(shims.hmCmd), true, 'Shadowed shim must NOT be deleted when kept entry vanished');
  assert.equal(fs.existsSync(releaseApp), true, 'Shadowed app/ must NOT be deleted when kept entry vanished');

  // Revalidate kept dangling symlink before deleting anything
  const keptSymlinkDir = path.join(tmp, 'kept-link-bin');
  const keptRealPkg = path.join(tmp, 'kept-real-pkg');
  const keptRealEntry = createFakeHmPackage(keptRealPkg, { version: '2.9.5', mode: 'git' });
  fs.mkdirSync(keptSymlinkDir, { recursive: true });
  const keptLink = path.join(keptSymlinkDir, 'hm');
  let canSymlink = true;
  try {
    fs.symlinkSync(keptRealEntry, keptLink, 'file');
  } catch {
    canSymlink = false;
  }
  if (canSymlink) {
    const linkPlan = await planHmShadowedFix(
      {
        kind: 'hm-shadowed',
        key: 'hm-shadowed:path',
        platform: 'win32',
        activeInstall: {
          execPath: shims.hmCmd,
          binDir: localBin,
          entryPath: releaseEntry,
          installDir: releaseApp,
          installType: 'release',
          shimKind: 'hm-installer-shim',
          version: '2.8.1',
          hasVerifiedReleaseMarker: true,
          ownedShimFiles: [shims.hmCmd, shims.hmShimJson, shims.hmShimMjs, shims.hmShimPs1],
          shims: [shims.hmCmd],
        },
        shadowedInstalls: [
          {
            execPath: keptLink,
            binDir: keptSymlinkDir,
            entryPath: keptRealEntry,
            installDir: keptRealPkg,
            installType: 'git',
            version: '2.9.5',
            isSymlink: true,
            shims: [keptLink],
          },
        ],
      },
      { platform: 'win32', currentEntryPath: keptRealEntry }
    );
    assert.equal(linkPlan.status, 'planned');
    fs.unlinkSync(keptRealEntry); // keptLink is now a dangling symlink (lstat succeeds, realpath/stat fails)
    const linkExec = await executeHmShadowedFix(linkPlan, { platform: 'win32' });
    assert.equal(linkExec.ok, false);
    assert.equal(linkExec.status, 'failed');
    assert.deepEqual(linkExec.removed, []);
    assert.match(linkExec.error || '', /dangling|vanished/i);
    assert.equal(fs.existsSync(shims.hmCmd), true);
  }
});

// ── 11. Codex R1 #2: Protect HM_CONFIG_DIR inside npm package dir during planning & execution ──
test('#362 R1 #2: blocks npm uninstall when HM_CONFIG_DIR resolves inside npm package directory', async (t) => {
  const tmp = makeTempDir(t);
  const localBin = path.join(tmp, 'home', '.local', 'bin');
  const localAppData = path.join(tmp, 'home', 'AppData', 'Local');
  const releaseApp = path.join(localAppData, 'harness-mgr', 'app');
  const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');

  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.9.1', mode: 'release' });
  createWindowsLegacyReleaseShim(localBin, releaseEntry);
  const npm = createWindowsNpmGlobalInstall(npmBin, { version: '2.8.0' });
  const nestedConfigDir = path.join(npm.pkgDir, 'user-config');
  fs.mkdirSync(nestedConfigDir, { recursive: true });

  const hygiene = checkHmInstallHygiene({
    pathEnv: `${localBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    localAppDataDir: localAppData,
    env: { HM_CONFIG_DIR: nestedConfigDir },
  });
  const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');
  assert.ok(item);

  // Planning-time guard: marks npm unremovable with clear reason and no destructive manual command
  const blockedPlan = await planHmShadowedFix(item, {
    platform: 'win32',
    currentEntryPath: releaseEntry,
    env: { HM_CONFIG_DIR: nestedConfigDir },
  });
  assert.equal(blockedPlan.status, 'skipped');
  assert.equal(blockedPlan.removed.length, 0);
  assert.equal(blockedPlan.skipped.length, 1);
  assert.equal(blockedPlan.skipped[0].removable, false);
  assert.match(blockedPlan.skipped[0].unremovableReason || '', /config\/backups|removal root/i);
  assert.equal(
    blockedPlan.skipped[0].manualCommands.some((c) => c.command && /npm uninstall/i.test(c.command)),
    false,
    'Blocked npm install must not emit destructive npm uninstall manual command'
  );

  // Execution-time guard: plan created with safe env, then HM_CONFIG_DIR points inside npm pkg dir at execution
  const safePlan = await planHmShadowedFix(item, {
    platform: 'win32',
    currentEntryPath: releaseEntry,
    env: {},
  });
  assert.equal(safePlan.status, 'planned');
  let invoked = false;
  const execRes = await executeHmShadowedFix(safePlan, {
    platform: 'win32',
    env: { HM_CONFIG_DIR: nestedConfigDir },
    runCommand: async () => {
      invoked = true;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(invoked, false, 'npm uninstall must NOT run when HM_CONFIG_DIR resolves inside removal root');
  assert.equal(execRes.ok, false);
  assert.match(execRes.error || '', /config\/backups|removal root/i);
});

// ── 12. Codex R1 #3 & #6: Overlap-skipped omits destructive manualCommands; separate brew prefixes allowed ──
test('#362 R1 #3 & #6: compares Homebrew prefixes and strips destructive uninstall commands from overlap-skipped guidance', async (t) => {
  const armKeg = {
    execPath: '/opt/homebrew/bin/hm',
    binDir: '/opt/homebrew/bin',
    entryPath: '/opt/homebrew/Cellar/harness-mgr/2.9.0/bin/hm',
    installDir: '/opt/homebrew/Cellar/harness-mgr/2.9.0',
    installType: 'homebrew',
    version: '2.9.0',
    shims: ['/opt/homebrew/bin/hm'],
  };
  const intelKeg = {
    execPath: '/usr/local/bin/hm',
    binDir: '/usr/local/bin',
    entryPath: '/usr/local/Cellar/harness-mgr/2.8.0/bin/hm',
    installDir: '/usr/local/Cellar/harness-mgr/2.8.0',
    installType: 'homebrew',
    version: '2.8.0',
    shims: ['/usr/local/bin/hm'],
  };
  const armOlderKeg = {
    execPath: '/opt/homebrew/Cellar/harness-mgr/2.8.0/bin/hm',
    binDir: '/opt/homebrew/Cellar/harness-mgr/2.8.0/bin',
    entryPath: '/opt/homebrew/Cellar/harness-mgr/2.8.0/bin/hm',
    installDir: '/opt/homebrew/Cellar/harness-mgr/2.8.0',
    installType: 'homebrew',
    version: '2.8.0',
    shims: ['/opt/homebrew/Cellar/harness-mgr/2.8.0/bin/hm'],
  };

  // The kept launcher and entry exist in this scenario, regardless of the Homebrew version on the host.
  const fixtureEntry = createFakeHmPackage(makeTempDir(t), { version: armKeg.version, mode: 'homebrew' });
  for (const method of ['lstatSync', 'statSync']) {
    const original = fs[method];
    t.mock.method(fs, method, (target, ...args) =>
      original(target === armKeg.execPath || target === armKeg.entryPath ? fixtureEntry : target, ...args)
    );
  }

  const mockDeriveBrew = (entry) => {
    const dir = String(entry.installDir || '');
    if (dir.startsWith('/opt/homebrew/')) return '/opt/homebrew/bin/brew';
    if (dir.startsWith('/usr/local/')) return '/usr/local/bin/brew';
    return null;
  };

  // Direct overlap check: Intel /usr/local vs ARM /opt/homebrew -> allowed (null)
  assert.equal(
    doesHmRemovalOverlapKeep(
      { actions: [{ kind: 'brew-uninstall', brewBin: '/usr/local/bin/brew', cmd: '/usr/local/bin/brew' }] },
      armKeg,
      false
    ),
    null
  );
  // Direct overlap check: same /opt/homebrew prefix -> refused
  assert.match(
    doesHmRemovalOverlapKeep(
      { actions: [{ kind: 'brew-uninstall', brewBin: '/opt/homebrew/bin/brew', cmd: '/opt/homebrew/bin/brew' }] },
      armKeg,
      false
    ) || '',
    /\/opt\/homebrew/
  );
  // Direct overlap check: unverified brew prefix -> fail closed
  assert.ok(
    doesHmRemovalOverlapKeep({ actions: [{ kind: 'brew-uninstall', brewBin: 'brew', cmd: 'brew' }] }, armKeg, false)
  );

  // Full planHmShadowedFix: separate ARM + Intel prefixes -> Intel keg removal planned!
  const sepPlan = await planHmShadowedFix(
    {
      kind: 'hm-shadowed',
      key: 'hm-shadowed:path',
      platform: 'darwin',
      activeInstall: armKeg,
      shadowedInstalls: [intelKeg],
    },
    { platform: 'darwin', deriveVerifiedBrewBinary: mockDeriveBrew, currentEntryPath: armKeg.entryPath }
  );
  assert.equal(sepPlan.status, 'planned');
  assert.equal(sepPlan.kept.installDir, armKeg.installDir);
  assert.equal(sepPlan.removed.length, 1);
  assert.equal(sepPlan.removed[0].actions[0].cmd, '/usr/local/bin/brew');

  // Full planHmShadowedFix: two kegs in SAME /opt/homebrew prefix -> overlap-skipped & ZERO destructive commands!
  const samePrefixPlan = await planHmShadowedFix(
    {
      kind: 'hm-shadowed',
      key: 'hm-shadowed:path',
      platform: 'darwin',
      activeInstall: armKeg,
      shadowedInstalls: [armOlderKeg],
    },
    { platform: 'darwin', deriveVerifiedBrewBinary: mockDeriveBrew, currentEntryPath: armKeg.entryPath }
  );
  assert.equal(samePrefixPlan.status, 'skipped');
  assert.equal(samePrefixPlan.removed.length, 0);
  assert.equal(samePrefixPlan.skipped.length, 1);
  assert.equal(
    samePrefixPlan.skipped[0].manualCommands.some((c) => c.command !== null),
    false,
    'Overlap-skipped record must not contain any destructive command'
  );
  assert.equal(
    /Command:\s+.*brew\s+uninstall/i.test(samePrefixPlan.manualGuidance || ''),
    false,
    'Overlap-skipped manualGuidance must NEVER emit brew uninstall command'
  );
  assert.match(samePrefixPlan.manualGuidance || '', /Adjust PATH order instead of uninstalling/i);
});

// ── 13. Codex R1 #4: Revalidate shim/symlink target against planned installation before unlinking ──
test('#362 R1 #4: aborts unlink cleanly when Windows shim or POSIX symlink was retargeted since preview', async (t) => {
  const tmp = makeTempDir(t);
  const localBin = path.join(tmp, 'home', '.local', 'bin');
  const localAppData = path.join(tmp, 'home', 'AppData', 'Local');
  const releaseApp = path.join(localAppData, 'harness-mgr', 'app');
  const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');
  const otherApp = path.join(tmp, 'other-install', 'app');

  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.1', mode: 'release' });
  const otherEntry = createFakeHmPackage(otherApp, { version: '3.0.0', mode: 'release' });
  const shims = createWindowsLegacyReleaseShim(localBin, releaseEntry);
  const npm = createWindowsNpmGlobalInstall(npmBin, { version: '2.9.0' });

  const hygiene = checkHmInstallHygiene({
    pathEnv: `${localBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    localAppDataDir: localAppData,
    env: {},
  });
  const plan = await planHmShadowedFix(hygiene.items[0], { platform: 'win32', currentEntryPath: npm.entry });
  assert.equal(plan.status, 'planned');

  // Another installer retargets hm-shim.json to a different release between preview and execution
  writeFile(shims.hmShimJson, JSON.stringify({ managedBy: 'harness-mgr-shim', entry: otherEntry }, null, 2));

  const res = await executeHmShadowedFix(plan, { platform: 'win32' });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'failed');
  assert.deepEqual(res.removed, []);
  assert.match(res.error || '', /fresh preview|no longer matches/i);
  assert.equal(fs.existsSync(shims.hmCmd), true, 'Retargeted hm.cmd must not be unlinked');
  assert.equal(fs.existsSync(shims.hmShimJson), true, 'Retargeted hm-shim.json must not be unlinked');
  assert.equal(fs.existsSync(releaseApp), true, 'app/ must not be deleted when shim revalidation failed');

  // Also test POSIX symlink retargeted after preview
  const posixBin = path.join(tmp, 'posix-bin');
  const posixApp = path.join(tmp, 'posix-share', 'harness-mgr', 'app');
  const posixEntry = createFakeHmPackage(posixApp, { version: '2.8.0', mode: 'release' });
  const keptBin = path.join(tmp, 'kept-posix', 'bin');
  const keptPkg = path.join(tmp, 'kept-posix', 'lib', 'node_modules', 'harness-mgr');
  const keptEntry = createFakeHmPackage(keptPkg, { version: '2.9.0', mode: 'npm' });
  const keptLauncher = writeFile(
    path.join(keptBin, 'hm'),
    `#!/usr/bin/env sh\nexec node '${keptEntry.replace(/'/g, "'\\''")}' "$@"\n`,
    0o755
  );
  fs.mkdirSync(posixBin, { recursive: true });
  const hmLink = path.join(posixBin, 'hm');
  let canSymlink = true;
  try {
    fs.symlinkSync(posixEntry, hmLink, 'file');
  } catch {
    canSymlink = false;
  }
  if (canSymlink) {
    const symPlan = await planHmShadowedFix(
      {
        kind: 'hm-shadowed',
        key: 'hm-shadowed:path',
        platform: 'linux',
        activeInstall: {
          execPath: hmLink,
          binDir: posixBin,
          entryPath: posixEntry,
          installDir: posixApp,
          installType: 'release',
          shimKind: 'symlink',
          isSymlink: true,
          version: '2.8.0',
          hasVerifiedReleaseMarker: true,
          ownedShimFiles: [],
          shims: [hmLink],
        },
        shadowedInstalls: [
          {
            execPath: keptLauncher,
            binDir: keptBin,
            entryPath: keptEntry,
            installDir: keptPkg,
            installType: 'npm',
            pkgInfo: { name: 'harness-mgr', version: '2.9.0' },
            version: '2.9.0',
            shims: [keptLauncher],
          },
        ],
      },
      { platform: 'linux', currentEntryPath: keptEntry }
    );
    assert.equal(symPlan.status, 'planned');

    // Retarget symlink to otherEntry between preview and execution
    fs.unlinkSync(hmLink);
    fs.symlinkSync(otherEntry, hmLink, 'file');

    const symRes = await executeHmShadowedFix(symPlan, { platform: 'linux' });
    assert.equal(symRes.ok, false);
    assert.equal(symRes.status, 'failed');
    assert.deepEqual(symRes.removed, []);
    assert.match(symRes.error || '', /fresh preview|no longer matches/i);
    assert.equal(Boolean(fs.lstatSync(hmLink)), true, 'Retargeted symlink must NOT be unlinked');
    assert.equal(fs.existsSync(posixApp), true);
  }
});

// ── 14. Codex R1 #5: POSIX grouped release symlinks (hm + harness-mgr) both scheduled & unlinked ──
test('#362 R1 #5: unlinks both grouped hm and harness-mgr POSIX symlinks when ownedShimFiles is empty', async (t) => {
  const tmp = makeTempDir(t);
  const homeDir = path.join(tmp, 'home');
  const localBin = path.join(homeDir, '.local', 'bin');
  const releaseApp = path.join(homeDir, '.local', 'share', 'harness-mgr', 'app');
  const npmPrefix = path.join(tmp, 'usr-local');
  const npmBin = path.join(npmPrefix, 'bin');
  const npmPkgDir = path.join(npmPrefix, 'lib', 'node_modules', 'harness-mgr');

  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.0', mode: 'release' });
  const npmEntry = createFakeHmPackage(npmPkgDir, { version: '2.9.0', mode: 'npm' });
  const npmLauncher = writeFile(
    path.join(npmBin, 'hm'),
    `#!/usr/bin/env sh\nexec node '${npmEntry.replace(/'/g, "'\\''")}' "$@"\n`,
    0o755
  );
  fs.mkdirSync(localBin, { recursive: true });
  const hmLink = path.join(localBin, 'hm');
  const aliasLink = path.join(localBin, 'harness-mgr');
  try {
    fs.symlinkSync(releaseEntry, hmLink, 'file');
    fs.symlinkSync(releaseEntry, aliasLink, 'file');
  } catch (err) {
    t.skip(`Symlink creation unavailable on this host: ${err.code || err.message}`);
    return;
  }

  const item = {
    kind: 'hm-shadowed',
    key: 'hm-shadowed:path',
    platform: 'linux',
    activeInstall: {
      execPath: hmLink,
      binDir: localBin,
      entryPath: releaseEntry,
      installDir: releaseApp,
      installType: 'release',
      shimKind: 'symlink',
      isSymlink: true,
      version: '2.8.0',
      hasVerifiedReleaseMarker: true,
      ownedShimFiles: [],
      shims: [hmLink, aliasLink],
    },
    shadowedInstalls: [
      {
        execPath: npmLauncher,
        binDir: npmBin,
        entryPath: npmEntry,
        installDir: npmPkgDir,
        installType: 'npm',
        pkgInfo: { name: 'harness-mgr', version: '2.9.0' },
        version: '2.9.0',
        shims: [npmLauncher],
      },
    ],
  };

  const plan = await planHmShadowedFix(item, { platform: 'linux', homeDir, currentEntryPath: npmEntry });
  assert.equal(plan.status, 'planned');
  assert.equal(plan.removed.length, 1);
  const unlinkAction = plan.removed[0].actions.find((a) => a.kind === 'unlink-files');
  assert.ok(unlinkAction, 'Expected unlink-files action');
  assert.equal(unlinkAction.files.length, 2, 'Both hm and harness-mgr symlinks must be scheduled');
  assert.ok(unlinkAction.files.includes(hmLink));
  assert.ok(unlinkAction.files.includes(aliasLink));

  const res = await executeHmShadowedFix(plan, { platform: 'linux' });
  assert.equal(res.ok, true, res.error);
  assert.equal(fs.existsSync(hmLink), false, 'hm symlink must be unlinked');
  assert.equal(fs.existsSync(aliasLink), false, 'harness-mgr symlink must be unlinked');
  assert.equal(fs.existsSync(releaseApp), false, 'release app/ dir must be removed');
  assert.equal(fs.existsSync(npmLauncher), true, 'kept npm install must remain intact');
});

// ── 15. Codex R1 #7: CLI chooser offered even when default plan skipped + skipped JSON has removed: [] ──
test('#362 R1 #7: CLI offers interactive chooser when default plan skipped and reports removed: [] on skipped JSON outcomes', async (t) => {
  const tmp = makeTempDir(t);
  const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');
  const npm = createWindowsNpmGlobalInstall(npmBin, { version: '2.9.0' });
  const gitRepo = path.join(tmp, 'src', 'harness-mgr');
  const gitEntry = createFakeHmPackage(gitRepo, { version: '2.8.0', mode: 'git' });
  const gitBin = path.join(tmp, 'git-bin');
  const gitLauncher = writeFile(path.join(gitBin, 'hm.cmd'), `@echo off\r\nnode "${gitEntry}" %*\r\n`);

  const mixedDiag = {
    items: [
      {
        kind: 'hm-shadowed',
        key: 'hm-shadowed:path',
        platform: 'win32',
        activeInstall: {
          execPath: npm.hmCmd,
          binDir: npmBin,
          entryPath: npm.entry,
          installDir: npm.pkgDir,
          installType: 'npm',
          pkgInfo: { name: 'harness-mgr', version: '2.9.0' },
          version: '2.9.0',
          shims: [npm.hmCmd],
        },
        shadowedInstalls: [
          {
            execPath: gitLauncher,
            binDir: gitBin,
            entryPath: gitEntry,
            installDir: gitRepo,
            installType: 'git',
            version: '2.8.0',
            shims: [gitLauncher],
          },
        ],
      },
    ],
  };

  const captureLogs = async (fn) => {
    const out = [];
    const origLog = console.log;
    console.log = (...args) => out.push(args.join(' '));
    const prevCode = process.exitCode;
    process.exitCode = 0;
    try {
      await fn();
      return { stdout: out.join('\n'), exitCode: process.exitCode };
    } finally {
      console.log = origLog;
      process.exitCode = prevCode;
    }
  };

  // Part A: Interactive TTY with default plan skipped (npm recommended, git unremovable)
  // still offers keep chooser so user can pick [2] git and remove [1] npm!
  const prompts = [];
  const cmdCalls = [];
  await captureLogs(() =>
    runDoctorFixCli(
      {
        flags: new Set(['--fix']),
        isInteractive: () => true,
        promptLine: async (q) => {
          prompts.push(q);
          return '2'; // Choose to KEEP git checkout
        },
        promptConfirm: async (q) => {
          prompts.push(q);
          return true; // Confirm removing npm
        },
      },
      {
        diagnostics: mixedDiag,
        effectiveFormat: 'text',
        targetCwd: tmp,
        kindFilter: 'hm-shadowed',
        safeOnly: false,
        dryRun: false,
        assumeYes: false,
        formatBytes: (b) => `${b} B`,
        runCommand: async (cmd, args, opts) => {
          cmdCalls.push({ cmd, args, opts });
          return { ok: true, code: 0 };
        },
      }
    )
  );
  assert.equal(prompts.length, 2, 'Interactive TTY must prompt for keep choice and confirmation even when default plan skipped');
  assert.equal(cmdCalls.length, 1, 'Choosing git as keep must execute npm uninstall');
  assert.equal(cmdCalls[0].cmd, 'npm');
  assert.deepEqual(cmdCalls[0].args, ['uninstall', '-g', '--prefix', npmBin, 'harness-mgr']);
  assert.equal(fs.existsSync(gitEntry), true);

  // Part B: Unscoped `hm doctor --fix --yes --json` on ambiguous npm+npm pair -> skipped with removed: []
  const npmBin2 = path.join(tmp, 'home', 'npm2');
  createWindowsNpmGlobalInstall(npmBin2, { version: '2.9.0' });
  const ambigHygiene = checkHmInstallHygiene({
    pathEnv: `${npmBin};${npmBin2}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    env: {},
  });
  const ambigDiag = { items: ambigHygiene.items, hmInstall: ambigHygiene };

  const unscopedRes = await captureLogs(() =>
    runDoctorFixCli(
      { flags: new Set(['--fix', '--yes', '--json']), noInput: true, isInteractive: () => false },
      {
        diagnostics: ambigDiag,
        effectiveFormat: 'json',
        targetCwd: tmp,
        kindFilter: null,
        safeOnly: false,
        dryRun: false,
        assumeYes: true,
        formatBytes: (b) => `${b} B`,
      }
    )
  );
  assert.equal(unscopedRes.exitCode, 0);
  const unscopedJson = JSON.parse(unscopedRes.stdout);
  assert.equal(unscopedJson.applied.length, 0);
  const hmSkipped = unscopedJson.skipped.find((s) => s.kind === 'hm-shadowed');
  assert.ok(hmSkipped, 'Expected skipped hm-shadowed record in JSON');
  assert.deepEqual(hmSkipped.removed, [], 'Skipped hm-shadowed outcome must ALWAYS report removed: []');
  assert.equal(Array.isArray(hmSkipped.plannedRemovals), true);
  assert.equal(hmSkipped.plannedRemovals.length, 1, 'Preview targets should remain in plannedRemovals');
});

// ── 12. Windows npm kept launcher variants (.ps1, harness-mgr.cmd, harness-mgr.ps1, sh) ──
test('#362: executeHmShadowedFix verifies kept Windows npm launchers for hm.ps1, harness-mgr.cmd, harness-mgr.ps1, and sh', async (t) => {
  const variants = [
    {
      label: 'hm.ps1',
      fileName: 'hm.ps1',
      shimKind: 'npm-ps1',
      content: '#!/usr/bin/env pwsh\n$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n& "node" "$basedir/node_modules/harness-mgr/bin/hm.js" $args\n',
    },
    {
      label: 'harness-mgr.cmd',
      fileName: 'harness-mgr.cmd',
      shimKind: 'npm-cmd',
      content: '@ECHO off\r\n"%~dp0\\node_modules\\harness-mgr\\bin\\hm.js" %*\r\n',
    },
    {
      label: 'harness-mgr.ps1',
      fileName: 'harness-mgr.ps1',
      shimKind: 'npm-ps1',
      content: '#!/usr/bin/env pwsh\n& "node" "$PSScriptRoot/node_modules/harness-mgr/bin/hm.js" $args\n',
    },
    {
      label: 'extensionless harness-mgr',
      fileName: 'harness-mgr',
      shimKind: 'npm',
      content: '#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")\nexec node "$basedir/node_modules/harness-mgr/bin/hm.js" "$@"\n',
    },
  ];

  for (const variant of variants) {
    const tmp = makeTempDir(t);
    const localBin = path.join(tmp, 'home', '.local', 'bin');
    const localAppData = path.join(tmp, 'home', 'AppData', 'Local');
    const releaseApp = path.join(localAppData, 'harness-mgr', 'app');
    const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');
    const npmPkgDir = path.join(npmBin, 'node_modules', 'harness-mgr');

    const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.1', mode: 'release' });
    const shims = createWindowsLegacyReleaseShim(localBin, releaseEntry);
    const npmEntry = createFakeHmPackage(npmPkgDir, { version: '2.9.0', mode: 'npm' });
    const launcherPath = writeFile(path.join(npmBin, variant.fileName), variant.content);

    const releaseInstall = {
      execPath: shims.hmCmd,
      binDir: localBin,
      entryPath: releaseEntry,
      installDir: releaseApp,
      installType: 'release',
      shimKind: 'hm-installer-shim',
      version: '2.8.1',
      hasVerifiedReleaseMarker: true,
      ownedShimFiles: [shims.hmCmd, shims.hmShimJson, shims.hmShimMjs, shims.hmShimPs1],
      stale: false,
    };
    const npmInstall = {
      execPath: launcherPath,
      binDir: npmBin,
      entryPath: npmEntry,
      installDir: npmPkgDir,
      installType: 'npm',
      shimKind: variant.shimKind,
      version: '2.9.0',
      stale: false,
    };
    const item = {
      kind: 'hm-shadowed',
      key: `hm-shadowed:${variant.label}`,
      activeInstall: releaseInstall,
      shadowedInstalls: [npmInstall],
      allInstalls: [releaseInstall, npmInstall],
    };

    const plan = await planHmShadowedFix(item, {
      keepIndex: 2,
      platform: 'win32',
      localAppDataDir: localAppData,
      currentEntryPath: npmEntry,
    });
    assert.equal(plan.status, 'planned', `${variant.label} must plan cleanly`);
    const res = await executeHmShadowedFix(plan, { platform: 'win32', localAppDataDir: localAppData });
    assert.equal(res.ok, true, `${variant.label} kept npm launcher must verify cleanly: ${res.error || ''}`);
    assert.equal(fs.existsSync(shims.hmCmd), false, `${variant.label}: legacy shim must be removed`);
    assert.equal(fs.existsSync(launcherPath), true, `${variant.label}: kept npm launcher must remain intact`);
  }
});

// ── 13. PowerShell-safe quoting on EBUSY manual Remove-Item guidance (smart quotes + brackets) ──
test('#362 R2 #2: EBUSY manual Remove-Item quotes typographic single quotes and wildcard brackets with -LiteralPath', async (t) => {
  const tmp = makeTempDir(t);
  const localBin = path.join(tmp, 'home', '.local', 'bin');
  const localAppData = path.join(tmp, 'O\u2019Brien', 'tools[1]', 'AppData', 'Local');
  const releaseApp = path.join(localAppData, 'harness-mgr', 'app');
  const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');

  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.1', mode: 'release' });
  createWindowsLegacyReleaseShim(localBin, releaseEntry);
  const npm = createWindowsNpmGlobalInstall(npmBin, { version: '2.9.0' });

  const hygiene = checkHmInstallHygiene({
    pathEnv: `${localBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    localAppDataDir: localAppData,
    env: {},
  });
  const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');
  assert.ok(item);
  const plan = await planHmShadowedFix(item, {
    platform: 'win32',
    localAppDataDir: localAppData,
    currentEntryPath: npm.entry,
    env: {},
  });
  assert.equal(plan.status, 'planned');

  const res = await executeHmShadowedFix(plan, {
    platform: 'win32',
    localAppDataDir: localAppData,
    env: {},
    removeDir: () => {
      const err = new Error('EBUSY');
      err.code = 'EBUSY';
      throw err;
    },
  });
  assert.equal(res.ok, true);
  const warnMsg = (res.warnings || []).find((w) => w.includes('Remove-Item'));
  assert.ok(warnMsg, `Expected PowerShell Remove-Item manual guidance, got: ${JSON.stringify(res.warnings)}`);
  assert.ok(warnMsg.includes('Remove-Item -LiteralPath'), `Must use -LiteralPath: ${warnMsg}`);
  assert.ok(warnMsg.includes('[char]0x2019'), `Must escape typographic smart quote via [char]0x2019: ${warnMsg}`);
  const cmdPart = warnMsg.slice(warnMsg.indexOf('Remove-Item'));
  assert.equal(/[\u2018\u2019\u201a\u201b]/.test(cmdPart), false, `PowerShell command must not contain raw smart quotes: ${cmdPart}`);
  assert.ok(cmdPart.includes('tools[1]'), `Must preserve literal brackets under -LiteralPath: ${cmdPart}`);
});

// ── 14. Reclassify release directory before unlinking shims or deleting app/ ──
test('#362 R3 #2: executeHmShadowedFix refuses cleanup if release app directory becomes a git checkout after preview', async (t) => {
  const tmp = makeTempDir(t);
  const localBin = path.join(tmp, 'home', '.local', 'bin');
  const localAppData = path.join(tmp, 'home', 'AppData', 'Local');
  const releaseApp = path.join(localAppData, 'harness-mgr', 'app');
  const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');

  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.1', mode: 'release' });
  const shims = createWindowsLegacyReleaseShim(localBin, releaseEntry);
  const npm = createWindowsNpmGlobalInstall(npmBin, { version: '2.9.0' });

  const hygiene = checkHmInstallHygiene({
    pathEnv: `${localBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    localAppDataDir: localAppData,
    env: {},
  });
  const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');
  const plan = await planHmShadowedFix(item, {
    platform: 'win32',
    localAppDataDir: localAppData,
    currentEntryPath: npm.entry,
    env: {},
  });
  assert.equal(plan.status, 'planned');

  // Mutate releaseApp into a git checkout between preview and execution
  fs.mkdirSync(path.join(releaseApp, '.git'), { recursive: true });

  const res = await executeHmShadowedFix(plan, {
    platform: 'win32',
    localAppDataDir: localAppData,
    env: {},
  });
  assert.equal(res.ok, false, 'must refuse cleanup when release dir became a git checkout');
  assert.match(res.error || '', /git checkout/i);
  assert.equal(fs.existsSync(shims.hmCmd), true, 'must abort BEFORE unlinking shims');
  assert.equal(fs.existsSync(releaseApp), true, 'must NOT delete releaseApp after .git appeared');
});

// ── Codex review round 4: P1 #4, #5 and P2 #13 ──────────────────────────────

function setupWinNpmShadowFixture(t) {
  const tmp = makeTempDir(t);
  const localBin = path.join(tmp, 'home', '.local', 'bin');
  const localAppData = path.join(tmp, 'home', 'AppData', 'Local');
  const releaseApp = path.join(localAppData, 'harness-mgr', 'app');
  const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');
  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.9.1', mode: 'release' });
  createWindowsLegacyReleaseShim(localBin, releaseEntry);
  const npm = createWindowsNpmGlobalInstall(npmBin, { version: '2.8.0' });
  const hygiene = checkHmInstallHygiene({
    pathEnv: `${localBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    localAppDataDir: localAppData,
    env: {},
  });
  const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');
  return { item, releaseEntry, npm };
}

test('#362 R4 P1 #4: npm uninstall aborts when the live package identity changed or became a git checkout', async (t) => {
  const runWith = async (mutate) => {
    const { item, releaseEntry, npm } = setupWinNpmShadowFixture(t);
    const plan = await planHmShadowedFix(item, { platform: 'win32', currentEntryPath: releaseEntry });
    assert.equal(plan.status, 'planned');
    assert.equal(plan.removed[0].installType, 'npm');
    mutate(npm);
    const calls = [];
    const res = await executeHmShadowedFix(plan, {
      platform: 'win32',
      runCommand: async (cmd, args) => {
        calls.push({ cmd, args });
        return { ok: true, code: 0 };
      },
    });
    return { res, calls };
  };

  // Version changed since preview (another process upgraded the global package)
  const drift = await runWith((npm) => {
    const pkgPath = path.join(npm.pkgDir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.version = '3.0.0';
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  });
  assert.equal(drift.res.ok, false);
  assert.equal(drift.calls.length, 0, 'npm uninstall must not run after identity drift');
  assert.match(drift.res.error || '', /changed since preview \(was npm v2\.8\.0, now npm v3\.0\.0\)/);

  // Directory became a git checkout since preview
  const git = await runWith((npm) => fs.mkdirSync(path.join(npm.pkgDir, '.git')));
  assert.equal(git.res.ok, false);
  assert.equal(git.calls.length, 0);
  assert.match(git.res.error || '', /is now a git checkout/);

  // Unchanged identity still runs the uninstall
  const same = await runWith(() => {});
  assert.equal(same.res.ok, true, same.res.error);
  assert.equal(same.calls.length, 1);
});

test('#362 R4 P1 #5: a removal target inside HM_CONFIG_DIR/backups is refused; a sibling app/ is still removable', async (t) => {
  const setup = async (appRelParts, planConfigDir) => {
    const tmp = makeTempDir(t);
    const homeDir = path.join(tmp, 'home');
    const storeDir = path.join(tmp, 'store');
    fs.mkdirSync(path.join(storeDir, 'backups'), { recursive: true });
    const localBin = path.join(homeDir, '.local', 'bin');
    const releaseApp = path.join(storeDir, ...appRelParts);
    const npmPrefix = path.join(tmp, 'usr-local');
    const npmBin = path.join(npmPrefix, 'bin');
    const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.0', mode: 'release' });
    const wrapperPath = createPosixLegacyWrapper(localBin, releaseEntry);
    const npmEntry = createFakeHmPackage(path.join(npmPrefix, 'lib', 'node_modules', 'harness-mgr'), {
      version: '2.9.0',
      mode: 'npm',
    });
    writeFile(path.join(npmBin, 'hm'), `#!/usr/bin/env sh\nexec node '${npmEntry}' "$@"\n`, 0o755);
    const env = { HM_CONFIG_DIR: planConfigDir === 'store' ? storeDir : path.join(tmp, 'elsewhere') };
    const hygiene = checkHmInstallHygiene({ validDirs: [localBin, npmBin], platform: 'linux', homeDir, env });
    const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');
    assert.ok(item, 'Expected hm-shadowed item');
    const plan = await planHmShadowedFix(item, { platform: 'linux', homeDir, env, currentEntryPath: npmEntry });
    const actions = (plan.removableTargets || []).flatMap((tg) => tg.actions || []);
    return { plan, actions, releaseApp, storeDir, wrapperPath };
  };
  const hasRmdir = (actions) => actions.some((a) => a.kind === 'rmdir-release-app');

  // Sibling `app/` next to `backups/` inside the config directory stays removable
  const sibling = await setup(['app'], 'store');
  assert.equal(sibling.plan.status, 'planned');
  assert.equal(hasRmdir(sibling.actions), true, 'sibling app/ must still be scheduled for removal');

  // Plan time: app/ inside <HM_CONFIG_DIR>/backups is never scheduled for recursive removal
  const insideAtPlan = await setup(['backups', 'snap-1', 'app'], 'store');
  assert.equal(hasRmdir(insideAtPlan.actions), false);

  // Execution time: HM_CONFIG_DIR now puts the previewed target inside its backups root -> refused, nothing deleted
  const insideAtExec = await setup(['backups', 'snap-1', 'app'], 'elsewhere');
  assert.equal(hasRmdir(insideAtExec.actions), true, 'precondition: target was removable at preview');
  const res = await executeHmShadowedFix(insideAtExec.plan, {
    platform: 'linux',
    env: { HM_CONFIG_DIR: insideAtExec.storeDir },
  });
  assert.equal(res.ok, false);
  assert.match(res.error || '', /inside the hm backups directory/);
  assert.equal(fs.existsSync(insideAtExec.releaseApp), true, 'directory inside backups must not be deleted');
});

test('#362 R4 P2 #13: release dir EACCES after shim removal is reported as partial with path and recovery command', async (t) => {
  const tmp = makeTempDir(t);
  const homeDir = path.join(tmp, 'home');
  const localBin = path.join(homeDir, '.local', 'bin');
  const releaseApp = path.join(homeDir, '.local', 'share', 'harness-mgr', 'app');
  const npmPrefix = path.join(tmp, 'usr-local');
  const npmBin = path.join(npmPrefix, 'bin');
  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.0', mode: 'release' });
  const wrapperPath = createPosixLegacyWrapper(localBin, releaseEntry);
  const npmEntry = createFakeHmPackage(path.join(npmPrefix, 'lib', 'node_modules', 'harness-mgr'), {
    version: '2.9.0',
    mode: 'npm',
  });
  writeFile(path.join(npmBin, 'hm'), `#!/usr/bin/env sh\nexec node '${npmEntry}' "$@"\n`, 0o755);
  const hygiene = checkHmInstallHygiene({ validDirs: [localBin, npmBin], platform: 'linux', homeDir, env: {} });
  const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');
  const plan = await planHmShadowedFix(item, { platform: 'linux', homeDir, currentEntryPath: npmEntry });
  assert.equal(plan.status, 'planned');

  const res = await executeHmShadowedFix(plan, {
    platform: 'linux',
    removeDir: () => {
      const err = new Error('permission denied');
      /** @type {any} */ (err).code = 'EACCES';
      throw err;
    },
  });
  assert.equal(fs.existsSync(wrapperPath), false, 'shim was removed');
  assert.equal(fs.existsSync(releaseApp), true, 'release dir is still on disk');
  assert.equal(res.partial, true);
  assert.equal(res.removed.length, 1);
  assert.equal(res.removed[0].partial, true, 'target must not be reported as fully removed');
  assert.deepEqual(res.removed[0].removedDirs, []);
  assert.equal(res.leftoverDirs.length, 1);
  assert.equal(res.leftoverDirs[0].code, 'EACCES');
  assert.equal(fs.realpathSync.native(res.leftoverDirs[0].path), fs.realpathSync.native(releaseApp));
  assert.match(res.leftoverDirs[0].recoveryCommand, /^rm -rf '/);
  assert.match(res.message, /removed 0 shadowed hm install\(s\)/);
  assert.match(res.message, /1 partially removed/);
  assert.ok(res.message.includes(res.leftoverDirs[0].path), 'message carries the leftover directory path');
  assert.ok(res.message.includes(res.leftoverDirs[0].recoveryCommand), 'message carries the recovery command');
});

// ── Codex review HIGH findings: backups-located shims and release version drift ──

test('#362 Codex HIGH #2: a shim file inside HM_CONFIG_DIR/backups is never unlinked', { skip: process.platform === 'win32' }, async (t) => {
  const tmp = makeTempDir(t);
  const storeDir = path.join(tmp, 'store');
  const homeDir = path.join(storeDir, 'backups', 'snap-1', 'home');
  const localBin = path.join(homeDir, '.local', 'bin');
  const releaseApp = path.join(tmp, 'rel', 'app');
  const npmPrefix = path.join(tmp, 'usr-local');
  const npmBin = path.join(npmPrefix, 'bin');
  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.0', mode: 'release' });
  const wrapperPath = createPosixLegacyWrapper(localBin, releaseEntry);
  const npmEntry = createFakeHmPackage(path.join(npmPrefix, 'lib', 'node_modules', 'harness-mgr'), {
    version: '2.9.0',
    mode: 'npm',
  });
  writeFile(path.join(npmBin, 'hm'), `#!/usr/bin/env sh\nexec node '${npmEntry}' "$@"\n`, 0o755);
  const planEnv = { HM_CONFIG_DIR: path.join(tmp, 'elsewhere') };
  const hygiene = checkHmInstallHygiene({ validDirs: [localBin, npmBin], platform: 'linux', homeDir, env: planEnv });
  const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');
  assert.ok(item, 'Expected hm-shadowed item');
  const plan = await planHmShadowedFix(item, { platform: 'linux', homeDir, env: planEnv, currentEntryPath: npmEntry });
  assert.equal(plan.status, 'planned');
  const files = plan.removableTargets.flatMap((tg) => tg.actions || []).flatMap((a) => a.files || []);
  assert.ok(files.includes(wrapperPath), 'precondition: the wrapper was scheduled for unlink at preview');

  const unlinked = [];
  const res = await executeHmShadowedFix(plan, {
    platform: 'linux',
    env: { HM_CONFIG_DIR: storeDir },
    unlinkFile: (p) => {
      unlinked.push(p);
      fs.unlinkSync(p);
    },
  });
  assert.equal(res.ok, false);
  assert.match(res.error || '', /inside the hm backups directory/);
  assert.deepEqual(unlinked, [], 'nothing inside backups may be unlinked');
  assert.equal(fs.existsSync(wrapperPath), true, 'shim inside backups must survive');
  assert.equal(fs.existsSync(releaseApp), true, 'release app must not be removed after the refusal');
});

test('#362 Codex HIGH #4: refuses cleanup when the shadowed release changed version after preview', async (t) => {
  const setup = async () => {
    const tmp = makeTempDir(t);
    const localBin = path.join(tmp, 'home', '.local', 'bin');
    const localAppData = path.join(tmp, 'home', 'AppData', 'Local');
    const releaseApp = path.join(localAppData, 'harness-mgr', 'app');
    const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');
    const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.1', mode: 'release' });
    const shims = createWindowsLegacyReleaseShim(localBin, releaseEntry);
    const npm = createWindowsNpmGlobalInstall(npmBin, { version: '2.9.0' });
    const hygiene = checkHmInstallHygiene({
      pathEnv: `${localBin};${npmBin}`,
      platform: 'win32',
      pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
      localAppDataDir: localAppData,
      env: {},
    });
    const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');
    const opts = { platform: 'win32', localAppDataDir: localAppData, env: {} };
    const plan = await planHmShadowedFix(item, { ...opts, currentEntryPath: npm.entry });
    assert.equal(plan.status, 'planned');
    assert.equal(plan.removableTargets[0].installType, 'release');
    assert.equal(plan.removableTargets[0].version, '2.8.1');
    return { plan, opts, releaseApp, shims };
  };
  const setVersion = (releaseApp, version) => {
    const pkgPath = path.join(releaseApp, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.version = version;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  };

  // Another process upgraded the release in place between preview and apply
  const drift = await setup();
  setVersion(drift.releaseApp, '3.0.0');
  const unlinked = [];
  const driftRes = await executeHmShadowedFix(drift.plan, { ...drift.opts, unlinkFile: (p) => unlinked.push(p) });
  assert.equal(driftRes.ok, false);
  assert.match(driftRes.error || '', /changed since preview \(was release v2\.8\.1, now release v3\.0\.0\)/);
  assert.deepEqual(unlinked, [], 'must abort BEFORE unlinking shims');
  assert.equal(fs.existsSync(drift.shims.hmCmd), true);
  assert.equal(fs.existsSync(drift.releaseApp), true, 'the upgraded release must not be deleted');

  // The release lost its installer marker (no longer a verified release) -> refused as well
  const unmarked = await setup();
  fs.rmSync(path.join(unmarked.releaseApp, '.hm-installer-release.json'));
  const unmarkedRes = await executeHmShadowedFix(unmarked.plan, unmarked.opts);
  assert.equal(unmarkedRes.ok, false);
  assert.match(unmarkedRes.error || '', /changed since preview/);
  assert.equal(fs.existsSync(unmarked.shims.hmCmd), true);

  // Unchanged version still cleans up
  const same = await setup();
  const sameRes = await executeHmShadowedFix(same.plan, same.opts);
  assert.equal(sameRes.ok, true, sameRes.error);
  assert.equal(fs.existsSync(same.shims.hmCmd), false);
});

test('#362 pre-commit HIGH: release version is rechecked at the recursive delete, an absent release dir does not block shim cleanup, and brew uninstall refuses a changed keg', async (t) => {
  const setupRelease = async () => {
    const tmp = makeTempDir(t);
    const localBin = path.join(tmp, 'home', '.local', 'bin');
    const localAppData = path.join(tmp, 'home', 'AppData', 'Local');
    const releaseApp = path.join(localAppData, 'harness-mgr', 'app');
    const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');
    const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.1', mode: 'release' });
    const shims = createWindowsLegacyReleaseShim(localBin, releaseEntry);
    const npm = createWindowsNpmGlobalInstall(npmBin, { version: '2.9.0' });
    const hygiene = checkHmInstallHygiene({
      pathEnv: `${localBin};${npmBin}`,
      platform: 'win32',
      pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
      localAppDataDir: localAppData,
      env: {},
    });
    const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');
    const opts = { platform: 'win32', localAppDataDir: localAppData, env: {} };
    const plan = await planHmShadowedFix(item, { ...opts, currentEntryPath: npm.entry });
    assert.equal(plan.status, 'planned');
    return { tmp, plan, opts, releaseApp, shims };
  };

  // An updater replaces app/ after the shim checks passed: the recursive delete must still refuse
  const late = await setupRelease();
  let bumped = false;
  const removedDirs = [];
  const lateRes = await executeHmShadowedFix(late.plan, {
    ...late.opts,
    unlinkFile: (p) => {
      fs.unlinkSync(p);
      if (bumped) return;
      bumped = true;
      const pkgPath = path.join(late.releaseApp, 'package.json');
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      pkg.version = '3.0.0';
      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
    },
    removeDir: (d) => removedDirs.push(d),
  });
  assert.equal(bumped, true, 'precondition: shims were unlinked before the version changed');
  assert.equal(lateRes.ok, false);
  assert.match(lateRes.error || '', /Refused removing release directory: .*changed since preview \(was release v2\.8\.1, now release v3\.0\.0\)/);
  assert.deepEqual(removedDirs, [], 'the replaced release must not be deleted');

  // The release directory vanished after preview: owned shims that still point at it are cleaned up
  const gone = await setupRelease();
  fs.rmSync(gone.releaseApp, { recursive: true, force: true });
  const goneRes = await executeHmShadowedFix(gone.plan, gone.opts);
  assert.doesNotMatch(goneRes.error || '', /changed since preview/);
  assert.equal(fs.existsSync(gone.shims.hmCmd), false, 'orphaned shim is removed');

  // Homebrew: `brew uninstall` runs only while the previewed keg still exists with the previewed version
  const runBrew = async (mutate) => {
    const base = await setupRelease();
    const keg = path.join(base.tmp, 'brew', 'Cellar', 'harness-mgr', '2.8.0');
    const libexec = path.join(keg, 'libexec');
    createFakeHmPackage(libexec, { version: '2.8.0', mode: 'npm' });
    // Homebrew prefixes are POSIX-rooted: the overlap guard refuses a drive-letter brew path, so drop the drive on Windows
    const brewBin = path.join(base.tmp, 'brew', 'bin', 'brew').replace(/^[A-Za-z]:/, '').replace(/\\/g, '/');
    const brewTarget = {
      index: 99,
      installType: 'homebrew',
      version: '2.8.0',
      installDir: libexec,
      entryPath: path.join(libexec, 'bin', 'hm.js'),
      execPath: path.join(keg, 'bin', 'hm'),
      removable: true,
      actions: [{ kind: 'brew-uninstall', cmd: brewBin, args: ['uninstall', 'harness-mgr'], brewBin }],
    };
    mutate({ keg, libexec, brewRoot: path.join(base.tmp, 'brew') });
    const calls = [];
    const res = await executeHmShadowedFix(
      { ...base.plan, removableTargets: [brewTarget] },
      {
        ...base.opts,
        runCommand: async (cmd, args, runOpts) => {
          calls.push({ cmd, args, env: runOpts?.env });
          return { ok: true, code: 0 };
        },
      }
    );
    return { res, calls };
  };
  const upgraded = await runBrew(({ libexec }) => {
    const pkgPath = path.join(libexec, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.version = '2.9.5';
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  });
  assert.equal(upgraded.calls.length, 0, 'brew uninstall must not run after the keg changed version');
  assert.match(upgraded.res.error || '', /Refusing brew uninstall: .*changed since preview \(was homebrew v2\.8\.0, now .*v2\.9\.5\)/);

  const replaced = await runBrew(({ keg }) => fs.rmSync(keg, { recursive: true, force: true }));
  assert.equal(replaced.calls.length, 0);
  assert.match(replaced.res.error || '', /Refusing brew uninstall: previewed keg .* no longer exists/);

  const unchanged = await runBrew(() => {});
  assert.equal(unchanged.calls.length, 1, unchanged.res.error);
  assert.deepEqual(unchanged.calls[0].args, ['uninstall', 'harness-mgr']);
  assert.equal(unchanged.calls[0].env?.HOMEBREW_NO_AUTOREMOVE, '1', 'dependencies of the kept install are not autoremoved');

  // A newer keg sits beside the previewed one: brew would uninstall a version that was never previewed
  const sibling = await runBrew(({ keg }) => fs.mkdirSync(path.join(path.dirname(keg), '2.9.5')));
  assert.equal(sibling.calls.length, 0);
  assert.match(sibling.res.error || '', /Refusing brew uninstall: Homebrew now has other harness-mgr keg\(s\) \(2\.9\.5\)/);

  if (process.platform !== 'win32') {
    // opt/harness-mgr links to a different keg than the previewed one
    const relinked = await runBrew(({ brewRoot }) => {
      const other = path.join(brewRoot, 'elsewhere', '2.9.5');
      fs.mkdirSync(other, { recursive: true });
      fs.mkdirSync(path.join(brewRoot, 'opt'), { recursive: true });
      fs.symlinkSync(other, path.join(brewRoot, 'opt', 'harness-mgr'), 'dir');
    });
    assert.equal(relinked.calls.length, 0);
    assert.match(relinked.res.error || '', /no longer links to the previewed keg/);

    // opt/harness-mgr still links to the previewed keg -> uninstall runs
    const linked = await runBrew(({ brewRoot, keg }) => {
      fs.mkdirSync(path.join(brewRoot, 'opt'), { recursive: true });
      fs.symlinkSync(keg, path.join(brewRoot, 'opt', 'harness-mgr'), 'dir');
    });
    assert.equal(linked.calls.length, 1, linked.res.error);
  }
});

test('#362 pre-commit HIGH: refuses release cleanup when HM_CONFIG_DIR/config.json physically resolves inside the release directory', { skip: process.platform === 'win32' }, async (t) => {
  const tmp = makeTempDir(t);
  const localBin = path.join(tmp, 'home', '.local', 'bin');
  const localAppData = path.join(tmp, 'home', 'AppData', 'Local');
  const releaseApp = path.join(localAppData, 'harness-mgr', 'app');
  const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');

  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.1', mode: 'release' });
  createWindowsLegacyReleaseShim(localBin, releaseEntry);
  const npm = createWindowsNpmGlobalInstall(npmBin, { version: '2.9.0' });

  // The config directory lives outside the release dir, but its config.json is a symlink into it
  const realConfig = writeFile(path.join(releaseApp, 'user-data', 'config.json'), JSON.stringify({ theme: 'tokyo-night' }));
  const configDir = path.join(tmp, 'cfg');
  fs.mkdirSync(configDir, { recursive: true });
  fs.symlinkSync(realConfig, path.join(configDir, 'config.json'), 'file');

  const hygiene = checkHmInstallHygiene({
    pathEnv: `${localBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    localAppDataDir: localAppData,
    env: {},
  });
  const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');
  assert.ok(item);

  // Planning time: the release install is not scheduled for removal
  const blockedPlan = await planHmShadowedFix(item, {
    platform: 'win32',
    currentEntryPath: npm.entry,
    env: { HM_CONFIG_DIR: configDir },
  });
  assert.doesNotMatch(JSON.stringify(blockedPlan), /rmdir-release-app/);

  // Execution time: a plan made with a safe env is refused once config.json resolves inside the release dir
  const safePlan = await planHmShadowedFix(item, { platform: 'win32', currentEntryPath: npm.entry, env: {} });
  assert.equal(safePlan.status, 'planned');
  assert.match(JSON.stringify(safePlan), /rmdir-release-app/);
  const res = await executeHmShadowedFix(safePlan, { platform: 'win32', env: { HM_CONFIG_DIR: configDir } });
  assert.equal(res.ok, false);
  assert.match(res.error || '', /config\/backups|removal root/i);
  assert.equal(fs.existsSync(releaseApp), true, 'the release directory must NOT be deleted');
  assert.equal(fs.existsSync(realConfig), true, 'the physical config.json must survive');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(configDir, 'config.json'), 'utf8')), { theme: 'tokyo-night' });
});

test('#362 pre-commit HIGH: an emptied ordinary POSIX wrapper kept after preview blocks removal of the working copy', { skip: process.platform === 'win32' }, async (t) => {
  const tmp = makeTempDir(t);
  const homeDir = path.join(tmp, 'home');
  const localBin = path.join(homeDir, '.local', 'bin');
  const releaseApp = path.join(homeDir, '.local', 'share', 'harness-mgr', 'app');
  const npmPrefix = path.join(tmp, 'usr-local');
  const npmBin = path.join(npmPrefix, 'bin');
  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.0', mode: 'release' });
  const wrapperPath = createPosixLegacyWrapper(localBin, releaseEntry);
  const npmEntry = createFakeHmPackage(path.join(npmPrefix, 'lib', 'node_modules', 'harness-mgr'), { version: '2.9.0', mode: 'npm' });
  const keptWrapper = writeFile(path.join(npmBin, 'hm'), `#!/usr/bin/env sh\nexec node '${npmEntry}' "$@"\n`, 0o755);

  const hygiene = checkHmInstallHygiene({ validDirs: [localBin, npmBin], platform: 'linux', homeDir, env: {} });
  const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');
  const plan = await planHmShadowedFix(item, { platform: 'linux', homeDir, currentEntryPath: npmEntry });
  assert.equal(plan.status, 'planned');
  assert.equal(plan.kept.execPath, keptWrapper);
  assert.equal(plan.kept.shimKind, 'wrapper', 'the scanner labels an ordinary POSIX launcher `wrapper`');

  // The kept wrapper becomes empty after preview but stays executable; its old entry file still exists
  fs.writeFileSync(keptWrapper, '');
  fs.chmodSync(keptWrapper, 0o755);
  const res = await executeHmShadowedFix(plan, { platform: 'linux' });
  assert.equal(res.ok, false);
  assert.match(res.error || '', /lost its embedded target metadata/);
  assert.equal(fs.existsSync(wrapperPath), true, 'the working release wrapper must NOT be removed');
  assert.equal(fs.existsSync(releaseApp), true, 'the working release app/ must NOT be removed');
});

test('#362 pre-commit HIGH: unattended cleanup keeps the last cmd.exe-compatible hm launcher', async (t) => {
  const tmp = makeTempDir(t);
  const localBin = path.join(tmp, 'home', '.local', 'bin');
  const releaseApp = path.join(tmp, 'home', 'AppData', 'Local', 'harness-mgr', 'app');
  const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');
  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.1', mode: 'release' });
  const shims = createWindowsLegacyReleaseShim(localBin, releaseEntry);
  const npm = createWindowsNpmGlobalInstall(npmBin, { version: '2.9.0' });
  const hmPs1 = writeFile(path.join(npmBin, 'hm.ps1'), '& "$PSScriptRoot\\node_modules\\harness-mgr\\bin\\hm.js" $args\r\n');

  const makeItem = (keptLauncher) => ({
    kind: 'hm-shadowed',
    key: 'hm-shadowed:path',
    platform: 'win32',
    activeInstall: {
      execPath: keptLauncher,
      binDir: npmBin,
      entryPath: npm.entry,
      installDir: npm.pkgDir,
      installType: 'npm',
      pkgInfo: { name: 'harness-mgr', version: '2.9.0' },
      version: '2.9.0',
      stale: false,
      commands: ['hm'],
      shims: [keptLauncher],
    },
    shadowedInstalls: [
      {
        execPath: shims.hmCmd,
        binDir: localBin,
        entryPath: releaseEntry,
        installDir: releaseApp,
        installType: 'release',
        shimKind: 'hm-installer-shim',
        version: '2.8.1',
        stale: false,
        hasVerifiedReleaseMarker: true,
        commands: ['hm'],
        ownedShimFiles: [shims.hmCmd, shims.hmShimJson, shims.hmShimMjs, shims.hmShimPs1],
        shims: [shims.hmCmd],
      },
    ],
  });

  // Kept install only has hm.ps1; the removable one owns hm.cmd -> --yes must not proceed
  const ps1Only = await planHmShadowedFix(makeItem(hmPs1), { platform: 'win32', currentEntryPath: npm.entry });
  assert.equal(ps1Only.kept.execPath, hmPs1);
  assert.match(ps1Only.autoYesUnsafeReason || '', /cmd\.exe-compatible/);
  assert.equal(ps1Only.unambiguousAutoSafe, false);

  // Kept install has hm.cmd -> this gate does not fire
  const withCmd = await planHmShadowedFix(makeItem(npm.hmCmd), { platform: 'win32', currentEntryPath: npm.entry });
  assert.doesNotMatch(withCmd.autoYesUnsafeReason || '', /cmd\.exe-compatible/);
});

test('#362 pre-commit HIGH: cleanup holds a shared lock; a second session is refused while it is held', { skip: process.platform === 'win32' }, async (t) => {
  const tmp = makeTempDir(t);
  const homeDir = path.join(tmp, 'home');
  const localBin = path.join(homeDir, '.local', 'bin');
  const releaseApp = path.join(homeDir, '.local', 'share', 'harness-mgr', 'app');
  const npmPrefix = path.join(tmp, 'usr-local');
  const npmBin = path.join(npmPrefix, 'bin');
  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.8.0', mode: 'release' });
  const wrapperPath = createPosixLegacyWrapper(localBin, releaseEntry);
  const npmEntry = createFakeHmPackage(path.join(npmPrefix, 'lib', 'node_modules', 'harness-mgr'), { version: '2.9.0', mode: 'npm' });
  writeFile(path.join(npmBin, 'hm'), `#!/usr/bin/env sh\nexec node '${npmEntry}' "$@"\n`, 0o755);
  const hygiene = checkHmInstallHygiene({ validDirs: [localBin, npmBin], platform: 'linux', homeDir, env: {} });
  const item = hygiene.items.find((it) => it.kind === 'hm-shadowed');
  const plan = await planHmShadowedFix(item, { platform: 'linux', homeDir, currentEntryPath: npmEntry });
  assert.equal(plan.status, 'planned');

  // Another live hm session (this process id) holds the lock -> refused, nothing removed
  const lockPath = path.join(tmp, 'cleanup.lock');
  fs.writeFileSync(lockPath, `${process.pid}:${Date.now()}:other`);
  const refused = await executeHmShadowedFix(plan, { platform: 'linux', lockPath, lockWaitMs: 100 });
  assert.equal(refused.ok, false);
  assert.match(refused.error || '', /another hm cleanup is in progress/);
  assert.deepEqual(refused.removed, []);
  assert.equal(fs.existsSync(wrapperPath), true);
  assert.match(fs.readFileSync(lockPath, 'utf8'), /:other$/, 'a lock owned by another session is never removed');

  // Age never makes a live owner's lock stale: a paused cleanup keeps it
  const old = new Date(Date.now() - 6 * 60 * 60 * 1000);
  fs.utimesSync(lockPath, old, old);
  const stillRefused = await executeHmShadowedFix(plan, { platform: 'linux', lockPath, lockWaitMs: 100 });
  assert.match(stillRefused.error || '', /another hm cleanup is in progress/);
  assert.equal(fs.existsSync(wrapperPath), true);

  // An unreadable lock (a directory) is refused within the deadline instead of looping
  const dirLock = path.join(tmp, 'dir.lock');
  fs.mkdirSync(dirLock);
  const unreadable = await executeHmShadowedFix(plan, { platform: 'linux', lockPath: dirLock, lockWaitMs: 100 });
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.error || '', /cannot be read/);

  // A second reclaimer must leave the dead owner's lock in place while the first holds the guard.
  fs.writeFileSync(lockPath, '2147483646:0:dead');
  const guardPath = `${lockPath}.reclaim`;
  fs.writeFileSync(guardPath, `${process.pid}.guard`);
  const guarded = await executeHmShadowedFix(plan, { platform: 'linux', lockPath, lockWaitMs: 0 });
  assert.equal(guarded.ok, false);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), '2147483646:0:dead');
  assert.equal(fs.existsSync(wrapperPath), true);
  fs.unlinkSync(guardPath);

  // Reclaim needs no waiting budget once the guard is free, even on a slow CI runner.
  const res = await executeHmShadowedFix(plan, { platform: 'linux', lockPath, lockWaitMs: 0 });
  assert.equal(res.ok, true, res.error);
  assert.equal(fs.existsSync(guardPath), false);
  assert.equal(fs.existsSync(wrapperPath), false);
  assert.equal(fs.existsSync(lockPath), false, 'the lock is released when cleanup ends');
});

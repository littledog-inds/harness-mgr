import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  FIX_TIERS,
  FIX_TIER_BY_KIND,
  WIN_WRITE_USER_PATH_PS,
  getItemFixTier,
  isItemAutoFixable,
  planDoctorFix,
  planDoctorFixes,
  applyDoctorFix,
} from '../../src/doctor-fixers.js';
import { runDoctorDiagnostics, checkPathAndToolchains } from '../../src/doctor.js';
import { splitPathQuoteAware } from '../../src/doctor/path-split.js';
import { buildDoctorInspectorPanel } from '../../src/tui/doctor.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN_PATH = path.resolve(__dirname, '../../bin/hm.js');

function makeTempDir(prefix = 'hm-918-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTemp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // best-effort temp cleanup
  }
}

function withMockPlatform(platform, fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return fn();
  } finally {
    if (desc) Object.defineProperty(process, 'platform', desc);
  }
}

test('#918: getItemFixTier and isItemAutoFixable gate path-hygiene to win32 only (darwin, linux/WSL -> manual-guided)', () => {
  const deadItem = {
    key: 'path-hygiene:dead',
    kind: 'path-hygiene',
    hygieneKind: 'dead',
    severity: 'warn',
    title: 'PATH has 1 dead directory',
    dirs: ['/opt/does-not-exist/bin'],
  };
  const dupItem = {
    key: 'path-hygiene:duplicates',
    kind: 'path-hygiene',
    hygieneKind: 'duplicates',
    severity: 'info',
    title: 'PATH has 1 duplicate entry',
    dirs: ['/usr/local/bin'],
  };
  const skippedWslItem = {
    key: 'path-hygiene:wsl-skipped',
    kind: 'path-hygiene',
    hygieneKind: 'skipped-wsl',
    severity: 'info',
    title: 'PATH has 1 unprobed WSL UNC entry',
    dirs: ['\\\\wsl.localhost\\Ubuntu\\usr\\bin'],
  };
  const bareItem = { key: 'path-hygiene', kind: 'path-hygiene' };

  assert.equal(FIX_TIER_BY_KIND['path-hygiene'], FIX_TIERS.SAFE_AUTO);

  for (const plat of ['darwin', 'linux']) {
    for (const item of [deadItem, dupItem, skippedWslItem, bareItem]) {
      assert.equal(getItemFixTier(item, { platform: plat }), FIX_TIERS.MANUAL_GUIDED, `opts ${plat} ${item.key}`);
      assert.equal(isItemAutoFixable(item, { platform: plat }), false, `opts ${plat} ${item.key}`);
      assert.equal(
        getItemFixTier({ ...item, platform: plat }),
        FIX_TIERS.MANUAL_GUIDED,
        `item.platform ${plat} ${item.key}`
      );
      assert.equal(isItemAutoFixable({ ...item, platform: plat }), false, `item.platform ${plat} ${item.key}`);
    }

    withMockPlatform(plat, () => {
      assert.equal(getItemFixTier(deadItem), FIX_TIERS.MANUAL_GUIDED);
      assert.equal(isItemAutoFixable(deadItem), false);
      assert.equal(getItemFixTier(dupItem), FIX_TIERS.MANUAL_GUIDED);
      assert.equal(isItemAutoFixable(dupItem), false);
      assert.equal(getItemFixTier(skippedWslItem), FIX_TIERS.MANUAL_GUIDED);
      assert.equal(isItemAutoFixable(skippedWslItem), false);
    });
  }

  // On win32, dead & duplicates remain Tier 1 safe-auto, while skipped-wsl remains manual-guided
  assert.equal(getItemFixTier(deadItem, { platform: 'win32' }), FIX_TIERS.SAFE_AUTO);
  assert.equal(isItemAutoFixable(deadItem, { platform: 'win32' }), true);
  assert.equal(getItemFixTier(dupItem, { platform: 'win32' }), FIX_TIERS.SAFE_AUTO);
  assert.equal(isItemAutoFixable(dupItem, { platform: 'win32' }), true);
  assert.equal(getItemFixTier(skippedWslItem, { platform: 'win32' }), FIX_TIERS.MANUAL_GUIDED);
  assert.equal(isItemAutoFixable(skippedWslItem, { platform: 'win32' }), false);
  assert.equal(getItemFixTier(bareItem, { platform: 'win32' }), FIX_TIERS.SAFE_AUTO);
  assert.equal(isItemAutoFixable(bareItem, { platform: 'win32' }), false);

  withMockPlatform('win32', () => {
    assert.equal(getItemFixTier(deadItem), FIX_TIERS.SAFE_AUTO);
    assert.equal(isItemAutoFixable(deadItem), true);
    assert.equal(getItemFixTier(dupItem), FIX_TIERS.SAFE_AUTO);
    assert.equal(isItemAutoFixable(dupItem), true);
    assert.equal(getItemFixTier(skippedWslItem), FIX_TIERS.MANUAL_GUIDED);
    assert.equal(isItemAutoFixable(skippedWslItem), false);
  });
});

test('#918: runDoctorDiagnostics and planDoctorFixes agree on darwin/linux (manual-guided) and win32 (safe-auto)', async () => {
  const tmp = makeTempDir('hm-918-diag-');
  try {
    const liveDir = path.join(tmp, 'live-bin');
    const deadDir = path.join(tmp, 'missing-bin');
    fs.mkdirSync(liveDir, { recursive: true });

    for (const plat of ['darwin', 'linux']) {
      const diag = runDoctorDiagnostics({
        harnesses: [],
        artifacts: [],
        configFiles: [],
        homeDir: tmp,
        cwd: tmp,
        platform: plat,
        pathEnv: `${liveDir}:${deadDir}:${liveDir}`,
      });
      const hygieneItems = diag.items.filter((it) => it.kind === 'path-hygiene');
      assert.equal(hygieneItems.length, 2, `${plat} should report dead and duplicates`);
      for (const it of hygieneItems) {
        assert.equal(it.fixTier, FIX_TIERS.MANUAL_GUIDED, `${plat} ${it.key} must be manual-guided`);
        assert.deepEqual(it.actions, [], `${plat} ${it.key} must not advertise fix-path-hygiene`);
      }
      assert.equal(diag.summary.byTier['safe-auto'], 0, `${plat} safe-auto count must not include path-hygiene`);

      const bundle = await planDoctorFixes(diag, { platform: plat, kindFilter: 'path-hygiene' });
      assert.equal(bundle.tier1.length, 0);
      assert.equal(bundle.planned.length, 0);
      assert.equal(bundle.skipped.length, 2);
      for (const s of bundle.skipped) {
        assert.equal(s.fixTier, FIX_TIERS.MANUAL_GUIDED);
      }

      const directPlan = await planDoctorFix(hygieneItems[0], { platform: plat });
      assert.equal(directPlan.status, 'skipped');
      assert.equal(directPlan.fixTier, FIX_TIERS.MANUAL_GUIDED);
      assert.match(directPlan.manualGuidance || '', /shell profile/i);
    }

    // Windows keeps Tier 1 safe-auto and consolidates dead + duplicates into one HKCU plan
    const winDiag = runDoctorDiagnostics({
      harnesses: [],
      artifacts: [],
      configFiles: [],
      homeDir: tmp,
      cwd: tmp,
      platform: 'win32',
      pathEnv: `${liveDir};${deadDir};${liveDir};\\\\wsl.localhost\\Ubuntu\\usr\\bin`,
      readUserPath: () => null,
    });
    const winDead = winDiag.items.find((it) => it.key === 'path-hygiene:dead');
    const winDup = winDiag.items.find((it) => it.key === 'path-hygiene:duplicates');
    const winWsl = winDiag.items.find((it) => it.key === 'path-hygiene:wsl-skipped');
    assert.equal(winDead?.fixTier, FIX_TIERS.SAFE_AUTO);
    assert.equal(isItemAutoFixable(winDead), true, 'carried item.platform keeps isItemAutoFixable aligned');
    assert.deepEqual(winDead?.actions, ['fix-path-hygiene']);
    assert.equal(winDup?.fixTier, FIX_TIERS.SAFE_AUTO);
    assert.equal(isItemAutoFixable(winDup), true);
    assert.deepEqual(winDup?.actions, ['fix-path-hygiene']);
    assert.equal(winWsl?.fixTier, FIX_TIERS.MANUAL_GUIDED);
    assert.equal(isItemAutoFixable(winWsl), false);

    // Explicit WSL Linux checkPathAndToolchains run also emits manual-guided non-auto-fixable items
    const wslRes = checkPathAndToolchains({
      platform: 'linux',
      isWsl: true,
      pathEnv: `${liveDir}:${deadDir}:${liveDir}`,
      toolchains: [],
    });
    for (const it of wslRes.items) {
      assert.equal(getItemFixTier(it), FIX_TIERS.MANUAL_GUIDED);
      assert.equal(isItemAutoFixable(it), false);
      assert.deepEqual(it.actions, []);
    }

    let written = null;
    const existingSet = new Set(['c:', 'c:\\tools\\bin']);
    const statFn = (p) =>
      existingSet.has(String(p).replace(/[\\/]+$/, '').toLowerCase()) ? { isDirectory: () => true } : null;
    const adapter = {
      readUserPath: async () => ({ value: 'C:\\Tools\\bin;C:\\Tools\\missing;C:\\Tools\\bin', kind: 'ExpandString' }),
      writeUserPath: async (value, kind) => {
        written = { value, kind };
        return { ok: true };
      },
    };
    const winBundle = await planDoctorFixes(winDiag, {
      platform: 'win32',
      kindFilter: 'path-hygiene',
      statFn,
      winUserPathAdapter: adapter,
      configDir: tmp,
    });
    assert.equal(winBundle.tier1.length, 1);
    assert.equal(winBundle.tier1[0].fixTier, FIX_TIERS.SAFE_AUTO);
    assert.equal(winBundle.skipped.some((s) => s.key === 'path-hygiene:wsl-skipped' && s.fixTier === FIX_TIERS.MANUAL_GUIDED), true);

    const applied = await applyDoctorFix(winBundle.tier1[0], {
      platform: 'win32',
      statFn,
      winUserPathAdapter: adapter,
      configDir: tmp,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.status, 'applied');
    assert.deepEqual(written, { value: 'C:\\Tools\\bin', kind: 'ExpandString' });
  } finally {
    rmTemp(tmp);
  }
});

test('#918: WIN_WRITE_USER_PATH_PS preserves REG_EXPAND_SZ, verifies write, and broadcasts WM_SETTINGCHANGE', () => {
  assert.equal(typeof WIN_WRITE_USER_PATH_PS, 'string');
  assert.match(WIN_WRITE_USER_PATH_PS, /OpenSubKey\('Environment', \$true\)/);
  assert.match(WIN_WRITE_USER_PATH_PS, /DoNotExpandEnvironmentNames/);
  assert.match(WIN_WRITE_USER_PATH_PS, /user32\.dll/i);
  assert.match(WIN_WRITE_USER_PATH_PS, /SendMessageTimeout/);
  assert.match(WIN_WRITE_USER_PATH_PS, /WM_SETTINGCHANGE/);
  assert.match(WIN_WRITE_USER_PATH_PS, /0x001a/i);
  assert.match(WIN_WRITE_USER_PATH_PS, /0xffff/i);
  assert.match(WIN_WRITE_USER_PATH_PS, /'Environment'/);
  assert.match(WIN_WRITE_USER_PATH_PS, /0x0002/);
  // Broadcast must run AFTER registry handle close and before final OK output
  const closeIdx = WIN_WRITE_USER_PATH_PS.indexOf('$k.Close()');
  const bcastIdx = WIN_WRITE_USER_PATH_PS.indexOf('SendMessageTimeout');
  const okIdx = WIN_WRITE_USER_PATH_PS.indexOf("Write-Output 'OK'");
  assert.ok(closeIdx > 0 && bcastIdx > closeIdx && okIdx > bcastIdx);
});

test('#918: splitPathQuoteAware and checkPathAndToolchains handle quoted Windows semicolons and unbalanced quotes', () => {
  assert.deepEqual(splitPathQuoteAware('"C:\\Tools\\dir;with;semi";C:\\Bin;;""; "C:\\Program Files\\App" ', ';'), [
    { raw: '"C:\\Tools\\dir;with;semi"', unquoted: 'C:\\Tools\\dir;with;semi' },
    { raw: 'C:\\Bin', unquoted: 'C:\\Bin' },
    { raw: '"C:\\Program Files\\App"', unquoted: 'C:\\Program Files\\App' },
  ]);
  // Unbalanced quote must not swallow subsequent entries
  assert.deepEqual(splitPathQuoteAware('C:\\weird"dir;C:\\After', ';'), [
    { raw: 'C:\\weird"dir', unquoted: 'C:\\weird"dir' },
    { raw: 'C:\\After', unquoted: 'C:\\After' },
  ]);
  assert.deepEqual(splitPathQuoteAware('"C:\\a;b";C:\\weird"dir;C:\\After', ';'), [
    { raw: '"C:\\a;b"', unquoted: 'C:\\a;b' },
    { raw: 'C:\\weird"dir', unquoted: 'C:\\weird"dir' },
    { raw: 'C:\\After', unquoted: 'C:\\After' },
  ]);
  // Stray mid-entry quote BEFORE a later quoted entry must not merge them
  assert.deepEqual(splitPathQuoteAware('C:\\weird"dir;"C:\\a;b";C:\\Real', ';'), [
    { raw: 'C:\\weird"dir', unquoted: 'C:\\weird"dir' },
    { raw: '"C:\\a;b"', unquoted: 'C:\\a;b' },
    { raw: 'C:\\Real', unquoted: 'C:\\Real' },
  ]);

  const tmp = makeTempDir('hm-918-semi-');
  try {
    const semiDir = path.join(tmp, 'dir;with;semi');
    const deadDir = path.join(tmp, 'absent-dir');
    fs.mkdirSync(semiDir, { recursive: true });
    const fakeTool = path.join(semiDir, 'fake918tool.exe');
    fs.writeFileSync(fakeTool, 'stub', { mode: 0o755 });

    const res = checkPathAndToolchains({
      platform: 'win32',
      delimiter: ';',
      pathEnv: `"${semiDir}";${deadDir};"${semiDir}"`,
      pathExt: '.EXE',
      toolchains: ['fake918tool'],
    });
    assert.deepEqual(res.pathHygiene.validDirs, [semiDir]);
    assert.deepEqual(res.pathHygiene.deadDirs, [deadDir]);
    assert.deepEqual(res.pathHygiene.duplicates, [semiDir]);
    assert.equal(res.toolchains[0].available, true);
    assert.equal(res.toolchains[0].path, fakeTool);
  } finally {
    rmTemp(tmp);
  }
});

test('#918: TUI Doctor inspector only shows [f] clean User PATH on win32', () => {
  const item = {
    key: 'path-hygiene:dead',
    kind: 'path-hygiene',
    hygieneKind: 'dead',
    severity: 'warn',
    title: 'PATH has 1 dead directory',
    dirs: ['/opt/dead/bin'],
  };
  const state = { doctorDiagnostics: { items: [item] } };
  withMockPlatform('darwin', () => {
    const panel = buildDoctorInspectorPanel(state, item, 60, 24);
    const joined = panel.join('\n');
    assert.match(joined, /PATH Hygiene/);
    assert.doesNotMatch(joined, /clean User PATH/);
  });
  withMockPlatform('win32', () => {
    const panel = buildDoctorInspectorPanel(state, item, 60, 24);
    const joined = panel.join('\n');
    assert.match(joined, /clean User PATH/);
  });
});

test('#918: CLI hm doctor --json and hm doctor --fix --dry-run --json agree on POSIX', { skip: process.platform === 'win32' }, () => {
  const tmp = makeTempDir('hm-918-cli-');
  try {
    const home = path.join(tmp, 'home');
    const cfg = path.join(tmp, 'cfg');
    const liveDir = path.join(tmp, 'live-bin');
    const deadDir = path.join(tmp, 'dead-bin');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(cfg, { recursive: true });
    fs.mkdirSync(liveDir, { recursive: true });

    const nodeDir = path.dirname(process.execPath);
    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: cfg,
      XDG_DATA_HOME: path.join(tmp, 'data'),
      XDG_CACHE_HOME: path.join(tmp, 'cache'),
      NO_COLOR: '1',
      PATH: `${nodeDir}:${liveDir}:${deadDir}:${liveDir}`,
    };

    const docRun = spawnSync(process.execPath, [BIN_PATH, 'doctor', '--json'], {
      cwd: tmp,
      env,
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(docRun.status, 0, docRun.stderr || docRun.stdout);
    const docJson = JSON.parse(docRun.stdout);
    const docHygiene = docJson.items.filter((it) => it.kind === 'path-hygiene');
    assert.ok(docHygiene.some((it) => it.key === 'path-hygiene:dead'));
    assert.ok(docHygiene.some((it) => it.key === 'path-hygiene:duplicates'));
    for (const it of docHygiene) {
      assert.equal(it.fixTier, 'manual-guided', `doctor --json ${it.key} must be manual-guided`);
      assert.equal(it.fixTierBadge, '[manual]');
    }

    const fixRun = spawnSync(
      process.execPath,
      [BIN_PATH, 'doctor', '--fix', 'path-hygiene', '--dry-run', '--json'],
      {
        cwd: tmp,
        env,
        encoding: 'utf8',
        timeout: 30000,
      }
    );
    assert.equal(fixRun.status, 0, fixRun.stderr || fixRun.stdout);
    const fixJson = JSON.parse(fixRun.stdout);
    assert.equal(fixJson.summary.tier1, 0);
    assert.equal(fixJson.planned.length, 0);
    const skippedHygiene = fixJson.skipped.filter((it) => it.kind === 'path-hygiene');
    assert.equal(skippedHygiene.length, 2);
    for (const it of skippedHygiene) {
      assert.equal(it.fixTier, 'manual-guided');
      assert.equal(it.fixTierBadge, '[manual]');
    }
  } finally {
    rmTemp(tmp);
  }
});

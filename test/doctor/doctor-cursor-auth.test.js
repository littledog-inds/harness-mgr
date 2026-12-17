import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  STANDARD_AUTH_ENV_VARS,
  checkAuthPresence,
  runDoctorDiagnostics,
  buildDoctorReport,
} from '../../src/doctor.js';
import {
  isProtectedAuthFile,
  previewEcosystemItem,
  scanEcosystem,
} from '../../src/ecosystem.js';
import { scanHarnessConfigsAndMcps } from '../../src/ecosystem/mcp.js';
import { getCursorStateDbPaths } from '../../src/ecosystem/cursor-auth.js';
import { rmTemp } from '../helpers/rm-temp.js';

const CURSOR_HARNESS = { id: 'cursor', name: 'Cursor CLI', installed: true };
const CANARY_TOKEN = 'cursor-canary-secret-token-916';
const CANARY_API_KEY = ['cur', 'canary', 'api', 'key', '916'].join('-');

function makeTempHome(t, prefix = 'hm-cursor-916-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  return { root, homeDir };
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
}

test('#916: detects Cursor desktop state.vscdb on Windows, macOS, and Linux (presence-only, zero leak)', (t) => {
  const cases = [
    {
      name: 'Windows default AppData\\Roaming',
      platform: 'win32',
      dbRel: ['AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb'],
      wrongPlatform: 'darwin',
    },
    {
      name: 'macOS Application Support',
      platform: 'darwin',
      dbRel: ['Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb'],
      wrongPlatform: 'linux',
    },
    {
      name: 'Linux ~/.config',
      platform: 'linux',
      dbRel: ['.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb'],
      wrongPlatform: 'win32',
    },
  ];

  for (const tc of cases) {
    const { homeDir } = makeTempHome(t, `hm-cursor-${tc.platform}-`);
    const dbPath = path.join(homeDir, ...tc.dbRel);
    writeFileEnsure(dbPath, `SQLite format 3\0${CANARY_TOKEN}`);

    // 1. Ecosystem scanner recognizes state.vscdb as auth
    const eco = scanHarnessConfigsAndMcps({ homeDir, env: {}, platform: tc.platform });
    const cursorCfg = eco.configs.find((c) => c.id === 'cursor');
    assert.ok(cursorCfg, `${tc.name}: expected cursor config entry`);
    assert.equal(cursorCfg.hasAuth, true, `${tc.name}: expected hasAuth=true`);
    assert.equal(cursorCfg.configured, true, `${tc.name}: expected configured=true`);
    assert.equal(
      cursorCfg.configFiles.some((f) => f.path === dbPath && f.isAuth && f.exists),
      true,
      `${tc.name}: expected state.vscdb marked isAuth & exists`
    );

    // 2. checkAuthPresence detects via ecosystem AND directly on disk (without ecosystem)
    const viaEco = checkAuthPresence([CURSOR_HARNESS], eco, { env: {}, platform: tc.platform });
    assert.equal(viaEco.harnesses[0].present, true, `${tc.name}: expected present via ecosystem`);
    assert.equal(viaEco.harnesses[0].status, 'present');
    assert.equal(viaEco.harnesses[0].hasAuthFile, true);
    assert.deepEqual(viaEco.harnesses[0].sources, ['auth file']);
    assert.equal(viaEco.items.some((i) => i.key === 'auth:cursor'), false);

    const viaDisk = checkAuthPresence([CURSOR_HARNESS], null, { homeDir, env: {}, platform: tc.platform });
    assert.equal(viaDisk.harnesses[0].present, true, `${tc.name}: expected present via disk check`);
    assert.equal(viaDisk.harnesses[0].status, 'present');
    assert.equal(viaDisk.items.some((i) => i.key === 'auth:cursor'), false);

    // 3. runDoctorDiagnostics + buildDoctorReport suppress missing-auth finding and never read/leak contents
    const diag = runDoctorDiagnostics({
      harnesses: [CURSOR_HARNESS],
      ecosystem: eco,
      homeDir,
      cwd: homeDir,
      env: {},
      platform: tc.platform,
      pathEnv: '',
      configFiles: [],
    });
    assert.equal(diag.items.some((i) => i.key === 'auth:cursor'), false, `${tc.name}: no missing finding`);
    const report = buildDoctorReport({ diagnostics: diag, homeDir });
    assert.ok(report.includes('| Cursor CLI | harness | present (auth file) |'), `${tc.name}: report row`);
    assert.equal(JSON.stringify(eco).includes(CANARY_TOKEN), false, 'ecosystem must never read state.vscdb');
    assert.equal(JSON.stringify(diag).includes(CANARY_TOKEN), false, 'doctor must never read state.vscdb');
    assert.equal(report.includes(CANARY_TOKEN), false, 'report must never leak state.vscdb contents');

    // 4. Cross-platform isolation: another platform does NOT match this platform's path
    const wrongEco = scanHarnessConfigsAndMcps({ homeDir, env: {}, platform: tc.wrongPlatform });
    assert.equal(
      wrongEco.configs.find((c) => c.id === 'cursor')?.hasAuth,
      false,
      `${tc.name}: ${tc.wrongPlatform} must not match ${tc.platform} state.vscdb`
    );
    const wrongDisk = checkAuthPresence([CURSOR_HARNESS], null, {
      homeDir,
      env: {},
      platform: tc.wrongPlatform,
    });
    assert.equal(wrongDisk.harnesses[0].present, false);
    assert.equal(wrongDisk.harnesses[0].status, 'missing');
  }
});

test('#916: honors custom APPDATA on Windows and XDG_CONFIG_HOME on Linux', (t) => {
  const { root, homeDir } = makeTempHome(t, 'hm-cursor-custom-');

  // Windows custom APPDATA via env and appDataDir
  const customAppData = path.join(root, 'RedirectedRoaming');
  const winDb = path.join(customAppData, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  writeFileEnsure(winDb, 'sqlite-win-redirect');

  const ecoWin = scanEcosystem({ homeDir, env: { APPDATA: customAppData }, platform: 'win32', cwd: homeDir, pathEnv: '' });
  assert.equal(ecoWin.configs.find((c) => c.id === 'cursor')?.hasAuth, true);

  const authWinEnv = checkAuthPresence([CURSOR_HARNESS], null, {
    homeDir,
    env: { APPDATA: customAppData },
    platform: 'win32',
  });
  assert.equal(authWinEnv.harnesses[0].present, true);

  const diagWinDir = runDoctorDiagnostics({
    harnesses: [CURSOR_HARNESS],
    homeDir,
    cwd: homeDir,
    appDataDir: customAppData,
    env: {},
    platform: 'win32',
    pathEnv: '',
    configFiles: [],
  });
  assert.equal(diagWinDir.authPresence.harnesses[0].present, true);
  assert.equal(diagWinDir.items.some((i) => i.key === 'auth:cursor'), false);

  // Linux custom XDG_CONFIG_HOME via env and xdgConfigHome
  const customXdg = path.join(root, 'custom-xdg');
  const linuxDb = path.join(customXdg, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  writeFileEnsure(linuxDb, 'sqlite-linux-xdg');

  const ecoLinux = scanHarnessConfigsAndMcps({
    homeDir,
    env: { XDG_CONFIG_HOME: customXdg },
    platform: 'linux',
  });
  assert.equal(ecoLinux.configs.find((c) => c.id === 'cursor')?.hasAuth, true);

  const diagLinux = runDoctorDiagnostics({
    harnesses: [CURSOR_HARNESS],
    homeDir,
    cwd: homeDir,
    xdgConfigHome: customXdg,
    env: {},
    platform: 'linux',
    pathEnv: '',
    configFiles: [],
  });
  assert.equal(diagLinux.authPresence.harnesses[0].present, true);
  assert.equal(diagLinux.items.some((i) => i.key === 'auth:cursor'), false);
});

test('#916: detects CURSOR_API_KEY env var without leaking value and rejects blank values', (t) => {
  const { homeDir } = makeTempHome(t, 'hm-cursor-env-');

  assert.ok(
    STANDARD_AUTH_ENV_VARS.some((v) => v.name === 'CURSOR_API_KEY' && v.harnessId === 'cursor'),
    'STANDARD_AUTH_ENV_VARS should include CURSOR_API_KEY'
  );

  // Non-empty CURSOR_API_KEY satisfies auth with no files on disk
  const withKey = checkAuthPresence([CURSOR_HARNESS], { configs: [] }, {
    homeDir,
    env: { CURSOR_API_KEY: CANARY_API_KEY },
    platform: 'win32',
  });
  const envEntry = withKey.envVars.find((e) => e.name === 'CURSOR_API_KEY');
  assert.equal(envEntry?.present, true);
  assert.equal(envEntry?.status, 'present');
  assert.equal(withKey.harnesses[0].present, true);
  assert.equal(withKey.harnesses[0].status, 'present');
  assert.equal(withKey.harnesses[0].hasEnvKey, true);
  assert.equal(withKey.harnesses[0].hasAuthFile, false);
  assert.deepEqual(withKey.harnesses[0].sources, ['CURSOR_API_KEY']);
  assert.equal(withKey.items.some((i) => i.key === 'auth:cursor'), false);
  assert.equal(JSON.stringify(withKey).includes(CANARY_API_KEY), false, 'Must never leak CURSOR_API_KEY');

  const report = buildDoctorReport({ diagnostics: { authPresence: withKey } });
  assert.ok(report.includes('| `CURSOR_API_KEY` | env | present |'));
  assert.ok(report.includes('| Cursor CLI | harness | present (CURSOR_API_KEY) |'));
  assert.equal(report.includes(CANARY_API_KEY), false, 'Report must never leak CURSOR_API_KEY');

  // Whitespace-only CURSOR_API_KEY does NOT satisfy auth
  const blankKey = checkAuthPresence([CURSOR_HARNESS], { configs: [] }, {
    homeDir,
    env: { CURSOR_API_KEY: '   \t  ' },
    platform: 'linux',
  });
  assert.equal(blankKey.envVars.find((e) => e.name === 'CURSOR_API_KEY')?.present, false);
  assert.equal(blankKey.harnesses[0].present, false);
  assert.equal(blankKey.harnesses[0].status, 'missing');
  assert.equal(blankKey.items.some((i) => i.key === 'auth:cursor'), true);
});

test('#916: detects legacy ~/.cursor/auth.json alongside state.vscdb and CURSOR_API_KEY', (t) => {
  const { homeDir } = makeTempHome(t, 'hm-cursor-authjson-');
  const authJson = path.join(homeDir, '.cursor', 'auth.json');
  writeFileEnsure(authJson, JSON.stringify({ accessToken: CANARY_TOKEN }));

  for (const platform of ['win32', 'darwin', 'linux']) {
    const eco = scanHarnessConfigsAndMcps({ homeDir, env: {}, platform });
    const cfg = eco.configs.find((c) => c.id === 'cursor');
    assert.equal(cfg?.hasAuth, true, `${platform}: expected ~/.cursor/auth.json detected`);

    const auth = checkAuthPresence([CURSOR_HARNESS], null, { homeDir, env: {}, platform });
    assert.equal(auth.harnesses[0].present, true, `${platform}: expected disk check detected`);
    assert.equal(auth.harnesses[0].status, 'present');
    assert.equal(auth.items.some((i) => i.key === 'auth:cursor'), false);
    assert.equal(JSON.stringify(auth).includes(CANARY_TOKEN), false);
  }
});

test('#916: reports genuinely unauthenticated Cursor install as missing across all platforms', (t) => {
  const { homeDir } = makeTempHome(t, 'hm-cursor-unauth-');
  // Non-auth Cursor configs alone must NOT satisfy auth presence
  writeFileEnsure(path.join(homeDir, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: {} }));
  writeFileEnsure(path.join(homeDir, '.cursor', 'cli-config.json'), JSON.stringify({}));

  for (const platform of ['win32', 'darwin', 'linux']) {
    const eco = scanHarnessConfigsAndMcps({ homeDir, env: {}, platform });
    const cfg = eco.configs.find((c) => c.id === 'cursor');
    assert.equal(cfg?.configured, true);
    assert.equal(cfg?.hasConfig, true);
    assert.equal(cfg?.hasAuth, false, `${platform}: non-auth configs must not imply auth`);

    const diag = runDoctorDiagnostics({
      harnesses: [CURSOR_HARNESS],
      ecosystem: eco,
      homeDir,
      cwd: homeDir,
      env: {},
      platform,
      pathEnv: '',
      configFiles: [],
    });
    const record = diag.authPresence.harnesses.find((h) => h.id === 'cursor');
    assert.equal(record?.present, false, `${platform}: expected present=false`);
    assert.equal(record?.status, 'missing', `${platform}: expected status=missing`);
    assert.deepEqual(record?.sources, []);

    const finding = diag.items.find((i) => i.key === 'auth:cursor');
    assert.ok(finding, `${platform}: expected auth:cursor missing finding`);
    assert.equal(finding.severity, 'info');
    assert.equal(finding.title, 'Cursor CLI auth missing');
    assert.match(finding.detail, /CURSOR_API_KEY/);
  }
});

test('#916: hardens state.vscdb against previewing, directories, broken symlinks, and remote UNC paths', (t) => {
  const { homeDir } = makeTempHome(t, 'hm-cursor-sec-');

  // 1. state.vscdb is marked protected and previewEcosystemItem never reads its bytes
  const dbPath = path.join(homeDir, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  writeFileEnsure(dbPath, `SQLite format 3\0${CANARY_TOKEN}`);
  assert.equal(isProtectedAuthFile(dbPath), true);
  assert.equal(isProtectedAuthFile(`${dbPath}.backup`), true);

  const eco = scanHarnessConfigsAndMcps({ homeDir, env: {}, platform: 'linux' });
  const cursorCfg = eco.configs.find((c) => c.id === 'cursor');
  const preview = previewEcosystemItem({ kind: 'config', config: cursorCfg, path: dbPath });
  assert.equal(preview.protected, true);
  assert.equal(JSON.stringify(preview).includes(CANARY_TOKEN), false);

  // 2. Directory named state.vscdb must NOT count as auth present
  fs.rmSync(dbPath);
  fs.mkdirSync(dbPath, { recursive: true });
  const dirEco = scanHarnessConfigsAndMcps({ homeDir, env: {}, platform: 'linux' });
  assert.equal(dirEco.configs.find((c) => c.id === 'cursor')?.hasAuth, false);
  const dirAuth = checkAuthPresence([CURSOR_HARNESS], dirEco, { homeDir, env: {}, platform: 'linux' });
  assert.equal(dirAuth.harnesses[0].present, false);

  // 3. Broken symlink at state.vscdb must NOT count as auth present
  fs.rmdirSync(dbPath);
  try {
    fs.symlinkSync(path.join(homeDir, 'does-not-exist.vscdb'), dbPath, 'file');
    const linkEco = scanHarnessConfigsAndMcps({ homeDir, env: {}, platform: 'linux' });
    assert.equal(linkEco.configs.find((c) => c.id === 'cursor')?.hasAuth, false);
    const linkAuth = checkAuthPresence([CURSOR_HARNESS], linkEco, { homeDir, env: {}, platform: 'linux' });
    assert.equal(linkAuth.harnesses[0].present, false);
  } catch (err) {
    if (!(process.platform === 'win32' && err?.code === 'EPERM')) throw err;
  }

  // 4. Remote/WSL UNC paths are excluded from candidate list
  assert.deepEqual(
    getCursorStateDbPaths({ homeDir, appDataDir: '\\\\remote-server\\share', platform: 'win32' }),
    []
  );
  assert.deepEqual(
    getCursorStateDbPaths({ homeDir, appDataDir: '\\\\wsl$\\Ubuntu\\home\\user', platform: 'win32' }),
    []
  );

  // 5. Relative XDG_CONFIG_HOME / APPDATA values are ignored (fall back to home-derived defaults)
  assert.deepEqual(
    getCursorStateDbPaths({ homeDir, env: { XDG_CONFIG_HOME: 'relative/xdg' }, platform: 'linux' }),
    [path.join(homeDir, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb')]
  );
  assert.deepEqual(
    getCursorStateDbPaths({ homeDir, env: { APPDATA: 'relative\\roaming' }, platform: 'win32' }),
    [path.join(homeDir, 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb')]
  );

  // 6. Non-sandboxed host scan (isDefaultHomeDir: true) honors process.env.XDG_CONFIG_HOME on Linux
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const hostXdg = path.join(homeDir, 'host-xdg-config');
  try {
    process.env.XDG_CONFIG_HOME = hostXdg;
    const hostPaths = getCursorStateDbPaths({ homeDir, platform: 'linux', isDefaultHomeDir: true });
    assert.equal(hostPaths[0], path.join(hostXdg, 'Cursor', 'User', 'globalStorage', 'state.vscdb'));
    // Sandboxed scan (isDefaultHomeDir: false) ignores process.env.XDG_CONFIG_HOME
    const sandboxPaths = getCursorStateDbPaths({ homeDir, platform: 'linux', isDefaultHomeDir: false });
    assert.deepEqual(sandboxPaths, [path.join(homeDir, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb')]);
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
  }
});

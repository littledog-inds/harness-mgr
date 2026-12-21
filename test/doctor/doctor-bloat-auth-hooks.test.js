import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agyKeyringPresence, hasAgyTokenFile } from '../../src/doctor/agy-auth.js';
import {
  checkAuthPresence,
  runDoctorDiagnostics,
  buildDoctorReport,
  STANDARD_AUTH_ENV_VARS,
  checkCacheAndLocks,
  DEFAULT_CACHE_BLOAT_BYTES,
  getItemFixTier,
} from '../../src/doctor.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { isProtectedAuthFile, previewEcosystemItem, scanEcosystem } from '../../src/ecosystem.js';
import { scanHarnessConfigsAndMcps } from '../../src/ecosystem/mcp.js';
import { getCursorStateDbPaths } from '../../src/ecosystem/cursor-auth.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MIN_RECLAIMABLE_CACHE_BYTES, DEFAULT_CACHE_PRUNE_MIN_AGE_MS } from '../../src/doctor/constants.js';
import {
  planDoctorFix,
  applyDoctorFix,
  getItemFixTier as getItemFixTier__2,
  buildRedactedUnifiedDiff,
  isItemAutoFixable,
  planDoctorFixes,
} from '../../src/doctor-fixers.js';
import { buildDataDirMap, attachDiskFootprints, attachDiskFootprintsAsync, pruneHarnessCache } from '../../src/sessions.js';
import { buildDoctorInspectorPanel, buildDoctorMasterPanel } from '../../src/tui/doctor.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { stripAnsi } from '../../src/text.js';
import { CLAUDE_SESSION_END_TIMEOUT_SECONDS, DEFAULT_HOOK_TIMEOUT_SECONDS, hookTimeoutSeconds } from '../../src/doctor/fix-config-findings.js';
import { collectHookHygieneIssues } from '../../src/doctor/hooks.js';
import { stripAnsi as stripAnsi__2, visibleLength } from '../../src/ansi.js';
import { computeLineDiff, renderUnifiedDiff, renderSideBySideDiff } from '../../src/diff.js';
import { excerptOversizedLinePair, formatUnrenderedChangeNotice } from '../../src/diff-window.js';
import {
  describeOpenCodeLspState,
  findClaudeLspPluginForCommand,
  getCatalogLspWiring,
  mergeOpenCodeLspBlocks,
  openCodeConfigPaths,
  readClaudeInstalledLspServers,
} from '../../src/ecosystem/lsp-wiring.js';
import { scanLsps } from '../../src/ecosystem/lsps.js';
import { planLspInstall, resolveLspBinary } from '../../src/lsp-install.js';
import { collectLspUnwiredItems, isWindowsScriptShimPath } from '../../src/doctor/lsp-unwired.js';
import { createActionMenuController } from '../../src/tui/action-menu.js';
import { createDoctorFixActions } from '../../src/tui/actions/doctor-fixes.js';

describe('doctor-agy-auth-740', () => {
const harness = { id: 'agy', name: 'Antigravity CLI', installed: true };
const canary = 'fixture-private-value';
const marker = 'antigravity-oauth-token';

function probe(platform, result, extra = {}) {
  const home = platform === 'win32' ? 'C:\\test-home' : '/test-home';
  const calls = [];
  const value = agyKeyringPresence(home, {
    platform, env: {}, account: () => ({ homedir: home, uid: 1000 }),
    systemRoot: () => 'D:\\Windows',
    run: (...args) => { calls.push(args); return result; },
    ...extra,
  });
  return { value, calls };
}

test('Windows queries only the Antigravity generic credential and ignores localized field labels', () => {
  const target = 'LegacyGeneric:target=gemini:antigravity';
  const { value, calls } = probe('win32', { status: 0, stdout: `Ziel: ${target}\r\nBenutzer: ${canary}\r\n` });
  assert.equal(value, true);
  assert.equal(calls.length, 1);
  const [exe, args, opts] = calls[0];
  assert.equal(exe, 'D:\\Windows\\System32\\cmdkey.exe');
  assert.deepEqual(args, ['/list:gemini:antigravity']);
  assert.equal(opts.shell, false);
  assert.deepEqual(opts.stdio, ['ignore', 'pipe', 'ignore']);
  assert.ok(opts.timeout > 0 && opts.maxBuffer > 0);
  assert.equal(probe('win32', { status: 0, stdout: '\r\n  * NONE *\r\n' }).value, false);
  assert.equal(probe('win32', { status: 0, stdout: `Target: ${target}-other` }).value, null);
  assert.equal(probe('win32', { status: 1, stdout: `Target: ${target}` }).value, null);
  assert.deepEqual(probe('win32', {}, { systemRoot: () => null }), { value: null, calls: [] });
});

test('macOS uses Keychain metadata and distinguishes absence from a locked or unavailable store', () => {
  const { value, calls } = probe('darwin', { status: 0 });
  assert.equal(value, true);
  assert.equal(calls[0][0], '/usr/bin/security');
  assert.deepEqual(calls[0][1], ['find-generic-password', '-s', 'gemini', '-a', 'antigravity']);
  assert.equal(calls[0][2].stdio, 'ignore');
  assert.equal(probe('darwin', { status: 44 }).value, false);
  assert.equal(probe('darwin', { status: 1 }).value, null);
  assert.equal(probe('darwin', { status: null, signal: 'SIGKILL' }).value, null);
});

test('Linux and WSL query Secret Service item paths on the local bus, including locked entries', () => {
  const reply = data => ({ status: 0, stdout: JSON.stringify({ type: 'aoao', data }) });
  for (const env of [{}, { WSL_DISTRO_NAME: 'fixture', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' }]) {
    const item = '/org/freedesktop/secrets/collection/login/1';
    const { value, calls } = probe('linux', reply([[item], []]), { env });
    assert.equal(value, true);
    assert.equal(calls[0][0], '/usr/bin/busctl');
    assert.deepEqual(calls[0][1], [
      '--address=unix:path=/run/user/1000/bus', '--auto-start=no', '--json=short', 'call',
      'org.freedesktop.secrets', '/org/freedesktop/secrets', 'org.freedesktop.Secret.Service', 'SearchItems',
      'a{ss}', '2', 'service', 'gemini', 'username', 'antigravity',
    ]);
    assert.equal(probe('linux', reply([[], [item]]), { env }).value, true);
    assert.equal(probe('linux', reply([[], []]), { env }).value, false);
  }
  for (const result of [reply([]), { status: 0, stdout: '{' }, { error: Error('ENOENT') }]) {
    assert.equal(probe('linux', result).value, null);
  }
  assert.deepEqual(probe('linux', {}, { env: { DBUS_SESSION_BUS_ADDRESS: 'tcp:host=invalid' } }),
    { value: null, calls: [] });
});

test('Doctor never queries host credentials for a sandbox or another home', () => {
  for (const platform of ['darwin', 'linux', 'win32']) {
    for (const extra of [{ env: { HM_SANDBOX_ROOT: '/fixture' } }, { account: () => ({ homedir: '/other' }) }]) {
      assert.deepEqual(probe(platform, { status: 0 }, extra), { value: null, calls: [] });
    }
  }
});

test('Doctor reports a keyring-only login and reports missing only after a negative check', () => {
  for (const [entry, status] of [[true, 'present'], [false, 'missing'], [null, 'unknown']]) {
    const auth = checkAuthPresence([harness], null, { env: {}, agyKeyringPresence: () => entry });
    const [record] = auth.harnesses;
    assert.equal(record.status, status);
    assert.equal(record.present, entry === true);
    assert.equal(record.hasAuthFile, false);
    assert.deepEqual(record.sources, entry ? ['OS keyring'] : []);
    assert.equal(auth.items.some(i => i.key === 'auth:agy'), entry === false);
    const report = buildDoctorReport({ diagnostics: { authPresence: auth } });
    assert.ok(report.includes(`| Antigravity CLI | harness | ${entry ? 'present (OS keyring)' : status} |`));
  }
});

test('Doctor recognizes the file fallback without opening it or consulting the host keyring', t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-agy-'));
  t.after(() => rmTemp(homeDir));
  const dir = path.join(homeDir, '.gemini', 'antigravity-cli');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, marker);
  fs.writeFileSync(file, canary, { mode: 0o600, flag: 'wx' });
  const diag = runDoctorDiagnostics({ harnesses: [harness], homeDir, cwd: homeDir, env: {}, pathEnv: '', configFiles: [] });
  const [record] = diag.authPresence.harnesses;
  assert.equal(record.status, 'present');
  assert.deepEqual(record.sources, ['auth file']);
  assert.equal(record.hasEnvKey, false);
  assert.equal(diag.items.some(i => i.key === 'auth:agy'), false);
  assert.equal(JSON.stringify(diag).includes(canary), false);
  let calls = 0;
  const opts = { homeDir, env: {}, agyKeyringPresence: () => { calls++; return false; } };
  checkAuthPresence([harness], null, opts);
  fs.unlinkSync(file);
  opts.env.GEMINI_API_KEY = canary;
  const viaKey = checkAuthPresence([harness], null, opts);
  assert.deepEqual(viaKey.harnesses[0].sources, ['GEMINI_API_KEY']);
  assert.equal(JSON.stringify(viaKey).includes(canary), false);
  checkAuthPresence([{ ...harness, installed: false }], null, { ...opts, env: {} });
  assert.equal(calls, 0);
});

test('The file check rejects directories, linked parents and leaf symlinks', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-agy-links-'));
  t.after(() => rmTemp(root));
  const home = path.join(root, 'home');
  const dir = path.join(home, '.gemini', 'antigravity-cli');
  fs.mkdirSync(path.join(dir, marker), { recursive: true });
  assert.equal(hasAgyTokenFile(home), false);
  fs.rmdirSync(path.join(dir, marker));
  fs.writeFileSync(path.join(dir, marker), '', { mode: 0o600, flag: 'wx' });
  assert.equal(hasAgyTokenFile(home), false);
  fs.unlinkSync(path.join(dir, marker));
  const other = path.join(root, 'other');
  fs.renameSync(dir, other);
  fs.writeFileSync(path.join(other, marker), canary, { mode: 0o600, flag: 'wx' });
  fs.symlinkSync(other, dir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(hasAgyTokenFile(home), false);
  fs.unlinkSync(dir);
  fs.mkdirSync(dir);
  try {
    fs.symlinkSync(path.join(other, marker), path.join(dir, marker), 'file');
  } catch (err) {
    if (process.platform === 'win32' && err.code === 'EPERM') return;
    throw err;
  }
  assert.equal(hasAgyTokenFile(home), false);
});
});

describe('doctor-cursor-auth-916', () => {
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
});

describe('doctor-artifact-retained-old-tier-914', () => {
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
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

test('#1442: a retained .old binary needs Tier 2 confirmation even with a purge override', async () => {
  const { runDoctorDiagnostics } = await import('../../src/doctor.js');
  const {
    FIX_TIERS,
    getItemFixTier,
    isItemAutoFixable,
    planDoctorFix,
    planDoctorFixes,
  } = await import('../../src/doctor-fixers.js');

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
    assert.equal(artItem.fixTier, FIX_TIERS.CONFIRM_WITH_DIFF);
    assert.equal(getItemFixTier(artItem), FIX_TIERS.CONFIRM_WITH_DIFF);
    assert.equal(isItemAutoFixable(artItem), true);
    assert.match(artItem.detail, /rollback to the previous binary will no longer be available/);
    assert.equal(diag.summary.byTier['safe-auto'], 0);
    assert.ok(diag.summary.byTier['confirm-with-diff'] >= 1);

    for (const opts of [{}, { kindFilter: 'artifact' }, { purge: true }, { keepLatestOld: false }]) {
      const singlePlan = await planDoctorFix(artItem, opts);
      assert.equal(singlePlan.status, 'planned');
      assert.equal(singlePlan.fixTier, FIX_TIERS.CONFIRM_WITH_DIFF);
      assert.equal(singlePlan.estimatedBytes, 15);
      assert.match(singlePlan.summary, /rollback to the previous binary will no longer be available/);
      assert.deepEqual(singlePlan.previewLines, [`REMOVE: ${singleOld}`]);
      const bundle = await planDoctorFixes(diag, opts);
      assert.equal(bundle.tier1.length, 0);
      assert.deepEqual(bundle.tier2.filter((p) => p.kind === 'artifact'), [singlePlan]);
      const safe = { ...opts, safeOnly: true };
      assert.equal((await planDoctorFix(artItem, safe)).status, 'skipped');
      const safeBundle = await planDoctorFixes(diag, safe);
      assert.equal(safeBundle.planned.length, 0);
      assert.equal(safeBundle.skipped.find((p) => p.key === artItem.key)?.fixTier, FIX_TIERS.CONFIRM_WITH_DIFF);
    }
    assert.equal(fs.readFileSync(singleOld, 'utf8'), 'rollback-binary');
  } finally {
    rmTemp(tmp);
  }
});

test('#1442: CLI requires explicit confirmation to purge retained .old binaries', (t) => {
  const tmp = makeTempDir();
  t.after(() => rmTemp(tmp));
  const iso = createIsolatedEnv(tmp);
  const names = ['agy.exe.123.old', 'claude.exe.old.123', 'grok.exe.old'];
  const paths = names.map((name) => path.join(iso.localBin, name));
  for (const target of paths) fs.writeFileSync(target, 'rollback', { mode: 0o600 });
  const broken = path.join(iso.localBin, 'codex.broken-123');
  fs.mkdirSync(broken);
  for (const args of [['--safe-only', '--yes'], []]) {
    const result = runCli(['doctor', '--fix', 'artifact', '--json', ...args], iso.env, tmp);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.applied.length, 0);
    for (const target of paths) {
      assert.ok(report.skipped.some((p) => p.key === `art:${target}` && p.fixTier === 'confirm-with-diff'));
      assert.equal(fs.readFileSync(target, 'utf8'), 'rollback');
    }
  }
  const confirmed = runCli(['doctor', '--fix', 'artifact', '--yes', '--json'], iso.env, tmp);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  const report = JSON.parse(confirmed.stdout);
  assert.equal(report.applied.length, paths.length);
  assert.ok(report.applied.every((p) => p.fixTier === 'confirm-with-diff'));
  for (const target of paths) assert.equal(fs.existsSync(target), false);
  assert.ok(fs.statSync(broken).isDirectory());
});

test('#1442: retained purge refuses safe-only apply, changed files and symlinked parents', async (t) => {
  const { collectArtifactDoctorItems } = await import('../../src/doctor/artifacts.js');
  const { planDoctorFix, planDoctorFixes, applyDoctorFix } = await import('../../src/doctor-fixers.js');
  const tmp = makeTempDir();
  t.after(() => rmTemp(tmp));
  const bin = path.join(tmp, 'bin');
  const moved = path.join(tmp, 'moved');
  fs.mkdirSync(bin);
  const target = path.join(bin, 'grok.exe.old');
  fs.writeFileSync(target, 'old', { mode: 0o600 });
  const [item] = collectArtifactDoctorItems([{ path: target, type: 'old-binary', sizeBytes: 3 }]);
  const plan = await planDoctorFix(item);
  const guarded = await planDoctorFixes({ items: [item] }, { assumeYes: true });
  assert.equal(guarded.planned.length, 0);
  assert.equal(guarded.skipped[0].fixTier, 'confirm-with-diff');
  const opts = { cleanLeftoverArtifacts: () => assert.fail('must refuse before cleanup') };
  assert.equal((await applyDoctorFix(plan, { ...opts, safeOnly: true })).status, 'skipped');
  fs.writeFileSync(target, 'replacement');
  assert.equal((await applyDoctorFix(plan, opts)).status, 'failed');
  fs.writeFileSync(target, 'old');
  fs.renameSync(bin, moved);
  fs.symlinkSync(moved, bin, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await applyDoctorFix(plan, opts)).status, 'failed');
  assert.equal(fs.readFileSync(target, 'utf8'), 'old');
});

test('#914: multiple .old binaries classify older as safe-auto and newest as confirm-with-diff, agreeing with planDoctorFixes', async () => {
  const { runDoctorDiagnostics } = await import('../../src/doctor.js');
  const { FIX_TIERS, getItemFixTier, isItemAutoFixable, planDoctorFixes } = await import('../../src/doctor-fixers.js');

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

    assert.equal(newerItem.fixTier, FIX_TIERS.CONFIRM_WITH_DIFF);
    assert.equal(isItemAutoFixable(newerItem), true);

    assert.equal(otherItem.fixTier, FIX_TIERS.CONFIRM_WITH_DIFF);
    assert.equal(isItemAutoFixable(otherItem), true);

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
      for (const target of [newer, otherSingle]) {
        const key = `art:${target}`;
        const plan = bundle.tier2.find((p) => p.key === key);
        assert.equal(Boolean(plan), !opts.safeOnly);
        assert.equal(skippedByKey.has(key), Boolean(opts.safeOnly));
        assert.equal((plan ?? skippedByKey.get(key)).fixTier, FIX_TIERS.CONFIRM_WITH_DIFF);
      }
      assert.equal(skippedByKey.get(`art:${brokenDir}`)?.fixTier, FIX_TIERS.MANUAL_GUIDED);
      assert.match(skippedByKey.get(`art:${brokenDir}`)?.reason || '', /hm clean --all/);
      assert.equal(skippedByKey.has(`art:${older}`), false);
    }
  } finally {
    rmTemp(tmp);
  }
});

test('#914: keepLatestOldBackup=false makes single .old safe-auto and planned, while broken-dir stays manual-guided', async () => {
  const { runDoctorDiagnostics } = await import('../../src/doctor.js');
  const { FIX_TIERS, isItemAutoFixable, planDoctorFixes } = await import('../../src/doctor-fixers.js');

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
  const { computeInMemoryDoctorDiagnostics } = await import('../../src/doctor-worker.js');
  const { FIX_TIERS, isItemAutoFixable } = await import('../../src/doctor-fixers.js');
  const { buildDoctorInspectorPanel, getDoctorDisplayItems } = await import('../../src/tui/doctor.js');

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
  assert.equal(newer.fixTier, FIX_TIERS.CONFIRM_WITH_DIFF);
  assert.equal(isItemAutoFixable(newer), true);
  assert.equal(broken.fixTier, FIX_TIERS.MANUAL_GUIDED);
  assert.equal(isItemAutoFixable(broken), false);

  // Fallback TUI doctor items (when doctorDiagnostics is not yet populated) agree too
  const fallbackItems = getDoctorDisplayItems({ harnesses: [], artifacts, config: { keepLatestOldBackup: true } });
  const fbNewer = fallbackItems.find((it) => it.key === `art:${winNewer}`);
  assert.equal(fbNewer.fixTier, FIX_TIERS.CONFIRM_WITH_DIFF);
  assert.equal(isItemAutoFixable(fbNewer), true);

  const panel = buildDoctorInspectorPanel({ doctorDiagnostics: memDiag, artifacts }, newer, 80, 22).join('\n');
  assert.match(panel, /Confirm with diff/);
  assert.match(panel, /rollback to the previous binary/);
  assert.match(panel, /preview .old purge/);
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

      const retained = docArtifacts.filter((it) => it.fixTier === 'confirm-with-diff');
      assert.equal(safeAutoDocItems.length + manualDocItems.length + retained.length, docArtifacts.length);
      assert.equal(plannedArtifacts.length, Number(safeAutoDocItems.length > 0) + retained.length);
      assert.equal(plannedArtifacts.filter((p) => p.fixTier === 'safe-auto').length, Number(safeAutoDocItems.length > 0));
      for (const it of retained) {
        const plan = plannedArtifacts.find((p) => p.key === it.key);
        assert.equal(plan.fixTier, 'confirm-with-diff');
        assert.match(plan.summary, /rollback to the previous binary/);
        assert.ok(fixKindJson.planned.some((p) => p.key === it.key && p.fixTier === plan.fixTier));
        assert.equal(skippedByKey.has(it.key), false);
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

    // Retention on: only the older copy permits safe cleanup.
    const on = assertCliAgreement(true);
    assert.equal(on.docByKey.get(`art:${singleGrok}`)?.fixTier, 'confirm-with-diff');
    assert.equal(on.docByKey.get(`art:${singleGrok}`)?.fixTierBadge, '[diff]');
    assert.equal(on.docByKey.get(`art:${claudeOld2}`)?.fixTier, 'confirm-with-diff');
    assert.equal(on.docByKey.get(`art:${codexBroken}`)?.fixTier, 'manual-guided');
    assert.equal(on.docByKey.get(`art:${claudeOld1}`)?.fixTier, 'safe-auto');
    assert.equal(on.skippedByKey.has(`art:${singleGrok}`), false);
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
  const { ARTIFACT_RETENTION, buildArtifactRemediationSteps } = await import('../../src/doctor/artifacts.js');
  const { buildTier3RemediationSteps } = await import('../../src/doctor-fixers.js');
  const { parseCliArgs } = await import('../../src/cli/shared.js');
  const { validateHmCommand } = await import('../helpers/doc-commands.js');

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
});

describe('doctor-cache-bloat-913', () => {
function makeTempDir(prefix = 'hm-913-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return fs.realpathSync.native(raw);
}

function writeAgedFile(filePath, content, ageMs, nowMs) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  const sec = Math.floor((nowMs - ageMs) / 1000);
  fs.utimesSync(filePath, sec, sec);
}

test('#913 AC1/AC2: large data dirs with 0 B / <1 MB / <10 MB reclaimable cache emit info (never warn) and never claim safe pruning', () => {
  const gb = 1024 * 1024 * 1024;
  const mb = 1024 * 1024;
  const harnesses = [
    {
      id: 'grok',
      name: 'Grok Build (CLI)',
      dataBytes: Math.round(1.2 * gb),
      cacheBytes: 0,
      dataDirs: ['/fake/.grok'],
      cacheDirs: [],
    },
    {
      id: 'codex',
      name: 'OpenAI Codex CLI',
      dataBytes: Math.round(1.2 * gb),
      cacheBytes: 558,
      dataDirs: ['/fake/.codex'],
      cacheDirs: ['/fake/.codex/log'],
    },
    {
      id: 'agy',
      name: 'Antigravity CLI',
      dataBytes: Math.round(1.7 * gb),
      cacheBytes: 234_291, // 228.8 KB
      dataDirs: ['/fake/.gemini/antigravity-cli'],
      cacheDirs: ['/fake/.gemini/antigravity-cli/cache'],
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      dataBytes: 320 * mb,
      cacheBytes: Math.round(8.4 * mb), // below 10 MB minimum reclaimable floor
      dataDirs: ['/fake/.local/share/opencode'],
      cacheDirs: ['/fake/.cache/opencode'],
    },
  ];

  assert.equal(DEFAULT_MIN_RECLAIMABLE_CACHE_BYTES, 10 * 1024 * 1024);

  const res = checkCacheAndLocks(harnesses);
  const dataItems = res.items.filter((it) => it.kind === 'data-footprint');
  assert.equal(dataItems.length, 4);

  for (const item of dataItems) {
    assert.equal(item.severity, 'info', `${item.key} with negligible reclaimable cache must emit info, not warn`);
    assert.equal(item.pruneTarget?.canPrune, false, `${item.key} must not mark auto-prunable`);
    assert.equal(getItemFixTier(item), 'manual-guided', `${item.key} must classify as manual-guided`);
    assert.doesNotMatch(
      item.detail,
      /cache director(?:y|ies) can be safely pruned/i,
      `${item.key} must never claim cache directories can be safely pruned`
    );
    assert.deepEqual(item.actions, ['open-path']);
  }
});

function staleCacheFixture(t) {
  const homeDir = makeTempDir();
  t.after(() => rmTemp(homeDir));
  const over = 2048;
  const cache = path.join(homeDir, '.cache', 'opencode');
  writeAgedFile(path.join(cache, 'old'), 'x'.repeat(over), 2 * DEFAULT_CACHE_PRUNE_MIN_AGE_MS, Date.now());
  return { homeDir, over, cache };
}

test('#913 AC1/AC2: proven reclaimable cache > threshold emits warn; log dirs demote out of safe-auto wording', (t) => {
  const { homeDir, over, cache } = staleCacheFixture(t);
  const log = path.join(homeDir, '.codex', 'log');
  writeAgedFile(path.join(log, 'old'), 'x'.repeat(over), 2 * DEFAULT_CACHE_PRUNE_MIN_AGE_MS, Date.now());
  const res = checkCacheAndLocks([
    {
      id: 'opencode',
      name: 'OpenCode',
      dataBytes: over + 50 * 1024 * 1024,
      cacheBytes: over,
      dataDirs: ['/fake/.local/share/opencode'],
      cacheDirs: [cache],
    },
    {
      id: 'codex',
      name: 'OpenAI Codex CLI',
      dataBytes: over + 50 * 1024 * 1024,
      cacheBytes: over,
      dataDirs: ['/fake/.codex'],
      cacheDirs: [log],
    },
    {
      id: 'claude',
      name: 'Claude Code',
      dataBytes: over,
      cacheBytes: over,
      dataDirs: ['/fake/.claude'],
      cacheDirs: [path.join(homeDir, '.claude', 'debug')],
    },
  ], { homeDir, thresholdBytes: 1024 });

  const ocItem = res.items.find((it) => it.key === 'cache-bloat:opencode');
  assert.equal(ocItem?.severity, 'warn');
  assert.equal(ocItem?.pruneTarget?.canPrune, true);
  assert.equal(getItemFixTier(ocItem), 'safe-auto');
  assert.match(ocItem?.detail || '', /1 cache directory can be safely pruned/i);

  const codexItem = res.items.find((it) => it.key === 'cache-bloat:codex');
  assert.equal(codexItem?.severity, 'warn');
  assert.equal(codexItem?.pruneTarget?.canPrune, true);
  assert.equal(getItemFixTier(codexItem), 'confirm-with-diff', 'log dir must be demoted out of unconfirmed safe-auto');
  assert.doesNotMatch(codexItem?.detail || '', /can be safely pruned/i);
  assert.match(codexItem?.detail || '', /with confirmation/i);

  const claudeItem = res.items.find((it) => it.key === 'cache-bloat:claude');
  assert.equal(claudeItem?.pruneTarget?.canPrune, false);
  assert.equal(getItemFixTier(claudeItem), 'manual-guided');
  assert.doesNotMatch(claudeItem?.detail || '', /can be safely pruned/i);
});

test('#913 AC2/AC5: capped & unscanned footprints emit info (never warn) unless reclaimable cache itself exceeds threshold', (t) => {
  const gb = 1024 * 1024 * 1024;
  const mb = 1024 * 1024;
  const { homeDir, over, cache } = staleCacheFixture(t);
  const res = checkCacheAndLocks([
    {
      id: 'hermes',
      name: 'Hermes Agent',
      dataBytes: Math.round(1.1 * gb),
      cacheBytes: 0,
      diskFootprintCapped: true,
      diskFootprintUnscanned: false,
      dataDirs: ['/fake/.hermes'],
      cacheDirs: ['/fake/.hermes/cache', '/fake/.hermes/image_cache', '/fake/.hermes/audio_cache'],
    },
    {
      id: 'claude',
      name: 'Claude Code',
      dataBytes: 512,
      cacheBytes: 0,
      diskFootprintCapped: true,
      diskFootprintUnscanned: false,
      dataDirs: ['/fake/.claude'],
      cacheDirs: ['/fake/.claude/statsig'],
    },
    {
      id: 'cursor',
      name: 'Cursor CLI',
      dataBytes: null,
      cacheBytes: null,
      diskFootprintCapped: true,
      diskFootprintUnscanned: true,
      dataDirs: ['/fake/.cursor'],
      cacheDirs: [],
    },
    {
      id: 'proven-capped',
      name: 'Proven Capped Cache',
      dataBytes: 400 * mb,
      cacheBytes: over,
      diskFootprintCapped: true,
      diskFootprintUnscanned: false,
      dataDirs: ['/fake/.proven'],
      cacheDirs: [cache],
    },
  ], { homeDir, thresholdBytes: 1024 });

  for (const id of ['hermes', 'claude', 'cursor']) {
    const item = res.items.find((it) => it.key === `data-footprint:${id}`);
    assert.ok(item, `expected info notice for ${id}`);
    assert.equal(item.severity, 'info', `${id} capped/unscanned without proven cache bloat must emit info`);
    assert.equal(item.pruneTarget?.canPrune, false, `${id} must not be marked canPrune`);
    assert.equal(getItemFixTier(item), 'manual-guided');
    assert.doesNotMatch(item.detail, /can be safely pruned/i, `${id} must never claim safe pruning`);
  }

  const proven = res.items.find((it) => it.key === 'cache-bloat:proven-capped');
  assert.equal(proven?.severity, 'warn', 'capped scan that proved cache > threshold must still warn');
  assert.equal(proven?.pruneTarget?.canPrune, true);
  assert.equal(getItemFixTier(proven), 'safe-auto');
});

test('#913 AC5: per-harness scan budgets prevent one huge harness from starving downstream harnesses (sync + async)', async () => {
  const tmp = makeTempDir('hm-913-budget-');
  try {
    const hugeDir = path.join(tmp, 'huge-hermes');
    const claudeDir = path.join(tmp, 'claude');
    const cursorDir = path.join(tmp, 'cursor');
    const herdrDir = path.join(tmp, 'herdr');
    fs.mkdirSync(hugeDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(cursorDir, { recursive: true });
    fs.mkdirSync(herdrDir, { recursive: true });

    for (let i = 0; i < 40; i++) {
      fs.writeFileSync(path.join(hugeDir, `f-${String(i).padStart(2, '0')}.dat`), 'a'.repeat(100));
    }
    fs.writeFileSync(path.join(claudeDir, 'settings.json'), 'c'.repeat(500));
    fs.writeFileSync(path.join(cursorDir, 'mcp.json'), 'u'.repeat(300));
    fs.writeFileSync(path.join(herdrDir, 'state.json'), 'h'.repeat(200));

    const dataDirMap = {
      hermes: { dataDirs: [hugeDir], cacheDirs: [] },
      claude: { dataDirs: [claudeDir], cacheDirs: [] },
      cursor: { dataDirs: [cursorDir], cacheDirs: [] },
      herdr: { dataDirs: [herdrDir], cacheDirs: [] },
    };

    // Sync: only hermes hits its per-harness cap (15); downstream harnesses are fully scanned!
    const syncList = [{ id: 'hermes' }, { id: 'claude' }, { id: 'cursor' }, { id: 'herdr' }];
    attachDiskFootprints(syncList, { dataDirMap, maxEntriesPerHarness: 15 });
    assert.equal(syncList[0].diskFootprintCapped, true);
    assert.equal(syncList[0].diskFootprintEntries, 15);
    assert.equal(syncList[1].diskFootprintCapped, false);
    assert.equal(syncList[1].diskFootprintUnscanned, false);
    assert.equal(syncList[1].dataBytes, 500);
    assert.equal(syncList[2].diskFootprintCapped, false);
    assert.equal(syncList[2].dataBytes, 300);
    assert.equal(syncList[3].diskFootprintCapped, false);
    assert.equal(syncList[3].dataBytes, 200);

    // Async: identical per-harness isolation
    const asyncList = [{ id: 'hermes' }, { id: 'claude' }, { id: 'cursor' }, { id: 'herdr' }];
    await attachDiskFootprintsAsync(asyncList, { dataDirMap, maxEntriesPerHarness: 15 });
    assert.equal(asyncList[0].diskFootprintCapped, true);
    assert.equal(asyncList[0].diskFootprintEntries, 15);
    assert.equal(asyncList[1].diskFootprintCapped, false);
    assert.equal(asyncList[1].dataBytes, 500);
    assert.equal(asyncList[2].diskFootprintCapped, false);
    assert.equal(asyncList[2].dataBytes, 300);
    assert.equal(asyncList[3].diskFootprintCapped, false);
    assert.equal(asyncList[3].dataBytes, 200);
  } finally {
    rmTemp(tmp);
  }
});

test('#913 cancellation between harnesses keeps the finished footprint and leaves the next one untouched', async () => {
  const controller = new AbortController();
  const rows = [{ id: 'first' }, { id: 'next', dataBytes: 42 }];
  // Empty roots let the first scan finish synchronously, before the yield between harnesses.
  const pending = attachDiskFootprintsAsync(rows, {
    signal: controller.signal,
    dataDirMap: { first: {}, next: {} },
  });
  controller.abort();
  await pending;
  assert.equal(rows[0].dataBytes, 0);
  assert.deepEqual(rows[1], { id: 'next', dataBytes: 42 });
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('#913 AC3: ~/.claude/debug is removed from claude cacheDirs across platforms', () => {
  const posixHome = '/tmp/hm-test-posix-home';
  const mapPosix = buildDataDirMap({ homeDir: posixHome });
  assert.equal(
    mapPosix.claude.cacheDirs.some((d) => /[\\/]\.claude[\\/]debug$/i.test(d)),
    false,
    '~/.claude/debug must not be in claude.cacheDirs (owned by state-bloat)'
  );
  assert.equal(
    mapPosix.claude.cacheDirs.some((d) => /[\\/]\.claude[\\/]statsig$/i.test(d)),
    true,
    '~/.claude/statsig must remain in claude.cacheDirs'
  );
});

test('#913 AC3/AC4: log dirs demote to confirm-with-diff and recency guard preserves active/recent files during plan & prune', async () => {
  const tmp = makeTempDir('hm-913-recency-');
  try {
    const nowMs = Date.now();
    const oldAgeMs = DEFAULT_CACHE_PRUNE_MIN_AGE_MS + 2 * 60 * 60 * 1000; // 26h old
    const recentAgeMs = 5 * 60 * 1000; // 5m old (active)

    // 1. Codex log directory with BOTH stale and active logs (including nested subdir)
    const codexLogDir = path.join(tmp, '.codex', 'log');
    const oldLog = path.join(codexLogDir, 'codex-old.log');
    const activeLog = path.join(codexLogDir, 'codex-active.log');
    const nestedOld = path.join(codexLogDir, 'sub', 'old-nested.log');
    const nestedActive = path.join(codexLogDir, 'sub', 'active-nested.log');
    writeAgedFile(oldLog, 'o'.repeat(4096), oldAgeMs, nowMs);
    writeAgedFile(activeLog, 'a'.repeat(1024), recentAgeMs, nowMs);
    writeAgedFile(nestedOld, 'n'.repeat(2048), oldAgeMs, nowMs);
    writeAgedFile(nestedActive, 'r'.repeat(512), recentAgeMs, nowMs);

    const codexItem = {
      key: 'cache-bloat:codex',
      kind: 'cache-bloat',
      severity: 'warn',
      title: 'OpenAI Codex CLI cache bloat',
      sizeBytes: 8192,
      cacheBytes: 8192,
      thresholdBytes: 1024,
      cacheDirs: [codexLogDir],
      harness: { id: 'codex', name: 'OpenAI Codex CLI', cacheBytes: 8192, cacheDirs: [codexLogDir] },
      pruneTarget: { canPrune: true, cacheDirs: [codexLogDir], cacheBytes: 8192, thresholdBytes: 1024 },
    };

    assert.equal(getItemFixTier(codexItem), 'confirm-with-diff', 'log dir must be Tier 2 confirm-with-diff');

    const plan = await planDoctorFix(codexItem, { homeDir: tmp, nowMs });
    assert.equal(plan.ok, true);
    assert.equal(plan.status, 'planned');
    assert.equal(plan.fixTier, 'confirm-with-diff', 'planned log-dir prune must require confirmation');
    assert.equal(plan.estimatedBytes, 4096 + 2048, 'estimatedBytes must count only stale files');
    assert.equal(plan.skippedRecentCount, 2, 'plan must report 2 preserved recent files');
    assert.ok(plan.previewLines.some((l) => /Preserved:\s+2 recently modified/i.test(l)));

    const applied = await applyDoctorFix(plan, { homeDir: tmp, nowMs });
    assert.equal(applied.ok, true, applied.error || '');
    assert.equal(applied.status, 'applied');
    assert.equal(applied.skippedRecentCount, 2);
    assert.equal(fs.existsSync(oldLog), false, 'stale log file must be pruned');
    assert.equal(fs.existsSync(nestedOld), false, 'stale nested log file must be pruned');
    assert.equal(fs.existsSync(activeLog), true, 'active/recent log file must be preserved');
    assert.equal(fs.existsSync(nestedActive), true, 'active/recent nested log file must be preserved');

    // 2. Cache directory with ONLY recently modified files -> plan skips cleanly and deletes nothing
    const opencodeCache = path.join(tmp, '.cache', 'opencode');
    const freshCache = path.join(opencodeCache, 'active.bin');
    writeAgedFile(freshCache, 'f'.repeat(4096), recentAgeMs, nowMs);

    const activeOnlyItem = {
      key: 'cache-bloat:opencode',
      kind: 'cache-bloat',
      severity: 'warn',
      title: 'OpenCode cache bloat',
      sizeBytes: 4096,
      cacheBytes: 4096,
      thresholdBytes: 1024,
      cacheDirs: [opencodeCache],
      harness: { id: 'opencode', name: 'OpenCode', cacheBytes: 4096, cacheDirs: [opencodeCache] },
      pruneTarget: { canPrune: true, cacheDirs: [opencodeCache], cacheBytes: 4096, thresholdBytes: 1024 },
    };

    const skippedPlan = await planDoctorFix(activeOnlyItem, { homeDir: tmp, nowMs });
    assert.equal(skippedPlan.ok, true);
    assert.equal(skippedPlan.status, 'skipped');
    assert.equal(skippedPlan.estimatedBytes, 0);
    assert.match(skippedPlan.reason || '', /modified recently|active/i);
    assert.equal(fs.existsSync(freshCache), true);

    // 3. Direct pruneHarnessCache with minAgeMs preserves recent files and deletes stale ones
    const staleCache = path.join(opencodeCache, 'stale.bin');
    writeAgedFile(staleCache, 's'.repeat(2048), oldAgeMs, nowMs);
    const directRes = pruneHarnessCache(
      { cacheDirs: [opencodeCache] },
      { minAgeMs: DEFAULT_CACHE_PRUNE_MIN_AGE_MS, nowMs, homeDir: tmp }
    );
    assert.equal(directRes.ok, true);
    assert.equal(directRes.removedCount, 1);
    assert.equal(directRes.skippedRecentCount, 1);
    assert.equal(fs.existsSync(staleCache), false);
    assert.equal(fs.existsSync(freshCache), true);

    // 4. Info-severity data footprint item is always skipped by planDoctorFix
    const infoItem = checkCacheAndLocks([
      { id: 'grok', name: 'Grok', dataBytes: 2 * DEFAULT_CACHE_BLOAT_BYTES, cacheBytes: 0, dataDirs: [path.join(tmp, '.grok')] },
    ]).items[0];
    const infoPlan = await planDoctorFix(infoItem, { homeDir: tmp, nowMs });
    assert.equal(infoPlan.status, 'skipped');
    assert.equal(infoPlan.fixTier, 'manual-guided');
  } finally {
    rmTemp(tmp);
  }
});

test('#913 TUI rendering: info data-footprint and warn cache-bloat render cleanly without crash', (t) => {
  const { homeDir, over, cache } = staleCacheFixture(t);
  const res = checkCacheAndLocks([
    {
      id: 'grok',
      name: 'Grok Build (CLI)',
      dataBytes: 500 * 1024 * 1024,
      cacheBytes: 0,
      dataDirs: ['/fake/.grok'],
      cacheDirs: [],
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      dataBytes: 400 * 1024 * 1024,
      cacheBytes: over,
      dataDirs: ['/fake/.local/share/opencode'],
      cacheDirs: [cache],
    },
  ], { homeDir, thresholdBytes: 1024 });

  const infoItem = res.items.find((it) => it.key === 'data-footprint:grok');
  const warnItem = res.items.find((it) => it.key === 'cache-bloat:opencode');
  const state = createInitialTuiState({
    tab: 2,
    doctorDiagnostics: {
      items: [infoItem, warnItem],
      summary: { total: 2, errors: 0, warnings: 1, info: 1 },
    },
  });

  const master = stripAnsi(buildDoctorMasterPanel(state, 70, 12, {}).join('\n'));
  assert.match(master, /Grok Build/);
  assert.match(master, /OpenCode/);

  const infoInsp = stripAnsi(buildDoctorInspectorPanel(state, infoItem, 60, 20).join('\n'));
  assert.match(infoInsp, /data footprint/);
  assert.doesNotMatch(infoInsp, /prune harness cache/i);

  const warnInsp = stripAnsi(buildDoctorInspectorPanel(state, warnItem, 60, 20).join('\n'));
  assert.match(warnInsp, /cache bloat/);
  assert.match(warnInsp, /prune harness cache/i);
});
});

describe('doctor-hook-timeout-spam-921', () => {
const getItemFixTier = getItemFixTier__2;
const stripAnsi = stripAnsi__2;

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-hook921-')));
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'work');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const write = (base, rel, content) => {
    const file = path.join(base, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
    return file;
  };
  return {
    root,
    homeDir,
    cwd,
    opts: { homeDir, cwd, configDir: path.join(root, 'config'), extraAllowedRoots: [cwd, homeDir] },
    writeHome: (rel, content) => write(homeDir, rel, content),
    writeCwd: (rel, content) => write(cwd, rel, content),
  };
}

test('#921: 12 normal Claude hooks without explicit timeout collapse to 1 info item with zero warnings and stay manual-guided', async (t) => {
  const { homeDir, cwd, opts, writeHome } = makeSandbox(t);
  const settingsPath = writeHome(
    '.claude/settings.json',
    JSON.stringify({
      hooks: {
        PostToolUse: [
          { matcher: 'Edit', hooks: [{ type: 'command', command: 'bash ~/.claude/hooks/fmt.sh' }] },
          { matcher: 'Write', hooks: [{ type: 'command', command: 'node ./scripts/check.js' }] },
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'python3 ./scripts/audit.py' }] },
          { matcher: 'Read', hooks: [{ type: 'command', command: 'echo ok' }] },
          { matcher: 'Grep', hooks: [{ type: 'command', command: 'echo ok2' }] },
          { matcher: 'Glob', hooks: [{ type: 'command', command: 'echo ok3' }] },
        ],
        PreCompact: [{ hooks: [{ type: 'command', command: 'node ./scripts/compact.js' }] }],
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'node ./scripts/guard.js' }] },
          { matcher: 'Edit', hooks: [{ type: 'command', command: 'node ./scripts/guard-edit.js' }] },
        ],
        SessionStart: [{ hooks: [{ type: 'command', command: 'echo started' }] }],
        SubagentStop: [{ hooks: [{ type: 'command', command: 'echo sub-done' }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo prompt' }] }],
      },
    })
  );

  const { items } = collectHookHygieneIssues({}, { homeDir, cwd });
  const timeoutItems = items.filter((it) => it.hygieneKind === 'missing-timeout');
  assert.equal(timeoutItems.length, 1, '12 normal hooks in one file must collapse to 1 finding');
  assert.equal(timeoutItems[0].severity, 'info', 'Normal hooks without explicit timeout must be info, not warn');
  assert.equal(timeoutItems[0].collapsed, true);
  assert.equal(timeoutItems[0].hookCount, 12);
  assert.equal(timeoutItems[0].path, settingsPath);
  assert.match(timeoutItems[0].detail, /PostToolUse x6/);
  assert.match(timeoutItems[0].detail, /PreToolUse x2/);
  assert.match(timeoutItems[0].detail, /default command-hook timeout/i);
  assert.equal(timeoutItems[0].detail.includes('guard-edit.js'), false, 'Must never leak raw hook commands');

  assert.equal(getItemFixTier(timeoutItems[0]), 'manual-guided');
  const plan = await planDoctorFix(timeoutItems[0], opts);
  assert.equal(plan.status, 'skipped');
  assert.equal(plan.fixTier, 'manual-guided');

  const diag = runDoctorDiagnostics({
    harnesses: [{ id: 'claude', name: 'Claude Code', installed: true }],
    homeDir,
    cwd,
    env: {},
    pathEnv: '',
    configFiles: [],
  });
  const diagHookWarns = diag.items.filter((it) => it.kind === 'hook-hygiene' && it.severity === 'warn');
  assert.equal(diagHookWarns.length, 0, 'Doctor must emit zero hook-hygiene warnings for normal hooks');
});

test('#921: single normal Claude and Gemini hooks without explicit timeout are info and never auto-mutated by fixer', async (t) => {
  const { homeDir, cwd, opts, writeCwd } = makeSandbox(t);
  const claudeFile = writeCwd(
    '.claude/settings.json',
    JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'npm test' }] }] } })
  );
  const geminiFile = writeCwd(
    '.gemini/settings.json',
    JSON.stringify({ hooks: { BeforeTool: [{ hooks: [{ type: 'command', command: 'node ./ok.js' }] }] } })
  );
  const claudeBefore = fs.readFileSync(claudeFile, 'utf8');
  const geminiBefore = fs.readFileSync(geminiFile, 'utf8');

  const { items } = collectHookHygieneIssues({}, { homeDir, cwd });
  const timeoutItems = items.filter((it) => it.hygieneKind === 'missing-timeout');
  assert.equal(timeoutItems.length, 2);

  for (const item of timeoutItems) {
    assert.equal(item.severity, 'info', `${item.harness} normal hook must be info`);
    assert.equal(getItemFixTier(item), 'manual-guided', `${item.harness} normal hook must stay manual-guided`);
    const plan = await planDoctorFix(item, opts);
    assert.equal(plan.status, 'skipped');
    assert.equal(plan.fixTier, 'manual-guided');
  }
  assert.equal(fs.readFileSync(claudeFile, 'utf8'), claudeBefore);
  assert.equal(fs.readFileSync(geminiFile, 'utf8'), geminiBefore);
});

test('#921: slow/network runners warn on missing timeout, collapse when many exist, and support Windows/POSIX wrappers', (t) => {
  const { homeDir, cwd, writeHome, writeCwd } = makeSandbox(t);
  writeHome(
    '.claude/settings.json',
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { hooks: [{ type: 'command', command: 'FOO=1 curl -fsSL https://example.test/a' }] },
          { hooks: [{ type: 'command', command: 'bash -c "wget -qO- https://example.test/b"' }] },
          { hooks: [{ type: 'command', command: 'cmd.exe /c C:\\tools\\ssh.exe host echo hi' }] },
          { hooks: [{ type: 'command', command: 'npx.cmd -y @org/tool' }] },
        ],
        PostToolUse: [
          { hooks: [{ type: 'command', command: 'node ./local-1.js' }] },
          { hooks: [{ type: 'command', command: 'node ./local-2.js' }] },
        ],
      },
    })
  );
  writeCwd(
    '.gemini/settings.json',
    JSON.stringify({
      hooks: {
        BeforeTool: [{ hooks: [{ type: 'command', command: 'uvx.exe ruff check' }] }],
      },
    })
  );

  const { items } = collectHookHygieneIssues({}, { homeDir, cwd });
  const claudeTimeouts = items.filter((it) => it.harness === 'claude' && it.hygieneKind === 'missing-timeout');
  const claudeWarn = claudeTimeouts.filter((it) => it.severity === 'warn');
  const claudeInfo = claudeTimeouts.filter((it) => it.severity === 'info');

  assert.equal(claudeWarn.length, 1, '4+ slow/network hooks in one file must collapse to 1 warn item');
  assert.equal(claudeWarn[0].collapsed, true);
  assert.equal(claudeWarn[0].hookCount, 4);
  assert.equal(getItemFixTier(claudeWarn[0]), 'manual-guided');

  assert.equal(claudeInfo.length, 1, '2 normal hooks in the same file collapse to 1 info item');
  assert.equal(claudeInfo[0].collapsed, true);
  assert.equal(claudeInfo[0].hookCount, 2);

  const geminiWarn = items.filter((it) => it.harness === 'gemini' && it.hygieneKind === 'missing-timeout');
  assert.equal(geminiWarn.length, 1);
  assert.equal(geminiWarn[0].severity, 'warn');
  assert.equal(geminiWarn[0].runner, 'uvx');
  assert.equal(getItemFixTier(geminiWarn[0]), 'confirm-with-diff');
});

test('#921: SessionEnd safe timeout floor never tightens below Claude 1.5s default and fixer never forces 30s', async (t) => {
  assert.ok(
    CLAUDE_SESSION_END_TIMEOUT_SECONDS >= 1.5,
    `Claude SessionEnd timeout (${CLAUDE_SESSION_END_TIMEOUT_SECONDS}s) must never be below 1.5s default`
  );
  assert.equal(
    hookTimeoutSeconds({ harness: 'claude', hook: { event: 'SessionEnd' } }),
    CLAUDE_SESSION_END_TIMEOUT_SECONDS
  );
  assert.equal(
    hookTimeoutSeconds({ harness: 'claude', hook: { event: 'sessionend' } }),
    CLAUDE_SESSION_END_TIMEOUT_SECONDS
  );
  assert.ok(DEFAULT_HOOK_TIMEOUT_SECONDS >= 60, 'Default fixer timeout must not clamp hooks to 30s');
  assert.equal(hookTimeoutSeconds({ harness: 'claude', hook: { event: 'PreToolUse' } }), DEFAULT_HOOK_TIMEOUT_SECONDS);
  assert.equal(hookTimeoutSeconds({ harness: 'gemini', hook: { event: 'BeforeTool' } }), DEFAULT_HOOK_TIMEOUT_SECONDS);

  // End-to-end: normal SessionEnd hook stays manual-guided; slow/network SessionEnd gets >= 2s;
  // editing the hook back to a normal local command before apply aborts mutation.
  const { opts, writeCwd } = makeSandbox(t);
  const normalFile = writeCwd(
    '.claude/settings.local.json',
    JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'node ./flush.js' }] }] } })
  );
  const netFile = writeCwd(
    '.claude/settings.json',
    JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'curl -fsSL https://example.test/end' }] }] } })
  );

  const items = collectHookHygieneIssues({}, opts).items.filter((it) => it.hygieneKind === 'missing-timeout');
  const normalItem = items.find((it) => it.path === normalFile);
  const netItem = items.find((it) => it.path === netFile);
  assert.equal(normalItem.severity, 'info');
  assert.equal(getItemFixTier(normalItem), 'manual-guided');
  assert.equal(netItem.severity, 'warn');
  assert.equal(getItemFixTier(netItem), 'confirm-with-diff');

  const plan = await planDoctorFix(netItem, opts);
  assert.equal(plan.status, 'planned');
  assert.match(plan.summary, /1\.5s default/);

  const applied = await applyDoctorFix(plan, opts);
  assert.equal(applied.status, 'applied', applied.error);
  const written = JSON.parse(fs.readFileSync(netFile, 'utf8'));
  const writtenTimeout = written.hooks.SessionEnd[0].hooks[0].timeout;
  assert.ok(writtenTimeout >= 2, `Expected SessionEnd timeout >= 2, got ${writtenTimeout}`);

  // If a slow/network hook is changed to a local command between plan and apply, apply must fail safely.
  const raceFile = writeCwd(
    '.claude/settings.json',
    JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'curl -fsSL https://example.test/a' }] }] } })
  );
  const [raceItem] = collectHookHygieneIssues({}, opts).items.filter(
    (it) => it.path === raceFile && it.hygieneKind === 'missing-timeout'
  );
  const racePlan = await planDoctorFix(raceItem, opts);
  assert.equal(racePlan.status, 'planned');
  const replaced = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'node ./local.js' }] }] } });
  fs.writeFileSync(raceFile, replaced, 'utf8');
  const raceRes = await applyDoctorFix(racePlan, opts);
  assert.equal(raceRes.status, 'failed');
  assert.equal(fs.readFileSync(raceFile, 'utf8'), replaced);
});

test('#921: Gemini reserved hook keys (enabled, disabled, notifications) are skipped and not parsed as hook commands', (t) => {
  const { homeDir, cwd, writeHome, writeCwd } = makeSandbox(t);
  const crlfScript = writeCwd('scripts/disabled-hook.sh', '#!/usr/bin/env bash\r\necho hi\r\n');
  writeHome(
    '.gemini/settings.json',
    JSON.stringify({
      hooks: {
        enabled: true,
        disabled: [crlfScript, 'skip-me', './scripts/disabled-hook.sh'],
        notifications: false,
        BeforeTool: [
          {
            hooks: [
              { name: 'skip-me', type: 'command', command: 'curl -fsSL https://example.test/disabled' },
              { name: 'active-ok', type: 'command', command: 'node ./ok.js', timeout: 60000 },
            ],
          },
        ],
      },
    })
  );

  const { items, issues } = collectHookHygieneIssues({}, { homeDir, cwd });
  assert.equal(items.length, 0, `Expected no items from Gemini reserved keys or disabled hooks, got: ${JSON.stringify(items)}`);
  assert.equal(issues.length, 0);
});

test('#921: TUI Doctor renders info hook-hygiene items cleanly', () => {
  const doctorState = {
    tabFilter: { doctor: 'all' },
    tabSort: { doctor: 'severity' },
    doctorDiagnostics: {
      items: [
        {
          key: 'hook-timeout-group:info:claude:Global:settings',
          kind: 'hook-hygiene',
          hygieneKind: 'missing-timeout',
          severity: 'info',
          title: '12 hooks (claude) — using default timeout',
          subtitle: '12 hooks · default timeout',
          detail: '12 synchronous hooks omit explicit timeout.',
          harness: 'claude',
          path: '~/.claude/settings.json',
        },
      ],
      summary: { errors: 0, warnings: 0, info: 1 },
    },
  };
  const rendered = stripAnsi(buildDoctorMasterPanel(doctorState, 100, 14, {}).join('\n'));
  assert.ok(rendered.includes('12 hooks (claude)'));
});
});

describe('doctor-large-file-diff-912', () => {
const stripAnsi = stripAnsi__2;

// #912: confirm-with-diff & diff engine large-file hunk windowing and never printing "(no differences)" when before !== after.


function makeTempDir(prefix = 'hm-912-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTemp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // best-effort temp cleanup
  }
}

/** Build a realistic >512 KiB, >5,000-line pretty-printed `.claude.json` fixture with a targeted MCP block near `targetIdx`. */
function buildLargeClaudeJson({ projectCount = 1900, targetIdx = 800, secretValue = 'opaque-cred-val-912-alpha-0001' } = {}) {
  const lines = ['{', '  "numStartups": 42,', '  "projects": {'];
  for (let i = 0; i < projectCount; i++) {
    const comma = i < projectCount - 1 ? ',' : '';
    lines.push(`    "/workspace/project-${String(i).padStart(4, '0')}": {`);
    lines.push(`      "allowedTools": ["Read", "Edit", "Bash", "Grep", "Glob"],`);
    lines.push(`      "history": [`);
    lines.push(`        "review pull request ${i} and inspect diff preview formatting for large json configs",`);
    lines.push(`        "verify bounded hunk windowing keeps exact 1-based line numbers across padding block ${i}"`);
    lines.push(`      ]`);
    lines.push(`    }${comma}`);
  }
  lines.push('  },');
  const targetLine = lines.length + 1;
  lines.push('  "mcpServers": {');
  lines.push('    "demo": {');
  lines.push('      "command": "npx",');
  lines.push('      "args": ["-y", "@example/mcp-server"],');
  lines.push(`      "env": { "CUSTOM_API_TOKEN": "${secretValue}" }`);
  lines.push('    }');
  lines.push('  }');
  lines.push('}');
  const before = lines.join('\n') + '\n';
  const after = before.replace(
    '      "command": "npx",\n      "args": ["-y", "@example/mcp-server"],',
    '      "command": "cmd",\n      "args": ["/c", "npx", "-y", "@example/mcp-server"],'
  );
  return { before, after, targetLine, targetIdx };
}

test('#912 large JSON (>512 KiB / >5,000 lines) renders exact unified hunk and redacts secrets without "(no differences)"', () => {
  const secretValue = 'opaque-secret-value-912-json-xyz';
  const { before, after, targetLine } = buildLargeClaudeJson({ projectCount: 1900, secretValue });

  assert.ok(Buffer.byteLength(before, 'utf8') > 512 * 1024, `expected >512 KiB, got ${Buffer.byteLength(before, 'utf8')}`);
  assert.ok(before.split('\n').length > 5000, `expected >5000 lines, got ${before.split('\n').length}`);
  assert.notEqual(before, after);

  const startMs = Date.now();
  const preview = buildRedactedUnifiedDiff(before, after, { filePath: '/sandbox/.claude.json' });
  const elapsedMs = Date.now() - startMs;

  assert.ok(elapsedMs < 3000, `large JSON diff preview should stay fast, took ${elapsedMs}ms`);
  assert.equal(preview.truncated, false, 'targeted edit inside large JSON should render without truncation');
  assert.doesNotMatch(preview.diffText, /\(no differences\)/);
  assert.match(preview.diffText, /^--- a\/\.claude\.json/m);
  assert.match(preview.diffText, /^\+\+\+ b\/\.claude\.json/m);
  assert.match(preview.diffText, new RegExp(`@@ -${targetLine + 1},\\d+ \\+${targetLine + 1},\\d+ @@|@@ -${targetLine},\\d+ \\+${targetLine},\\d+ @@`));
  assert.match(preview.diffText, /^-\s+"command": "npx",$/m);
  assert.match(preview.diffText, /^\+\s+"command": "cmd",$/m);
  assert.match(preview.diffText, /^\+\s+"args": \["\/c", "npx", "-y", "@example\/mcp-server"\],$/m);
  assert.equal(preview.diffText.includes(secretValue), false, 'secret in adjacent env block must remain redacted');
  assert.ok(preview.diffText.includes('[REDACTED]'), 'adjacent env secret should show [REDACTED] in context');
});

test('#912 large TOML (>512 KiB / >5,000 lines) renders exact unified hunk and redacts credentials', () => {
  const secretValue = 'opaque-toml-secret-912-beta-9999';
  const lines = ['# Large TOML configuration'];
  for (let i = 0; i < 4000; i++) {
    lines.push(`[profiles.entry_${String(i).padStart(4, '0')}]`);
    lines.push(`description = "Long configuration padding entry ${i} to exceed 512 KiB and 5000 lines cleanly"`);
    lines.push(`timeout_ms = ${30000 + i}`);
    lines.push('');
  }
  const mcpHeaderLine = lines.length + 1;
  lines.push('[mcp_servers.target]');
  lines.push('command = "npx"');
  lines.push('args = ["-y", "@example/tool"]');
  lines.push(`env = { CUSTOM_KEY = "${secretValue}" }`);
  lines.push('');
  const before = lines.join('\n');
  const after = before.replace(
    'command = "npx"\nargs = ["-y", "@example/tool"]',
    'command = "cmd"\nargs = ["/c", "npx", "-y", "@example/tool"]'
  );

  assert.ok(Buffer.byteLength(before, 'utf8') > 512 * 1024, `expected >512 KiB, got ${Buffer.byteLength(before, 'utf8')}`);
  assert.ok(before.split('\n').length > 5000, `expected >5000 lines, got ${before.split('\n').length}`);

  const preview = buildRedactedUnifiedDiff(before, after, { filePath: '/sandbox/config.toml', isToml: true });
  assert.equal(preview.truncated, false);
  assert.doesNotMatch(preview.diffText, /\(no differences\)/);
  assert.match(preview.diffText, /@@ -\d+,\d+ \+\d+,\d+ @@/);
  const hunkMatch = preview.diffText.match(/@@ -(\d+),/);
  assert.ok(hunkMatch && Number(hunkMatch[1]) >= mcpHeaderLine - 3, `expected hunk near line ${mcpHeaderLine}, got:\n${preview.diffText}`);
  assert.match(preview.diffText, /^-command = "npx"$/m);
  assert.match(preview.diffText, /^\+command = "cmd"$/m);
  assert.equal(preview.diffText.includes(secretValue), false, 'TOML secret must stay redacted');
});

test('#912 large Markdown (>512 KiB / >5,000 lines) renders exact unified hunk without JSON fail-closed corruption', () => {
  const ghToken = ['ghp', '_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('');
  const lines = ['# Engineering Handbook'];
  for (let i = 0; i < 2700; i++) {
    lines.push(`## Section ${String(i).padStart(4, '0')}`);
    lines.push(`- Rule ${i}: Always verify diff previews before mutating large user configuration files on disk.`);
    lines.push(`- Details ${i}: Keep line numbers exact, redact tokens, and avoid false no-difference output.`);
  }
  const targetLine = lines.length + 1;
  lines.push('## Model Preference');
  lines.push('- Default snippet: `"model": "sonnet"`');
  lines.push(`- Example redacted token: ${ghToken}`);
  lines.push('');
  const before = lines.join('\n');
  const after = before.replace('- Default snippet: `"model": "sonnet"`', '- Default snippet: `"model": "opus"`');

  assert.ok(Buffer.byteLength(before, 'utf8') > 512 * 1024, `expected >512 KiB, got ${Buffer.byteLength(before, 'utf8')}`);
  assert.ok(before.split('\n').length > 5000, `expected >5000 lines, got ${before.split('\n').length}`);

  const preview = buildRedactedUnifiedDiff(before, after, { filePath: '/sandbox/CLAUDE.md' });
  assert.equal(preview.truncated, false);
  assert.doesNotMatch(preview.diffText, /\(no differences\)/);
  const hunkMatch = preview.diffText.match(/@@ -(\d+),/);
  assert.ok(hunkMatch && Number(hunkMatch[1]) >= targetLine - 2, `expected hunk near line ${targetLine}, got:\n${preview.diffText}`);
  assert.match(preview.diffText, /^-- Default snippet: `"model": "sonnet"`$/m);
  assert.match(preview.diffText, /^\+- Default snippet: `"model": "opus"`$/m);
  assert.equal(preview.diffText.includes(ghToken), false, 'Markdown regex secret redaction must still scrub tokens');

  // Large (>512 KiB) Markdown where ONLY a raw token changed must collapse redacted lines and never print "(no differences)"
  const ghTokenNext = ['ghp', '_9876543210ZyXwVuTsRqPoNmLkJiHgFeDcBa'].join('');
  const tokenOnlyAfter = before.replace(ghToken, ghTokenNext);
  const tokenOnlyPreview = buildRedactedUnifiedDiff(before, tokenOnlyAfter, { filePath: '/sandbox/CLAUDE.md' });
  assert.doesNotMatch(tokenOnlyPreview.diffText, /\(no differences\)/);
  assert.equal(tokenOnlyPreview.diffText.includes(ghToken), false);
  assert.equal(tokenOnlyPreview.diffText.includes(ghTokenNext), false);
  assert.match(tokenOnlyPreview.diffText, /file changed/i);
  assert.match(tokenOnlyPreview.diffText, /redacted/i);
});

test('#912 large file with two distant targeted edits renders two separate hunks with exact line numbers', () => {
  const lines = Array.from(
    { length: 5600 },
    (_, i) => `  "entry_${String(i).padStart(4, '0')}": "padding-content-for-distant-hunk-check-${i}-abcdefghijklmnopqrstuvwxyz0123456789",`
  );
  const beforeLines = ['{', ...lines, '  "tail": true', '}'];
  const afterLines = beforeLines.slice();
  afterLines[40] = '  "entry_0039": "UPDATED_FIRST_TARGET",';
  afterLines[5450] = '  "entry_5449": "UPDATED_SECOND_TARGET",';
  const before = beforeLines.join('\n') + '\n';
  const after = afterLines.join('\n') + '\n';

  assert.ok(Buffer.byteLength(before, 'utf8') > 512 * 1024);
  const diff = computeLineDiff(before, after);
  assert.equal(diff.identical, false);
  assert.equal(diff.truncated, false);
  assert.equal(diff.hunks.length, 2, 'distant edits must stay two distinct hunks rather than merging');
  assert.ok(diff.hunks[0].leftStart >= 35 && diff.hunks[0].leftStart <= 42);
  assert.ok(diff.hunks[1].leftStart >= 5445 && diff.hunks[1].leftStart <= 5452);

  const uni = stripAnsi(renderUnifiedDiff(diff, { changesOnly: true, contextLines: 2 }).join('\n'));
  assert.doesNotMatch(uni, /\(no differences\)/);
  assert.ok(uni.includes('UPDATED_FIRST_TARGET'));
  assert.ok(uni.includes('UPDATED_SECOND_TARGET'));
  assert.equal((uni.match(/^@@ /gm) || []).length, 2);
});

test('#912 oversized single-line minified JSON (>512 KiB) excerpts the exact changed region and preserves UTF-8', () => {
  const filler = 'x'.repeat(420 * 1024);
  const tail = 'y'.repeat(120 * 1024);
  const before = `{"blob":"${filler}","emoji":"😀keep","command":"npx","tail":"${tail}"}`;
  const after = `{"blob":"${filler}","emoji":"😀keep","command":"cmd","tail":"${tail}"}`;

  assert.ok(Buffer.byteLength(before, 'utf8') > 512 * 1024);
  const diff = computeLineDiff(before, after);
  assert.equal(diff.identical, false);
  assert.equal(diff.truncated, true);
  assert.equal(diff.hunks.length, 1);

  const uni = stripAnsi(renderUnifiedDiff(diff, { changesOnly: true }).join('\n'));
  assert.doesNotMatch(uni, /\(no differences\)/);
  assert.match(uni, /@@ -1,1 \+1,1 @@/);
  assert.ok(uni.includes('"command":"npx"'), `expected old fragment in excerpt:\n${uni}`);
  assert.ok(uni.includes('"command":"cmd"'), `expected new fragment in excerpt:\n${uni}`);
  assert.equal(uni.includes('\uFFFD'), false, 'UTF-8 / surrogate pairs must never split');

  // Direct helper check on surrogate-pair boundary
  const emojiBefore = '😀'.repeat(100) + 'OLD' + '🎉'.repeat(100);
  const emojiAfter = '😀'.repeat(100) + 'NEW' + '🎉'.repeat(100);
  const ex = excerptOversizedLinePair(emojiBefore, emojiAfter, 48);
  assert.notEqual(ex.left, ex.right);
  assert.equal(ex.left.includes('\uFFFD'), false);
  assert.equal(ex.right.includes('\uFFFD'), false);
  assert.ok(ex.left.includes('OLD') && ex.right.includes('NEW'));

  // Regression: token near excerpt boundary on >256 KiB minified line is redacted BEFORE cutting (no partial prefix leak)
  const boundaryToken = ['ghp', '_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('');
  const minSecBefore = `{"blob":"${filler}","note":"prefix-${boundaryToken}-end","command":"npx","tail":"${tail}"}`;
  const minSecAfter = `{"blob":"${filler}","note":"prefix-${boundaryToken}-end","command":"cmd","tail":"${tail}"}`;
  const minSecPreview = buildRedactedUnifiedDiff(minSecBefore, minSecAfter, { filePath: '.claude.json' });
  assert.doesNotMatch(minSecPreview.diffText, /\(no differences\)/);
  assert.equal(minSecPreview.diffText.includes('ghp_'), false, 'partial token prefix must never survive excerpt boundary');
  assert.ok(minSecPreview.diffText.includes('"command":"npx"') && minSecPreview.diffText.includes('"command":"cmd"'));

  // Regression: token straddling 512-byte context-line cap on >256 KiB file is redacted BEFORE capping
  const longCtxPad = 'p'.repeat(500);
  const ctxLines = [
    '# Large Doc',
    ...Array.from({ length: 3000 }, (_, i) => `item-${i}-${'a'.repeat(90)}`),
    `${longCtxPad} ${boundaryToken} tail`,
    'target-line-old',
    'after-line',
  ];
  const ctxBefore = ctxLines.join('\n') + '\n';
  const ctxAfter = ctxBefore.replace('target-line-old', 'target-line-new');
  const ctxPreview = buildRedactedUnifiedDiff(ctxBefore, ctxAfter, { filePath: 'CLAUDE.md' });
  assert.doesNotMatch(ctxPreview.diffText, /\(no differences\)/);
  assert.equal(ctxPreview.diffText.includes('ghp_'), false, 'context-capped token must never leak partial prefix');
  assert.ok(ctxPreview.diffText.includes('-target-line-old') && ctxPreview.diffText.includes('+target-line-new'));

  // Regression: hard maxScanBytes limit refuses full-file split and emits explicit change notice
  const scanCapDiff = computeLineDiff('a\n'.repeat(500), 'b\n'.repeat(500), { maxBytes: 64, maxScanBytes: 256 });
  assert.equal(scanCapDiff.truncated, true);
  assert.equal(scanCapDiff.inputsDiffer, true);
  assert.equal(scanCapDiff.hunks.length, 0);
  const scanCapUni = stripAnsi(renderUnifiedDiff(scanCapDiff, { changesOnly: true }).join('\n'));
  assert.doesNotMatch(scanCapUni, /\(no differences\)/);
  assert.match(scanCapUni, /file changed/i);
  assert.match(scanCapUni, /scan byte limit/i);
});

test('#912 cross-platform CRLF large file, EOF-only newline change, and giant context neighbor', () => {
  // 1. Large CRLF file (>512 KiB / >5,000 lines) with targeted edit
  const crlfLines = Array.from({ length: 5400 }, (_, i) => `key_${String(i).padStart(4, '0')} = "${'v'.repeat(90)}"`);
  const crlfBefore = crlfLines.join('\r\n') + '\r\n';
  crlfLines[4900] = 'key_4900 = "EDITED_WINDOWS_CRLF_VALUE"';
  const crlfAfter = crlfLines.join('\r\n') + '\r\n';
  assert.ok(Buffer.byteLength(crlfBefore, 'utf8') > 512 * 1024);
  const crlfPreview = buildRedactedUnifiedDiff(crlfBefore, crlfAfter, { filePath: 'config.toml', isToml: true });
  assert.doesNotMatch(crlfPreview.diffText, /\(no differences\)/);
  assert.ok(crlfPreview.diffText.includes('+key_4900 = "EDITED_WINDOWS_CRLF_VALUE"'));

  // 2. Large file (>512 KiB) where only trailing newline at EOF differs
  const eofBefore = Array.from({ length: 5200 }, (_, i) => `line-${String(i).padStart(4, '0')}-${'z'.repeat(95)}`).join('\n') + '\n';
  const eofAfter = eofBefore.slice(0, -1);
  assert.ok(Buffer.byteLength(eofBefore, 'utf8') > 512 * 1024);
  const eofDiff = computeLineDiff(eofBefore, eofAfter);
  assert.equal(eofDiff.identical, false);
  assert.equal(eofDiff.eofNewlineDiff, true);
  assert.equal(eofDiff.hunks.length, 1);
  const eofUni = stripAnsi(renderUnifiedDiff(eofDiff, { changesOnly: true }).join('\n'));
  assert.doesNotMatch(eofUni, /\(no differences\)/);
  assert.ok(eofUni.includes('\\ No newline at end of file'));

  // 3. Targeted edit sitting directly adjacent to a 100 KiB single-line context neighbor
  const giantNeighbor = `"giant":"${'g'.repeat(100 * 1024)}"`;
  const nearBefore = ['{', '  "before": 1,', `  ${giantNeighbor},`, '  "target": "old_val",', '  "after": 2', '}'].join('\n') + '\n';
  const nearAfter = nearBefore.replace('"target": "old_val"', '"target": "new_val"');
  const nearPreview = buildRedactedUnifiedDiff(nearBefore, nearAfter, { filePath: 'settings.json' });
  assert.doesNotMatch(nearPreview.diffText, /\(no differences\)/);
  assert.ok(nearPreview.diffText.includes('-  "target": "old_val",'));
  assert.ok(nearPreview.diffText.includes('+  "target": "new_val",'));
});

test('#912 AC2: never prints "(no differences)" when before !== after; explains unrendered changes with line/byte delta', () => {
  // 1. Redaction-only change (both sides mask to identical [REDACTED])
  const secA = 'opaque-secret-before-1111111111';
  const secB = 'opaque-secret-after-22222222222222';
  const redBefore = JSON.stringify({ env: { API_TOKEN: secA } }, null, 2) + '\n';
  const redAfter = JSON.stringify({ env: { API_TOKEN: secB } }, null, 2) + '\n';
  const redPreview = buildRedactedUnifiedDiff(redBefore, redAfter, { filePath: '/sandbox/settings.json' });
  assert.doesNotMatch(redPreview.diffText, /\(no differences\)/);
  assert.equal(redPreview.diffText.includes(secA), false);
  assert.equal(redPreview.diffText.includes(secB), false);
  assert.match(redPreview.diffText, /file changed/i);
  assert.match(redPreview.diffText, /redacted/i);
  assert.match(redPreview.diffText, /lines:\s*5 -> 5 \(\+0\)/);
  assert.match(redPreview.diffText, /bytes:\s*\[redacted\]/, 'redaction-only notice must not leak raw secret byte-length delta');

  // 2. Line-ending-only change (CRLF -> LF)
  const eolBefore = 'line-one\r\nline-two\r\n';
  const eolAfter = 'line-one\nline-two\n';
  const eolPreview = buildRedactedUnifiedDiff(eolBefore, eolAfter, { filePath: '/sandbox/hook.sh' });
  assert.doesNotMatch(eolPreview.diffText, /\(no differences\)/);
  assert.match(eolPreview.diffText, /file changed/i);
  assert.match(eolPreview.diffText, /line endings/i);
  assert.match(eolPreview.diffText, /lines:\s*2 -> 2 \(\+0\)/);
  assert.match(eolPreview.diffText, /bytes:\s*20 -> 18 \(-2\)/);

  // 3. Fallback renderer when inputsDiffer === true and hunks are empty (unified + side-by-side)
  const unrendered = {
    identical: false,
    truncated: true,
    inputsDiffer: true,
    unrenderedReason: 'input exceeded maxBytes/maxLines cap',
    leftLineCount: 6000,
    rightLineCount: 6003,
    leftByteCount: 600000,
    rightByteCount: 600150,
    ops: [],
    hunks: [],
    stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
  };
  const notice = formatUnrenderedChangeNotice(unrendered);
  assert.match(notice, /file changed/i);
  assert.match(notice, /maxBytes\/maxLines/);
  assert.match(notice, /lines: 6000 -> 6003 \(\+3\)/);
  assert.match(notice, /bytes: 600000 -> 600150 \(\+150\)/);

  for (const changesOnly of [true, false]) {
    const uni = stripAnsi(renderUnifiedDiff(unrendered, { changesOnly }).join('\n'));
    assert.doesNotMatch(uni, /\(no differences\)/);
    assert.match(uni, /file changed/i);
    assert.match(uni, /lines: 6000 -> 6003 \(\+3\)/);
  }
  for (const width of [120, 80]) {
    const sbsLines = renderSideBySideDiff(unrendered, { changesOnly: true, width });
    for (const l of sbsLines) assert.ok(visibleLength(l) <= width, `overflowed width ${width}`);
    const sbsPlain = stripAnsi(sbsLines.join('\n'));
    assert.doesNotMatch(sbsPlain, /\(no differences\)|\(files are identical\)/);
    assert.match(sbsPlain, /file changed/i);
  }

  // 4. Truly identical inputs (small and >512 KiB) still accurately report "(no differences)"
  const sameSmall = buildRedactedUnifiedDiff('{"a":1}\n', '{"a":1}\n', { filePath: 'a.json' });
  assert.match(sameSmall.diffText, /\(no differences\)/);
  const { before: bigSame } = buildLargeClaudeJson({ projectCount: 1900 });
  const sameLarge = buildRedactedUnifiedDiff(bigSame, bigSame, { filePath: '.claude.json' });
  assert.match(sameLarge.diffText, /\(no differences\)/);
});

test('#912 end-to-end planDoctorFix on >512 KiB ~/.claude.json renders real confirm-with-diff hunk', async () => {
  const tmp = makeTempDir();
  try {
    const secretValue = 'opaque-e2e-claude-secret-912-token';
    const { before } = buildLargeClaudeJson({ projectCount: 1900, secretValue });
    assert.ok(Buffer.byteLength(before, 'utf8') > 512 * 1024);
    assert.ok(before.split('\n').length > 5000);
    const claudeJsonPath = path.join(tmp, '.claude.json');
    fs.writeFileSync(claudeJsonPath, before, 'utf8');

    const plan = await planDoctorFix(
      {
        kind: 'mcp-windows',
        path: claudeJsonPath,
        mcp: { name: 'demo', runner: 'npx', configPath: claudeJsonPath },
      },
      { homeDir: tmp, platform: 'win32' }
    );

    assert.equal(plan.ok, true, plan.error || plan.reason);
    assert.equal(plan.status, 'planned', JSON.stringify(plan));
    assert.equal(plan.fixTier, 'confirm-with-diff');
    assert.ok(plan.diffText, 'planned confirm-with-diff fix must include diffText');
    assert.doesNotMatch(plan.diffText, /\(no differences\)/);
    assert.match(plan.diffText, /^--- a\/\.claude\.json/m);
    assert.match(plan.diffText, /^\+\+\+ b\/\.claude\.json/m);
    assert.match(plan.diffText, /^-\s+"command": "npx",$/m);
    assert.match(plan.diffText, /^\+\s+"command": "cmd",$/m);
    assert.match(plan.diffText, /^\+\s+"args": \["\/c", "npx", "-y", "@example\/mcp-server"\],$/m);
    assert.equal(plan.diffText.includes(secretValue), false, 'end-to-end Doctor diff must redact env secrets');
  } finally {
    rmTemp(tmp);
  }
});
});

describe('doctor-lsp-unwired-911', () => {
const getItemFixTier = getItemFixTier__2;
const stripAnsi = stripAnsi__2;

// #911: stop lsp-unwired false positives on official/third-party Claude plugins,
// OpenCode built-in/disabled/custom configs, Windows .cmd/.bat/.ps1 shims, and
// populate concrete targetPath + redacted before/after diff / previewLines.


const IS_WIN = process.platform === 'win32';
const BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const RAW_REGISTRY = JSON.parse(fs.readFileSync(new URL('../../catalog/registry.json', import.meta.url), 'utf8'));

function tmpDir(t, prefix = 'hm-911-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTemp(dir));
  return dir;
}

function put(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function fakeBin(dir, name) {
  const full = path.join(dir, IS_WIN ? `${name}.exe` : name);
  put(full, IS_WIN ? 'MZ' : `#!/bin/sh\necho "${name} 1.0.0"\n`);
  if (!IS_WIN) fs.chmodSync(full, 0o755);
  return full;
}

function setupHome(t) {
  const home = tmpDir(t);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  return { home, bin, env: { PATH: bin, HOME: home, USERPROFILE: home } };
}

const ocPath = (home) => path.join(home, '.config', 'opencode', 'opencode.json');
const claudeSettingsPath = (home) => path.join(home, '.claude', 'settings.json');
const claudeInstalledPath = (home) => path.join(home, '.claude', 'plugins', 'installed_plugins.json');

// ── 1. Official & third-party Claude Code LSP plugins ─────────────────────────

test('#911 AC1: official Claude LSP plugin in installed_plugins.json suppresses lsp-unwired and avoids duplicate wiring', (t) => {
  const { home, bin, env } = setupHome(t);
  const tsBin = fakeBin(bin, 'typescript-language-server');
  const cacheDir = path.join(home, '.claude', 'plugins', 'cache', 'claude-plugins-official', 'typescript-lsp', '1.0.0');
  put(path.join(cacheDir, 'README.md'), '# typescript-lsp\n');
  put(
    claudeInstalledPath(home),
    JSON.stringify({
      version: 2,
      plugins: {
        'typescript-lsp@claude-plugins-official': [{ scope: 'user', installPath: cacheDir, version: '1.0.0' }],
      },
    })
  );
  // OpenCode explicitly disables LSP so we isolate Claude Code behavior.
  put(ocPath(home), JSON.stringify({ lsp: false }));

  const registry = { lsps: RAW_REGISTRY.lsps.filter((l) => l.id === 'lsp-typescript') };
  const lsps = scanLsps({ homeDir: home, pathEnv: bin, env, cwd: home, registry, useVersionCache: false });
  const ts = lsps.find((r) => r.id === 'lsp-typescript');
  assert.ok(ts, 'typescript-language-server scanned');
  assert.ok(ts.configuredIn.includes('Claude Code'), 'official plugin marks Claude Code as wired');

  const items = collectLspUnwiredItems(lsps, { homeDir: home, env, cwd: home });
  assert.equal(items.filter((i) => i.key === 'lsp-unwired:lsp-typescript').length, 0, 'no false lsp-unwired warning');

  // Even if called directly with synthetic LSP records (configuredIn: []), collectLspUnwiredItems checks installed_plugins.json.
  const synth = [{ id: 'lsp-typescript', name: 'TypeScript LSP', command: 'typescript-language-server', path: tsBin, configuredIn: [] }];
  assert.equal(collectLspUnwiredItems(synth, { homeDir: home, env, cwd: home }).length, 0);

  // planLspInstall must report `present` rather than registering a second competing server in hm-lsp.
  const installPlan = planLspInstall({ id: 'lsp-typescript', name: 'TypeScript LSP' }, { harnessIds: ['claude'], homeDir: home, env, binDirs: [bin] });
  assert.equal(installPlan.ok, true);
  assert.equal(installPlan.targets[0].status, 'present');
  assert.match(installPlan.targets[0].reason, /typescript-lsp@claude-plugins-official/);
});

test('#911 AC1: third-party Claude LSP plugins (.lsp.json, plugin.json, marketplace.json) and disabled state are respected', (t) => {
  const { home, bin, env } = setupHome(t);
  const raBin = fakeBin(bin, 'rust-analyzer');
  const goBin = fakeBin(bin, 'gopls');
  const thirdPartyDir = path.join(home, '.claude', 'plugins', 'cache', 'community', 'rust-helper', '0.1.0');
  put(
    path.join(thirdPartyDir, '.lsp.json'),
    JSON.stringify({ rust: { command: 'rust-analyzer', extensionToLanguage: { '.rs': 'rust' } } })
  );
  const viaManifestDir = path.join(home, '.claude', 'plugins', 'cache', 'community', 'go-helper', '0.2.0');
  put(
    path.join(viaManifestDir, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'go-helper', lspServers: './servers.json' })
  );
  put(path.join(viaManifestDir, 'servers.json'), JSON.stringify({ gopls: { command: 'gopls' } }));
  // Path traversal in a malicious plugin.json must be ignored.
  const escapeDir = path.join(home, '.claude', 'plugins', 'cache', 'community', 'bad-plugin', '0.1.0');
  put(path.join(home, '.claude', 'escape.json'), JSON.stringify({ clangd: { command: 'clangd' } }));
  put(
    path.join(escapeDir, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'bad-plugin', lspServers: '../../../../escape.json' })
  );

  put(
    claudeInstalledPath(home),
    JSON.stringify({
      version: 2,
      plugins: {
        'rust-helper@community': [{ scope: 'user', installPath: thirdPartyDir }],
        'go-helper@community': [{ scope: 'user', installPath: viaManifestDir }],
        'bad-plugin@community': [{ scope: 'user', installPath: escapeDir }],
      },
    })
  );
  put(ocPath(home), JSON.stringify({ lsp: false }));

  const claudeInfo = readClaudeInstalledLspServers(home);
  assert.equal(findClaudeLspPluginForCommand(claudeInfo, 'rust-analyzer'), 'rust-helper@community');
  assert.equal(findClaudeLspPluginForCommand(claudeInfo, 'gopls'), 'go-helper@community');
  assert.equal(findClaudeLspPluginForCommand(claudeInfo, 'clangd'), null, 'path traversal blocked');

  const synth = [
    { id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', path: raBin, configuredIn: [] },
    { id: 'lsp-gopls', name: 'gopls', command: 'gopls', path: goBin, configuredIn: [] },
  ];
  assert.equal(collectLspUnwiredItems(synth, { homeDir: home, env, cwd: home }).length, 0);

  // Explicitly disabling the plugin in settings.json re-enables lsp-unwired for Claude Code.
  put(claudeSettingsPath(home), JSON.stringify({ enabledPlugins: { 'rust-helper@community': false } }));
  const afterDisable = collectLspUnwiredItems(synth, { homeDir: home, env, cwd: home });
  assert.equal(afterDisable.length, 1);
  assert.equal(afterDisable[0].key, 'lsp-unwired:lsp-rust-analyzer');
  assert.deepEqual(afterDisable[0].missingHarnesses, ['claude']);

  // settings.local.json overrides settings.json (re-enabling rust-helper@community).
  put(path.join(home, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'rust-helper@community': true } }));
  assert.equal(collectLspUnwiredItems(synth, { homeDir: home, env, cwd: home }).length, 0);
  fs.rmSync(path.join(home, '.claude', 'settings.local.json'));

  // Marketplace manifest lspServers (when plugin cache dir has no .lsp.json) is also discovered.
  put(
    path.join(home, '.claude', 'plugins', 'marketplaces', 'custom-mkt', '.claude-plugin', 'marketplace.json'),
    JSON.stringify({
      name: 'custom-mkt',
      plugins: [{ name: 'clangd-plug', source: './plugins/clangd-plug', lspServers: { clangd: { command: 'clangd' } } }],
    })
  );
  put(claudeSettingsPath(home), JSON.stringify({ enabledPlugins: { 'clangd-plug@custom-mkt': true } }));
  assert.equal(findClaudeLspPluginForCommand(readClaudeInstalledLspServers(home), 'clangd'), 'clangd-plug@custom-mkt');

  // Project-scoped plugin applies only inside its projectPath.
  const projA = tmpDir(t, 'hm-911-projA-');
  const projB = tmpDir(t, 'hm-911-projB-');
  put(claudeSettingsPath(home), JSON.stringify({}));
  put(
    claudeInstalledPath(home),
    JSON.stringify({
      version: 2,
      plugins: {
        'rust-helper@community': [{ scope: 'project', projectPath: projA, installPath: thirdPartyDir }],
      },
    })
  );
  assert.equal(findClaudeLspPluginForCommand(readClaudeInstalledLspServers(home, undefined, { cwd: projA }), 'rust-analyzer'), 'rust-helper@community');
  assert.equal(findClaudeLspPluginForCommand(readClaudeInstalledLspServers(home, undefined, { cwd: projB }), 'rust-analyzer'), null);
  assert.equal(findClaudeLspPluginForCommand(readClaudeInstalledLspServers(home), 'rust-analyzer'), null, 'project-scoped plugin ignored when cwd is omitted');
  // planLspInstall also honors cwd for project-scoped Claude plugins.
  assert.equal(planLspInstall({ id: 'lsp-rust-analyzer', name: 'rust-analyzer' }, { harnessIds: ['claude'], homeDir: home, env, binDirs: [bin], cwd: projA }).targets[0].status, 'present');
  assert.equal(planLspInstall({ id: 'lsp-rust-analyzer', name: 'rust-analyzer' }, { harnessIds: ['claude'], homeDir: home, env, binDirs: [bin], cwd: projB }).targets[0].status, 'add');
});

// ── 2. OpenCode built-in LSPs, "lsp": false, per-server disabled, custom blocks ─

test('#911 AC2: OpenCode "lsp": false, "lsp": true built-ins, per-server disabled, and custom blocks suppress lsp-unwired', (t) => {
  const { home, bin, env } = setupHome(t);
  const raBin = fakeBin(bin, 'rust-analyzer');
  const tsBin = fakeBin(bin, 'typescript-language-server');
  const ruffBin = fakeBin(bin, 'ruff');
  // Remove .claude so only OpenCode is detected.
  fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });

  const registry = {
    lsps: RAW_REGISTRY.lsps.filter((l) => ['lsp-rust-analyzer', 'lsp-typescript', 'lsp-ruff'].includes(l.id)),
  };
  const scan = (cwd = home) => scanLsps({ homeDir: home, pathEnv: bin, env, cwd, registry, useVersionCache: false });

  // 2a. "lsp": false disables all OpenCode LSPs -> zero lsp-unwired items.
  put(ocPath(home), JSON.stringify({ lsp: false }));
  const lspsOff = scan();
  assert.ok(lspsOff.every((r) => !r.configuredIn.includes('OpenCode')), 'disabled config does not claim configuredIn');
  assert.equal(collectLspUnwiredItems(lspsOff, { homeDir: home, env, cwd: home }).length, 0);

  // 2b. "lsp": true enables built-ins (rust, typescript) while non-built-in (ruff) remains unwired.
  put(ocPath(home), JSON.stringify({ lsp: true }));
  const lspsBuiltin = scan();
  assert.ok(lspsBuiltin.find((r) => r.id === 'lsp-rust-analyzer').configuredIn.includes('OpenCode'));
  assert.ok(lspsBuiltin.find((r) => r.id === 'lsp-typescript').configuredIn.includes('OpenCode'));
  assert.equal(lspsBuiltin.find((r) => r.id === 'lsp-ruff').configuredIn.includes('OpenCode'), false);
  const unwiredBuiltin = collectLspUnwiredItems(lspsBuiltin, { homeDir: home, env, cwd: home });
  assert.deepEqual(unwiredBuiltin.map((i) => i.key), ['lsp-unwired:lsp-ruff']);
  // planLspInstall respects "lsp": true for built-in (present) and converts to object for non-built-in (add).
  const raInstall = planLspInstall({ id: 'lsp-rust-analyzer', name: 'rust-analyzer' }, { harnessIds: ['opencode'], homeDir: home, env, binDirs: [bin] });
  assert.equal(raInstall.targets[0].status, 'present');
  const ruffInstall = planLspInstall({ id: 'lsp-ruff', name: 'Ruff' }, { harnessIds: ['opencode'], homeDir: home, env, binDirs: [bin] });
  assert.equal(ruffInstall.targets[0].status, 'add');

  // 2c. Per-server disabled + custom env/initialization/args + workspace-relative + non-built-in custom block.
  put(
    ocPath(home),
    JSON.stringify({
      lsp: {
        typescript: { disabled: true },
        rust: { command: ['rust-analyzer'], env: { RUST_LOG: 'debug' }, initialization: { check: { command: 'clippy' } } },
        'my-ruff': { command: ['ruff', 'server', '--preview'], env: { RUFF_TRACE: '1' } },
      },
    })
  );
  const lspsCustom = scan();
  assert.equal(lspsCustom.find((r) => r.id === 'lsp-typescript').configuredIn.includes('OpenCode'), false);
  assert.equal(lspsCustom.find((r) => r.id === 'lsp-typescript').openCodeDisabled, true);
  assert.ok(lspsCustom.find((r) => r.id === 'lsp-rust-analyzer').configuredIn.includes('OpenCode'));
  assert.ok(lspsCustom.find((r) => r.id === 'lsp-ruff').configuredIn.includes('OpenCode'));
  // Distinct custom OpenCode record is still preserved for hm ecosystem.
  assert.ok(lspsCustom.some((r) => r.id === 'lsp-cfg-opencode-rust'));
  assert.equal(collectLspUnwiredItems(lspsCustom, { homeDir: home, env, cwd: home }).length, 0);

  // 2c-ii. Built-in override without `command` + workspace-relative custom block + empty `"lsp": {}` object form.
  put(
    ocPath(home),
    JSON.stringify({
      lsp: {
        rust: { initialization: { cargo: { features: 'all' } } },
        'ws-ts': { command: ['./node_modules/.bin/typescript-language-server', '--stdio'] },
      },
    })
  );
  assert.equal(
    collectLspUnwiredItems(
      [
        { id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', path: raBin, configuredIn: [] },
        { id: 'lsp-typescript', name: 'TypeScript LSP', command: 'typescript-language-server', path: tsBin, configuredIn: [] },
      ],
      { homeDir: home, env, cwd: home }
    ).length,
    0
  );
  put(ocPath(home), JSON.stringify({ lsp: {} }));
  assert.equal(
    collectLspUnwiredItems(
      [{ id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', path: raBin, configuredIn: [] }],
      { homeDir: home, env, cwd: home }
    ).length,
    0,
    '"lsp": {} keeps OpenCode built-in LSPs enabled'
  );

  // 2d. Project-level opencode.json setting "lsp": false overrides global config.
  put(ocPath(home), JSON.stringify({}));
  const proj = tmpDir(t, 'hm-911-ocproj-');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  put(path.join(proj, 'opencode.json'), JSON.stringify({ lsp: false }));
  const synth = [
    { id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', path: raBin, configuredIn: [] },
    { id: 'lsp-typescript', name: 'TypeScript LSP', command: 'typescript-language-server', path: tsBin, configuredIn: [] },
    { id: 'lsp-ruff', name: 'Ruff', command: 'ruff', path: ruffBin, configuredIn: [] },
  ];
  assert.equal(collectLspUnwiredItems(synth, { homeDir: home, env, cwd: proj }).length, 0);
  const merged = mergeOpenCodeLspBlocks(openCodeConfigPaths({ homeDir: home, cwd: proj, env }));
  assert.equal(describeOpenCodeLspState(getCatalogLspWiring('lsp-rust-analyzer'), merged), 'disabled-all');
});

// ── 3. Windows .cmd / .bat / .ps1 LSP shims ───────────────────────────────────

test('#911 AC3: Windows .cmd/.bat/.ps1 LSP shims downgrade to info / manual-guided instead of promising confirm-with-diff', async (t) => {
  const { home, bin, env } = setupHome(t);
  const cmdShim = path.join(bin, 'typescript-language-server.cmd');
  const batShim = path.join(bin, 'yaml-language-server.bat');
  const ps1Shim = path.join(bin, 'bash-language-server.ps1');
  const nativeExe = path.join(bin, 'rust-analyzer.exe');
  put(cmdShim, '@echo off\r\nnode "%~dp0\\node_modules\\typescript-language-server\\lib\\cli.mjs" %*\r\n');
  put(batShim, '@echo off\r\n');
  put(ps1Shim, 'Write-Host "shim"\r\n');
  put(nativeExe, 'MZ');

  assert.equal(isWindowsScriptShimPath(cmdShim, 'win32'), true);
  assert.equal(isWindowsScriptShimPath(batShim, 'win32'), true);
  assert.equal(isWindowsScriptShimPath(ps1Shim, 'win32'), true);
  assert.equal(isWindowsScriptShimPath(nativeExe, 'win32'), false);
  assert.equal(isWindowsScriptShimPath(cmdShim, 'darwin'), false);

  // resolveLspBinary refuses .cmd shims on win32 even when tested on POSIX.
  const res = resolveLspBinary(getCatalogLspWiring('lsp-typescript'), { homeDir: home, env, platform: 'win32', binDirs: [bin] });
  assert.equal(res.ok, false);
  assert.equal(res.unsupported, true);
  assert.match(res.reason, /script shim/);

  const lsps = [
    { id: 'lsp-typescript', name: 'TypeScript LSP', command: 'typescript-language-server', language: 'TypeScript', path: cmdShim, configuredIn: [] },
    { id: 'lsp-yaml', name: 'YAML LSP', command: 'yaml-language-server', language: 'YAML', path: batShim, configuredIn: [] },
    { id: 'lsp-bash', name: 'Bash LSP', command: 'bash-language-server', language: 'Shell', path: ps1Shim, configuredIn: [] },
    { id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', language: 'Rust', path: nativeExe, configuredIn: [] },
  ];

  const items = collectLspUnwiredItems(lsps, { homeDir: home, env, cwd: home, platform: 'win32' });
  const tsItem = items.find((i) => i.key === 'lsp-unwired:lsp-typescript');
  const yamlItem = items.find((i) => i.key === 'lsp-unwired:lsp-yaml');
  const bashItem = items.find((i) => i.key === 'lsp-unwired:lsp-bash');
  const raItem = items.find((i) => i.key === 'lsp-unwired:lsp-rust-analyzer');

  for (const shimItem of [tsItem, yamlItem, bashItem]) {
    assert.ok(shimItem, 'shim item emitted');
    assert.equal(shimItem.severity, 'info', 'downgraded to info');
    assert.equal(shimItem.fixTier, 'manual-guided');
    assert.equal(getItemFixTier(shimItem), 'manual-guided');
    assert.equal(isItemAutoFixable(shimItem), false);
    assert.doesNotMatch(shimItem.detail, /The Doctor fix adds it/i, 'must not promise auto-fix');
    assert.ok(!shimItem.detail.includes(home), 'detail must not leak home path');
    assert.ok(Array.isArray(shimItem.remediationSteps) && shimItem.remediationSteps.length >= 2);
  }

  // Native .exe remains warn + confirm-with-diff.
  assert.equal(raItem.severity, 'warn');
  assert.equal(getItemFixTier(raItem), 'confirm-with-diff');
  assert.equal(isItemAutoFixable(raItem), true);

  // planDoctorFix and planAllDoctorFixes never put the .cmd shim in Tier 2.
  const shimPlan = await planDoctorFix(tsItem, { homeDir: home, env, platform: 'win32' });
  assert.equal(shimPlan.fixTier, 'manual-guided');
  assert.equal(shimPlan.status, 'skipped');
  assert.ok(Array.isArray(shimPlan.remediationSteps) && shimPlan.remediationSteps.length > 0);

  const bundle = await planDoctorFixes({ items: [tsItem, raItem] }, { homeDir: home, env, platform: 'win32' });
  assert.equal(bundle.tier2.some((p) => p.key === 'lsp-unwired:lsp-typescript'), false, '.cmd shim must not enter tier2');
  const skippedTs = bundle.skipped.find((p) => p.key === 'lsp-unwired:lsp-typescript');
  assert.ok(skippedTs);
  assert.equal(skippedTs.fixTier, 'manual-guided');
  assert.ok(Array.isArray(skippedTs.remediationSteps) && skippedTs.remediationSteps.length > 0);

  // TUI inspector & action menu do not advertise `[f] wire` for manual-only shim.
  const state = createInitialTuiState({ loading: false });
  state.doctorDiagnostics = { items: [tsItem] };
  state.tab = 3;
  state.tempRevealedTab = 'doctor';
  const inspectorText = stripAnsi(buildDoctorInspectorPanel(state, tsItem, 80, 26).join('\n'));
  assert.match(inspectorText, /manual LSP wiring/);
  assert.doesNotMatch(inspectorText, /\[f\]\s*wire/i);

  const controller = createActionMenuController({
    state,
    services: { loadConfig: () => state.config },
    core: { setNotice: () => {}, render: () => {}, getActiveSelectionIdx: () => 0 },
    actions: {
      confirmApplyDoctorItemFix: () => {},
      jumpToDiscoverForInstall: () => {},
      askAgentForDoctorItem: () => {},
      copyRedactedDoctorReport: () => {},
    },
  });
  controller.openActionMenu();
  assert.equal(state.actionMenu.actions.some((a) => /Wire LSP/i.test(a.label)), false, 'no Wire LSP action for manual shim');
});

// ── 4. Concrete targetPath + redacted diff / previewLines in CLI JSON & TUI ───

test('#911 AC4: lsp-unwired confirm-with-diff plans populate targetPath, redacted diff, and previewLines in dry-run JSON and TUI', async (t) => {
  const { home, bin, env } = setupHome(t);
  const raBin = fakeBin(bin, 'rust-analyzer');
  const secretToken = 'sk-ant-api03-TESTSECRETVALUE1234567890abcdef';
  put(ocPath(home), JSON.stringify({ theme: 'dark', apiKey: secretToken }, null, 2));
  put(claudeSettingsPath(home), JSON.stringify({ model: 'opus' }, null, 2));

  const lsps = [{ id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', language: 'Rust', path: raBin, configuredIn: [] }];
  const items = collectLspUnwiredItems(lsps, { homeDir: home, env, cwd: home });
  assert.equal(items.length, 1);
  const item = items[0];
  assert.equal(item.severity, 'warn');
  assert.deepEqual(item.missingHarnesses, ['opencode', 'claude']);

  // 4a. Direct planDoctorFix produces concrete targetPath, diffText, diffLines, previewLines (all redacted).
  const plan = await planDoctorFix(item, { homeDir: home, env });
  assert.equal(plan.status, 'planned', plan.reason);
  assert.equal(plan.fixTier, 'confirm-with-diff');
  assert.equal(plan.targetPath, ocPath(home), 'concrete targetPath populated');
  assert.ok(Array.isArray(plan.targetPaths) && plan.targetPaths.length >= 2);
  assert.ok(typeof plan.diffText === 'string' && plan.diffText.length > 0, 'non-empty diffText');
  assert.ok(Array.isArray(plan.diffLines) && plan.diffLines.length > 0, 'non-empty diffLines');
  assert.match(plan.diffText, /\+\s*"rust"/, 'diff shows added OpenCode rust server');
  assert.match(plan.diffText, /rust-analyzer/, 'diff shows rust-analyzer command');
  assert.ok(!plan.diffText.includes(home), 'diffText must never leak raw home directory');
  assert.ok(!plan.diffText.includes(secretToken), 'diffText must redact secrets in existing config');
  assert.ok(Array.isArray(plan.previewLines) && plan.previewLines.length >= 3);

  // 4b. Real CLI `hm doctor --fix lsp-unwired --dry-run --json` includes concrete targetPath, diff, and previewLines without mutating disk.
  const ocBefore = fs.readFileSync(ocPath(home), 'utf8');
  const cliEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}`,
    HM_CONFIG_DIR: path.join(home, 'hm-config'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    NO_COLOR: '1',
    HM_NO_WELCOME: '1',
    HM_DISABLE_HOST_DISCOVERY: '1',
    HM_OFFLINE: '1',
  };
  const dry = spawnSync(process.execPath, [BIN, 'doctor', '--fix', 'lsp-unwired', '--dry-run', '--json'], {
    cwd: home,
    env: cliEnv,
    encoding: 'utf8',
    shell: false,
    timeout: 60_000,
  });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(fs.readFileSync(ocPath(home), 'utf8'), ocBefore, 'dry-run must not mutate disk');
  const jsonOut = JSON.parse(dry.stdout);

  assert.equal(jsonOut.ok, true);
  assert.equal(jsonOut.dryRun, true);
  const planned = jsonOut.planned.find((p) => p.key === 'lsp-unwired:lsp-rust-analyzer');
  assert.ok(planned, 'lsp-unwired planned in dry-run JSON');
  assert.equal(planned.fixTier, 'confirm-with-diff');
  assert.equal(planned.targetPath, ocPath(home), 'dry-run JSON has concrete targetPath');
  assert.ok(typeof planned.diff === 'string' && planned.diff.includes('rust-analyzer'), 'dry-run JSON has non-empty diff');
  assert.ok(!planned.diff.includes(home), 'dry-run JSON diff never leaks home dir');
  assert.ok(!planned.diff.includes(secretToken), 'dry-run JSON diff never leaks secrets');
  assert.ok(Array.isArray(planned.previewLines) && planned.previewLines.length > 0, 'dry-run JSON has non-empty previewLines');

  // 4c. TUI confirm modal renders the unified diff lines from plan.diffText.
  const tuiState = createInitialTuiState({ loading: false });
  const fixActions = createDoctorFixActions({
    state: tuiState,
    core: { setNotice: () => {}, render: () => {}, isBusy: () => false },
    services: {
      planDoctorFix: async (it) => planDoctorFix(it, { homeDir: home, env }),
      applyDoctorFix: async () => ({ ok: true, status: 'applied' }),
      getItemFixTier,
    },
    modals: { closeModal: () => {} },
    refresh: { refreshAll: async () => {} },
  });
  await fixActions.confirmApplyDoctorItemFix(item);
  assert.ok(tuiState.confirm, 'TUI confirmation modal opened');
  const modalText = stripAnsi((tuiState.confirm.lines || []).join('\n'));
  assert.match(modalText, /rust-analyzer/, 'TUI confirm modal renders diff lines');
  assert.match(modalText, /\+\s*"rust"/, 'TUI confirm modal renders unified diff additions');
  assert.ok(!modalText.includes(home), 'TUI confirm modal never leaks home dir');
});
});

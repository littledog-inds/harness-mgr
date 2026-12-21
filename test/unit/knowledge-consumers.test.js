import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createSandbox, writeFileEnsure } from '../helpers/sandbox.js';
import { getAppVersion } from '../../src/app-version.js';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { DEFAULT_KNOWLEDGE_URL, getActiveKnowledge, refreshRemoteKnowledge, validateKnowledgePack } from '../../src/knowledge.js';
import { getEffectiveCatalog, HARNESS_CATALOG } from '../../src/catalog.js';
import { resolveInstallAction, resolveUpdateAction } from '../../src/scanner/update-actions.js';
import { buildDiscoverCatalog } from '../../src/discover.js';
import { brokenWarnings, matchesVersion } from '../../src/knowledge-consumers.js';
import { buildAllUpdatePreview, buildSingleUpdatePreview } from '../../src/cli/update-plan.js';
import { clearLocalCachesAndActivityLog } from '../../src/local-data.js';
import { computeInMemoryDoctorDiagnostics, mergeDoctorDiagnostics } from '../../src/doctor-worker.js';
import { loadWslCache, saveWslDistroCache } from '../../src/wsl.js';
import { updateHostHarness, updateWslHarness, repairHostHarness, installDiscoverHarness, fixHarnessArch } from '../../src/updater/actions.js';
import { RefreshController } from '../../src/tui/refresh-controller.js';
import { ConfigController } from '../../src/tui/config-controller.js';
import { getInstalledUnifiedList } from '../../src/tui/lists.js';
import { runBatchHarnessUpdates } from '../../src/tui/batch-update.js';
import { createDoctorFixActions } from '../../src/tui/actions/doctor-fixes.js';
import { createSettingsActions } from '../../src/tui/actions/settings.js';
import { createInstallActions } from '../../src/tui/actions/install.js';
import { createInitialTuiState, buildScopedUpdateAllConfirm } from '../../src/tui/state.js';
import { handleInstalledTabKeypress } from '../../src/tui/keypress/installed-tab.js';
import { buildGatedUpdateMenuAction } from '../../src/tui/update-gating.js';
import { buildInspectorPanel } from '../../src/tui/render-panels.js';
import { stripAnsi } from '../../src/ansi.js';
import { DESKTOP_CATALOG, getEffectiveDesktopCatalog } from '../../src/desktop/catalog.js';
import { scanDesktopApps } from '../../src/desktop/index.js';
import { resolveKnowledgeExe } from '../../src/desktop/knowledge.js';
import { validateYamlSyntax } from '../../src/doctor/yaml.js';
import { runDoctorDiagnostics } from '../../src/doctor/diagnostics.js';
import { checkAuthPresence } from '../../src/doctor/auth.js';
import { deprecatedKeys, runtimeFindings, knowledgeAdvisories } from '../../src/doctor/knowledge.js';
import { readCodexProjectDocConfig } from '../../src/doctor/instruction-files.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const docsUrl = 'https://example.org/advice';
const versionRange = { min: '1.2.0', max: '1.4.0' };
const broken = { versionRange, reason: 'Missing files', fixedIn: '1.4.0', docsUrl };
const npm = name => ({ cmd: 'npm', args: ['install', '-g', name] });
const installed = { id: 'codex', name: 'Codex', installed: true, installedVersion: '1.2.0' };

function setup(t) {
  const sandbox = createSandbox(t);
  for (const key of ['HM_CONFIG_DIR', 'HM_CACHE_DIR', 'HM_KNOWLEDGE_URL']) {
    const before = process.env[key];
    t.after(() => {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    });
    if (key === 'HM_KNOWLEDGE_URL') delete process.env[key];
    else process.env[key] = sandbox.env[key];
  }
  const pack = {
    schemaVersion: 1, dataVersion: '2026.01.01', updatedAt: '2026-01-01T00:00:00Z',
    harnesses: [], desktopApps: [], deprecations: [], runtimeRequirements: [],
    doctor: { advisories: [], limits: [], authEnvVars: [], providerOverrideEnvVars: [], deprecatedConfigKeys: [] },
  };
  function save(expected = 'remote-cache') {
    const bytes = Buffer.from(JSON.stringify(pack));
    writeFileAtomic(path.join(sandbox.cacheDir, 'knowledge-cache.json'), JSON.stringify({
      urlHash: hash(DEFAULT_KNOWLEDGE_URL), lastSyncedAt: new Date().toISOString(), sha256: hash(bytes), body: bytes.toString('base64'),
    }), { mode: 0o600 });
    assert.equal(getActiveKnowledge().source, expected);
  }
  return { ...sandbox, pack, save };
}

test('a valid empty remote pack preserves built-in catalog identity', t => {
  const { save } = setup(t);
  save();
  assert.equal(getEffectiveCatalog(), HARNESS_CATALOG);
});

for (const reason of ['incompatible', 'unreadable']) {
  test(`an ${reason} cache selects the bundled pack and restores the clean-cache catalog`, async t => {
    const { pack, save, cacheDir } = setup(t);
    assert.equal(getActiveKnowledge().source, 'bundled');
    const bundledCatalog = structuredClone(getEffectiveCatalog());
    for (const patch of getActiveKnowledge().resolved.harnesses) {
      const entry = bundledCatalog.find(h => h.id === patch.id);
      if (entry) assert.equal(entry.knowledgeOverride, true);
    }

    // Synchronous consumers share a snapshot until the next microtask.
    await Promise.resolve();
    pack.harnesses = [{ id: 'codex', npmPackages: ['remote-cli'] }];
    save();
    assert.deepEqual(getEffectiveCatalog().find(h => h.id === 'codex').npmPackages, ['remote-cli']);

    await Promise.resolve();
    if (reason === 'incompatible') {
      pack.minHmVersion = '999.0.0';
      save('bundled');
    } else {
      writeFileAtomic(path.join(cacheDir, 'knowledge-cache.json'), '{', { mode: 0o600 });
      assert.equal(getActiveKnowledge().source, 'bundled');
    }
    assert.deepEqual(getEffectiveCatalog(), bundledCatalog);
  });
}

test('effective catalog, scanner, updater and Discover use only active overrides', t => {
  const { pack, save } = setup(t);
  const before = structuredClone(HARNESS_CATALOG);
  const patch = {
    id: 'codex', npmPackages: ['new-cli'], brewFormula: 'new-cli', brewCask: 'new-app',
    wingetId: 'Vendor.NewApp', githubRepo: 'vendor/new', homepage: docsUrl, knownBrokenVersions: [broken],
    installMac: { cmd: 'brew', args: ['install', '--cask', 'new-app'] },
    installWin: { cmd: 'winget', args: ['install', '--id', 'Vendor.NewApp', '-e'] },
    installLinux: npm('linux-cli'), defaultInstall: npm('new-cli'),
    versionOverrides: [
      { hmVersion: { min: getAppVersion() }, patch: { npmPackages: ['active-cli'] } },
      { requiresCapabilities: ['future.v2'], patch: { npmPackages: ['future-cli'] } },
    ],
  };
  pack.harnesses = [patch, { id: 'claude', hmVersion: { min: '999.0.0' }, npmPackages: ['future-cli'] },
    { id: 'gemini', requiresCapabilities: ['future.v1'], npmPackages: ['future-cli'] }];
  pack.deprecations = [{ id: 'old', targetId: 'codex', message: 'Retiring', sunsetAt: '2028-01-01', replacementId: 'next-cli' }];
  save();
  const catalog = getEffectiveCatalog();
  const h = catalog.find(x => x.id === 'codex');
  for (const k of ['brewCask', 'brewFormula', 'wingetId', 'homepage', 'githubRepo']) assert.equal(h[k], patch[k]);
  assert.equal(h.latestSource.pkg, 'active-cli');
  assert.equal(h.defaultInstall.label, 'npm install -g new-cli');
  assert.match(resolveUpdateAction({ ...h, source: 'npm (global)', packageManager: 'npm' }).label, /active-cli/);
  for (const [platform, key] of [['win32', 'installWin'], ['darwin', 'installMac'], ['linux', 'installLinux'], ['wsl', 'installLinux']]) {
    assert.deepEqual(resolveInstallAction(h, { platform }).args, patch[key].args);
    const items = buildDiscoverCatalog({ harnesses: [h] }, { hostProbes: false, registry: {}, platform });
    assert.deepEqual(items[0].defaultInstall.args, patch[key].args);
    assert.match(items[0].deprecations[0], /Retiring.*2028-01-01.*next-cli/);
  }
  const state = { harnesses: [installed], config: {} };
  const controller = new ConfigController({ state, rawServices: { discoverOptions: { hostProbes: false, registry: {} } } });
  controller.rebuildDiscoverCatalog();
  const rows = getInstalledUnifiedList(state);
  assert.match(rows[0].deprecations[0], /Retiring.*next-cli/);
  const custom = getEffectiveCatalog([{ ...installed, defaultInstall: npm('local') }]).find(x => x.id === 'codex');
  assert.deepEqual(resolveInstallAction(custom, { platform: 'win32' }).args, npm('local').args);
  assert.deepEqual(HARNESS_CATALOG, before);
  for (const id of ['claude', 'gemini']) assert.equal(catalog.find(x => x.id === id), HARNESS_CATALOG.find(x => x.id === id));
  assert.equal(getEffectiveCatalog([{ ...installed, npmPackages: ['local'] }]).find(x => x.id === 'codex').npmPackages[0], 'local');
  patch.installWin = { cmd: 'pwsh', args: ['-Command', 'invalid'] };
  assert.equal(validateKnowledgePack(pack), null);
});

test('known broken releases match bounds, exact sets, proposed upgrades and WSL only when applicable', () => {
  const item = { ...installed, latestVersion: '1.4.0', updateAction: npm('new-cli'), knownBrokenVersions: [broken] };
  const warnings = brokenWarnings(item);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /1\.2\.0.*Missing files.*1\.4\.0.*example.org/);
  assert.equal(matchesVersion({ range: '>=1.2.0 <1.4.0' }, '1.4.0'), false);
  assert.equal(matchesVersion({ versions: ['1.2.0'] }, '1.2.0'), true);
  assert.equal(matchesVersion({ versionRange }, 'unknown'), false);
  const guest = { ...item, knownBrokenVersions: [{ ...broken, platforms: ['wsl'] }] };
  assert.deepEqual(brokenWarnings(guest, 'linux'), []);
  assert.match(brokenWarnings({ kind: 'wsl-harness', harness: guest }, 'win32')[0], /wsl/);
  assert.deepEqual(buildSingleUpdatePreview(item).planned[0].warnings, warnings);
  assert.deepEqual(buildAllUpdatePreview({ installed: [item], extras: [], plannedTargets: [], manualTargets: [], failedKinds: [] }).skipped[0].warnings, warnings);
  assert.match(brokenWarnings({ ...item, installedVersion: '1.1.0', latestVersion: '1.3.0' })[0], /1\.3\.0/);
  assert.match(stripAnsi(buildScopedUpdateAllConfirm({}, [item]).lines.join(' ')), /Missing files/);
  const state = { tab: 0 };
  const inspector = buildInspectorPanel(state, 110, 36, { itemOverride: item });
  assert.match(stripAnsi(inspector.join(' ')), /Missing files/);
  let updates = 0;
  buildGatedUpdateMenuAction({ item, state, primaryLabel: 'Update', run: () => updates++ }).run();
  assert.equal(updates, 0);
  state.confirm.onConfirm();
  assert.equal(updates, 1);
});

test('Doctor uses matching advisories, config keys, limits, auth additions and runtime floors', t => {
  const { pack, save, homeDir, work, env } = setup(t);
  pack.doctor.advisories = [
    { id: 'bad-release', harnessId: 'codex', platforms: ['wsl'], versionRange, title: 'Bad release', severity: 'error', remediation: 'Upgrade now', docsUrl },
    { id: 'future', harnessId: 'codex', title: 'Newer', remediation: 'Later', hmVersion: { min: '999.0.0' } },
  ];
  pack.doctor.authEnvVars.push({ name: 'EXAMPLE_CREDENTIAL', harnessId: 'codex', label: 'Example' });
  pack.doctor.providerOverrideEnvVars.push({ name: 'EXAMPLE_ENDPOINT', harnessIds: ['codex'], label: 'Alternate', kind: 'base-url' });
  pack.doctor.limits = [
    { id: 'lines', metric: 'instructionLines', harnessId: 'claude', warnThreshold: 2 },
    { id: 'bytes', metric: 'instructionBytes', harnessId: 'codex', warnThreshold: 16 },
    { id: 'skills', metric: 'skillBodyLines', harnessId: '*', warnThreshold: 2 },
  ];
  const configFiles = [
    ['codex', 'toml', '[provider]\nold = "private-value"\n'],
    ['claude', 'json', '{"provider":{"old":"private-value"}}'],
    ['opencode', 'jsonc', '{"provider":{"old":false,}}'],
    ['hermes', 'yaml', 'provider:\n  old: private-value\n'],
  ].map(([harness, format, content]) => {
    pack.doctor.deprecatedConfigKeys.push({ id: harness, harnessId: harness, keyPath: 'provider.old', replacement: 'provider.new', docsUrl });
    return { harness, format, filePath: writeFileEnsure(path.join(homeDir, 'settings.' + format), content) };
  });
  pack.runtimeRequirements = [{ id: 'node-floor', targetId: 'hm', runtime: 'node', minVersion: '27.0.0', platforms: ['wsl'] }];
  save();
  writeFileEnsure(path.join(work, 'CLAUDE.md'), 'one\ntwo\nthree\n');
  writeFileEnsure(path.join(work, 'AGENTS.md'), 'This is over sixteen bytes.\n');
  writeFileEnsure(path.join(work, '.claude', 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: demo\n---\none\ntwo\nthree\n');
  const harnesses = [installed, { ...installed, id: 'claude', name: 'Claude' }];
  const opts = { homeDir, cwd: work, harnesses, configFiles, pathEnv: '', platform: 'linux', isWsl: true,
    nodeRuntime: { version: '26.1.0' }, env: { ...env, EXAMPLE_CREDENTIAL: 'private-value', EXAMPLE_ENDPOINT: 'https://example.org/private-value' } };
  const diag = runDoctorDiagnostics(opts);
  const items = diag.items;
  const advisory = items.filter(x => x.kind === 'knowledge-advisory');
  assert.equal(advisory.length, 1);
  assert.equal(advisory[0].severity, 'error');
  assert.equal(advisory[0].remediation, 'Upgrade now');
  assert.equal(advisory[0].docsUrl, docsUrl);
  assert.equal(items.filter(x => x.kind === 'deprecated-config-key').length, 4);
  assert.equal(items.filter(x => x.kind === 'runtime-requirement').length, 1);
  assert.equal(runtimeFindings({ ...opts, nodeRuntime: { version: '27.0.0' } }).length, 0);
  assert.deepEqual(knowledgeAdvisories(harnesses, { ...opts, isWsl: false }), []);
  assert.deepEqual(knowledgeAdvisories([{ ...installed, installedVersion: '1.4.0' }], opts), []);
  assert.equal(readCodexProjectDocConfig(null).maxBytes, 16);
  assert.ok(items.some(x => x.title.includes('CLAUDE.md exceeds 2 lines')));
  assert.ok(items.some(x => x.title.includes('SKILL.md body exceeds 2 lines')));
  assert.ok(diag.authPresence.envVars.some(x => x.name === 'OPENAI_API_KEY'));
  assert.ok(diag.authPresence.harnesses.find(x => x.id === 'codex').hasEnvKey);
  assert.ok(diag.authPresence.overrides.some(x => x.name === 'EXAMPLE_ENDPOINT'));
  assert.doesNotMatch(JSON.stringify([items, diag.authPresence, diag.configSyntax]), /private-value/);
  assert.equal(checkAuthPresence([installed], null, { env: {} }).harnesses[0].hasEnvKey, false);
});

test('desktop signatures are additive and executable candidates stay below vetted roots', async t => {
  const { pack, save, homeDir, outsideDir } = setup(t);
  const sharedAppx = { name: 'Example.Shared', exeName: 'Demo.exe', displayName: 'Demo' };
  pack.desktopApps = [{ id: 'codex-desktop', sharedAppx, appxNames: ['Example.Package'], macAppNames: ['Demo.app'],
    macBundleIds: ['org.example.demo'], processNames: ['Demo.exe'], relativeExePaths: ['$HOME/bin/demo'] }];
  save();
  const app = getEffectiveDesktopCatalog().find(x => x.id === 'codex-desktop');
  assert.deepEqual(app.sharedAppx, sharedAppx);
  for (const k of ['appxNames', 'macAppNames', 'macBundleIds', 'processNames']) assert.ok(app[k].includes(pack.desktopApps[0][k][0]));
  assert.ok(!DESKTOP_CATALOG.find(x => x.id === app.id).appxNames.includes('Example.Package'));
  const win = { platform: 'win32', home: 'C:\\Home', localAppData: 'C:\\Local', appData: 'C:\\Roaming',
    programFiles: 'C:\\Programs', xdgConfigHome: 'C:\\Config', fs: { realpathSync: p => p, lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false }) } };
  for (const [root, dir] of Object.entries({ HOME: 'Home', APPDATA: 'Roaming', LOCALAPPDATA: 'Local', PROGRAMFILES: 'Programs', XDG_CONFIG_HOME: 'Config' })) {
    assert.equal(resolveKnowledgeExe('$' + root + '/App/demo.exe', win), path.win32.join('C:\\', dir, 'App', 'demo.exe'));
  }
  for (const bad of ['$HOME/../x.exe', '$HOME/. /x.exe', '$HOME//x.exe', '$HOME/foo\\x.exe', '$HOME/aux.exe', '$HOME/C:/x.exe', '$TEMP/x.exe', '$HOME/x.exe:ads']) {
    assert.equal(resolveKnowledgeExe(bad, win), null);
    pack.desktopApps[0].relativeExePaths = [bad];
    assert.equal(validateKnowledgePack(pack), null);
  }
  if (process.platform === 'win32') return;
  const file = writeFileEnsure(path.join(homeDir, 'bin', 'demo'), '');
  fs.chmodSync(file, 0o700);
  fs.symlinkSync(outsideDir, path.join(homeDir, 'escape'));
  writeFileEnsure(path.join(outsideDir, 'demo'), '');
  fs.chmodSync(path.join(outsideDir, 'demo'), 0o700);
  assert.equal(resolveKnowledgeExe('$HOME/escape/demo', { home: homeDir }), null);
  const result = await scanDesktopApps({ platform: 'linux', home: homeDir, pathEnv: '', registryApps: [], cliCompanions: false, noExec: true });
  assert.equal(result.installed.find(x => x.id === app.id)?.installPath, file);
});

test('a refresh changes the next inventory without network access during offline scans', async t => {
  const { pack, env, cacheDir } = setup(t);
  delete env.HM_KNOWLEDGE_URL;
  pack.harnesses = [{ id: 'codex', npmPackages: ['renamed-cli'] }];
  const fetchFn = async () => new Response(JSON.stringify(pack), { status: 200 });
  const synced = await refreshRemoteKnowledge({ force: true, env: { ...env, HM_OFFLINE: '0' }, fetchFn });
  assert.equal(synced.ok, true, synced.error);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(cacheDir, 'knowledge-cache.json')).mode & 0o777, 0o600);
  const offline = await refreshRemoteKnowledge({ force: true, env: { ...env, HM_OFFLINE: '1' }, fetchFn: () => assert.fail('unexpected network request') });
  assert.equal(offline.offline, true);
  assert.equal(getEffectiveCatalog().find(x => x.id === 'codex').npmPackages[0], 'renamed-cli');
});

test('the Installed u shortcut defers both host and WSL updates until confirmed', async () => {
  const h = { ...installed, knownBrokenVersions: [broken], updateStatus: 'outdated', updateAction: npm('demo'), updateLabel: 'update' };
  for (const guest of [false, true]) {
    const item = guest ? { kind: 'wsl-harness', harness: h, distro: { name: 'Demo' } } : h;
    const state = { tabFilter: { installed: guest ? 'wsl' : 'all' } };
    let runs = 0;
    const core = { getActiveItem: () => item, render() {}, runInModal: () => runs++ };
    await handleInstalledTabKeypress({ state, core, services: {}, actions: {} }, 'u', {});
    assert.equal(runs, 0);
    assert.match(state.confirm.lines[0], /Missing files/);
    await state.confirm.onConfirm();
    assert.equal(runs, 1);
  }
});

test('hm check --json reports the matched warning from a real offline scan', t => {
  const { pack, save, env, binDir, work } = setup(t);
  pack.harnesses.push({ id: 'codex', npmPackages: ['renamed-cli'], knownBrokenVersions: [broken] });
  save();
  const root = process.platform === 'win32' ? path.join(env.APPDATA, 'npm') : path.join(env.HOME, '.npm-global', 'lib');
  writeFileEnsure(path.join(root, 'node_modules', 'renamed-cli', 'package.json'), JSON.stringify({ name: 'renamed-cli', version: '1.2.0' }));
  const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const output = execFileSync(process.execPath, [bin, 'check', '--json', '--no-desktop'], {
    cwd: work, env: { ...env, PATH: binDir, HM_OFFLINE: '1', HM_KNOWLEDGE_URL: DEFAULT_KNOWLEDGE_URL },
    shell: false, encoding: 'utf8', timeout: 20000,
  });
  const row = JSON.parse(output).harnesses.find(h => h.id === 'codex');
  assert.equal(row.installedVersion, '1.2.0');
  assert.match(row.warnings[0], /Missing files.*1.4.0.*example.org/);
});

test('only the current refresh changes active warnings, including proposed WSL releases', async () => {
  const host = { ...installed, latestVersion: '2.0.0' };
  const guest = { ...installed, updateLabel: 'update' };
  const state = { harnesses: [host], wslScans: new Map([['Demo', { harnesses: [guest] }]]), tabFilter: { installed: 'wsl' } };
  const item = { kind: 'wsl-harness', harness: guest, distro: { name: 'Demo' } };
  const rules = [{ reason: 'WSL regression', version: '2.0.0', platforms: ['wsl'] }];
  const result = { ok: true, resolved: { harnesses: [{ id: 'codex', knownBrokenVersions: rules }] } };
  let renders = 0, runs = 0;
  const core = { getActiveItem: () => item, render: () => renders++, runInModal: () => runs++ };
  const services = { refreshRemoteKnowledge: async () => result };
  const controller = new RefreshController({ lifecycle: {}, state, services, screen: core, env: { HM_OFFLINE: '0' },
    settings: { rebuildDiscoverCatalog() {} }, inventory: { recomputeDoctorDiagnostics() {} } });
  const menu = buildGatedUpdateMenuAction({ item, state, run: () => runs++ });
  const stale = controller.syncKnowledge({}, true);
  controller.catalogTracker.next();
  await stale;
  assert.equal(renders, 0);
  assert.equal(host.knownBrokenVersions, undefined);
  await controller.syncKnowledge({}, true);
  assert.equal(renders, 1);
  assert.deepEqual(host.knownBrokenVersions, rules);
  assert.deepEqual(guest.knownBrokenVersions, rules);
  menu.run();
  assert.match(state.confirm.lines[0], /2.0.0.*WSL regression/);
  state.confirm = null;
  await handleInstalledTabKeypress({ state, core, services, actions: {} }, 'u', {});
  assert.match(state.confirm.lines[0], /2.0.0.*WSL regression/);
  assert.equal(runs, 0);
  result.resolved.harnesses = [];
  await controller.syncKnowledge({}, true);
  assert.equal(host.knownBrokenVersions, undefined);
  assert.equal(guest.knownBrokenVersions, undefined);
});

test('cache wipe removes the pack and restores bundled data', t => {
  const { cacheDir, configDir, env, save } = setup(t);
  save();
  const result = clearLocalCachesAndActivityLog({ configDir, cacheDir, env });
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(path.join(cacheDir, 'knowledge-cache.json')), false);
  assert.equal(getActiveKnowledge().source, 'bundled');
});

test('only bare package identities and complete version expressions survive validation', t => {
  const { pack } = setup(t);
  pack.harnesses = [{ id: 'codex', npmPackages: ['demo@2.0.0'] }];
  assert.equal(validateKnowledgePack(pack), null);
  for (const range of ['>=1.2.0<1.4.0', '1.2.3garbage', '1.2.3 ||', '>=oops']) {
    pack.harnesses = [{ id: 'codex', knownBrokenVersions: [{ range, reason: 'test' }] }];
    assert.equal(validateKnowledgePack(pack), null);
  }
  pack.harnesses = [{ id: 'codex', npmPackages: ['@demo/cli'], install: npm('demo@2.0.0'),
    knownBrokenVersions: [{ reason: 'test', range: '>=1.2.0 <1.4.0' }] }];
  assert.ok(validateKnowledgePack(pack));
});

test('generic and Unix installs respect platform precedence and skip incompatible commands', t => {
  const { pack, save } = setup(t);
  const brew = { cmd: 'brew', args: ['install', 'demo'] };
  pack.harnesses = [
    { id: 'codex', installMac: { cmd: 'winget', args: ['install', '--id', 'Vendor.App', '-e'] }, defaultInstall: brew },
    { id: 'gemini', install: npm('generic-cli'), installUnix: npm('unix-cli'), installLinux: npm('linux-cli') },
  ];
  save();
  const catalog = getEffectiveCatalog();
  const codex = catalog.find(h => h.id === 'codex');
  assert.equal(resolveInstallAction(codex, { platform: 'win32' }).cmd, 'npm');
  assert.equal(resolveInstallAction(codex, { platform: 'darwin' }).cmd, 'brew');
  const gemini = catalog.find(h => h.id === 'gemini');
  for (const [platform, name] of [['win32', 'generic-cli'], ['darwin', 'unix-cli'], ['linux', 'linux-cli']]) {
    assert.equal(resolveInstallAction(gemini, { platform }).args.at(-1), name);
  }
});

test('quoted dots are literal and inline tables preserve key boundaries without values', t => {
  const { pack, save } = setup(t);
  pack.doctor.deprecatedConfigKeys = [{ id: 'old', harnessId: 'codex', keyPath: 'provider.old' }];
  save();
  const target = { harness: 'codex', filePath: 'settings' };
  for (const [fmt, literal, inline] of [
    ['toml', '"provider.old" = 1', 'provider = { old = 1, other = "private-value" }'],
    ['yaml', '"provider.old": 1', 'provider: { old: 1, other: private-value }'],
    ['json', '{"provider.old":1}', '{"provider":{"old":"private-value"}}'],
  ]) {
    assert.deepEqual(deprecatedKeys(literal, fmt, target), []);
    const matches = deprecatedKeys(inline, fmt, target);
    assert.equal(matches.length, 1, fmt);
    assert.doesNotMatch(JSON.stringify(matches), /private-value/);
  }
});

test('an open menu rechecks live installed and proposed versions before every confirmation', () => {
  const row = { ...installed, installedVersion: '1.0.0', latestVersion: '1.1.0', knownBrokenVersions: [broken] };
  const state = { harnesses: [row] };
  let runs = 0;
  const action = buildGatedUpdateMenuAction({ item: { ...row }, state, run: () => runs++ });
  state.harnesses = [{ ...row, latestVersion: '1.3.0' }];
  action.run();
  assert.match(state.confirm.lines.join(' '), /1\.3\.0.*Missing files/);
  state.harnesses = [{ ...row, installedVersion: '1.2.0', latestVersion: '1.4.0' }];
  state.confirm.onConfirm();
  assert.equal(runs, 0);
  assert.match(state.confirm.lines.join(' '), /1\.2\.0.*Missing files/);
  state.confirm.onConfirm();
  assert.equal(runs, 1);
});

test('Update All and selected batches require a fresh confirmation when new warnings arrive', async () => {
  for (const selected of [false, true]) {
    const row = { ...installed, latestVersion: '1.3.0', updateAction: npm('demo'), updateStatus: 'outdated' };
    const state = createInitialTuiState({ harnesses: [row], tabFilter: { installed: 'all' } });
    let runs = 0;
    const core = { getActiveItem: () => row, render() {}, runInModal: () => runs++ };
    const ctx = { state, services: {}, core, actions: {} };
    if (selected) createInstallActions(ctx).confirmBatchUpdateInstalled([{ ...row }]);
    else await handleInstalledTabKeypress(ctx, 'U', {});
    const original = state.confirm;
    assert.ok(original);
    state.harnesses = [{ ...row, knownBrokenVersions: [broken] }];
    await original.onConfirm();
    assert.equal(runs, 0);
    assert.notEqual(state.confirm, original);
    assert.match(state.confirm.lines.join(' '), /Missing files/);
    await state.confirm.onConfirm();
    assert.equal(runs, 1);
  }
});

test('Discover drops withdrawn installers and restores original metadata without overwriting custom settings', async t => {
  const { pack, save } = setup(t);
  pack.harnesses = [{ id: 'codex', defaultInstall: npm('withdrawn-cli'), homepage: docsUrl, npmPackages: ['withdrawn-cli'] }];
  save();
  const stale = getEffectiveCatalog().find(h => h.id === 'codex');
  assert.equal(stale.defaultInstall.args.at(-1), 'withdrawn-cli');
  const original = HARNESS_CATALOG.find(h => h.id === 'codex');
  await Promise.resolve();
  pack.harnesses = [];
  save();
  for (const platform of ['win32', 'darwin', 'linux']) {
    const discover = h => buildDiscoverCatalog({ harnesses: [h] }, { registry: {}, platform, hostProbes: false })[0];
    const current = discover(stale);
    assert.deepEqual(current.defaultInstall, discover(original).defaultInstall);
    assert.deepEqual(current.npmPackages, original.npmPackages);
    assert.equal(current.homepage, original.homepage);
    assert.deepEqual(discover({ ...stale, custom: true, defaultInstall: npm('custom-cli'), installMac: undefined, installLinux: undefined }).defaultInstall.args, npm('custom-cli').args);
  }
});

test('round 3: an open WSL menu reads the replacement guest row in the selected distribution', () => {
  const h = { ...installed, installedVersion: '1.0.0', knownBrokenVersions: [{ ...broken, platforms: ['wsl'] }] };
  const item = { kind: 'wsl-harness', distro: { name: 'Demo' }, harness: h };
  const scans = new Map([['Other', { harnesses: [h] }], ['Demo', { harnesses: [h] }]]);
  const state = { wslScans: scans, harnesses: [{ ...h, latestVersion: '1.4.0' }] };
  let runs = 0;
  const action = buildGatedUpdateMenuAction({ item, state, run: () => runs++ });
  scans.set('Demo', { harnesses: [{ ...h, id: 'other' }, { ...h, installedVersion: '1.2.0' }] });
  action.run();
  assert.equal(runs, 0);
  assert.match(state.confirm.lines[0], /1\.2\.0.*Missing files/);
  scans.set('Demo', { harnesses: [{ ...h, installedVersion: '1.3.0' }] });
  state.confirm.onConfirm();
  assert.equal(runs, 0);
  assert.match(state.confirm.lines.join(' '), /1\.3\.0.*Missing files/);
  state.confirm.onConfirm();
  assert.equal(runs, 1);
});

test('round 3: custom names inherit current installers and explicit custom installers stay local', async t => {
  const { pack, save } = setup(t);
  pack.harnesses.push({ id: 'codex', defaultInstall: npm('obsolete-cli') });
  save();
  const named = { id: 'codex', name: 'Custom name' };
  const catalog = raw => getEffectiveCatalog([raw]).find(h => h.id === named.id);
  const inherited = catalog(named);
  const explicit = catalog({ ...named, defaultInstall: npm('local-cli') });
  assert.equal(inherited.defaultInstall.args.at(-1), 'obsolete-cli');
  await Promise.resolve();
  pack.harnesses = [];
  save();
  for (const platform of ['win32', 'darwin', 'linux']) {
    const discover = h => buildDiscoverCatalog({ harnesses: [h] }, { platform, registry: {}, hostProbes: false })[0];
    const row = discover(inherited);
    assert.equal(row.name, named.name);
    assert.equal(row.defaultInstall.args.at(-1), '@openai/codex@latest');
    assert.equal(discover(explicit).defaultInstall.args.at(-1), 'local-cli');
  }
});

test('round 3: a changed installer invalidates pending individual and batch approvals', async t => {
  const { pack, save } = setup(t);
  pack.harnesses.push({ id: 'codex', defaultInstall: npm('obsolete-cli') });
  save();
  const state = { harnesses: [getEffectiveCatalog().find(h => h.id === 'codex')] };
  const rebuild = () => {
    state.discoverCatalog = buildDiscoverCatalog(state, { registry: {}, hostProbes: false, platform: 'linux' });
  };
  rebuild();
  let runs = 0;
  const actions = createInstallActions({
    state, services: { isCommandAvailable: () => true },
    core: { render() {}, runInModal: () => runs++ }, actions: {},
  });
  const old = state.discoverCatalog[0];
  actions.confirmInstallDiscoverItem(old);
  const single = state.confirm;
  actions.confirmBatchInstallDiscover([old]);
  const batch = state.confirm;
  await Promise.resolve();
  pack.harnesses = [];
  save();
  rebuild();
  assert.equal(state.discoverCatalog[0].defaultInstall.args.at(-1), '@openai/codex@latest');
  for (const pending of [single, batch]) {
    await pending.onConfirm();
    assert.equal(runs, 0);
    assert.equal(state.confirm, null);
    assert.match(state.statusMessage, /installer changed/);
  }
  actions.confirmInstallDiscoverItem(state.discoverCatalog[0]);
  await state.confirm.onConfirm();
  assert.equal(runs, 1);
});

test('a live null version supersedes both versions from the open menu', () => {
  const old = { ...installed, latestVersion: '1.3.0', knownBrokenVersions: [broken] };
  assert.equal(brokenWarnings(old).length, 2);
  const live = { ...old, installedVersion: null, latestVersion: null };
  assert.deepEqual(brokenWarnings(old, 'linux', { harnesses: [live] }), []);
});

test('update approvals expire when a target disappears, changes command, or moves', () => {
  for (const change of [
    state => { state.harnesses = []; },
    state => { state.harnesses = [{ ...state.harnesses[0], updateAction: { cmd: null } }]; },
    state => { state.harnesses[0].updateAction.args[2] = 'other'; },
    state => { state.harnesses[0].activePath = '/other/cli'; },
  ]) {
    const row = { ...installed, updateAction: npm('demo'), knownBrokenVersions: [broken] };
    const state = { harnesses: [row] };
    const menu = buildGatedUpdateMenuAction({ state, item: row, run: () => assert.fail('stale update') });
    menu.run();
    const pending = state.confirm;
    change(state);
    pending.onConfirm();
    assert.equal(state.confirm, null);
    assert.match(state.statusMessage, /target changed/);
    menu.run();
    assert.equal(state.confirm, null);
  }
});

test('a refresh withdraws a native updater and runs Doctor again with the new rules', async t => {
  const { pack, save } = setup(t);
  pack.harnesses = [{ id: 'droid', defaultInstall: npm('obsolete-cli') }];
  save();
  const row = { ...getEffectiveCatalog().find(h => h.id === 'droid'), installed: true, packageManager: 'native' };
  row.defaultInstall = resolveInstallAction(row);
  row.updateAction = resolveUpdateAction(row);
  assert.equal(row.updateAction.args.at(-1), 'obsolete-cli');
  const state = { harnesses: [row] };
  const menu = buildGatedUpdateMenuAction({ item: { ...row }, state, run: () => assert.fail('withdrawn') });
  const inventory = { cachedFsDoctor: {}, doctorFsReady: true, recomputeDoctorDiagnostics() {},
    async runOffThreadDoctorForRefresh() {
      assert.equal(this.cachedFsDoctor, null);
      assert.equal(this.doctorFsReady, false);
      state.findings = knowledgeAdvisories([installed], {});
    } };
  const services = { async refreshRemoteKnowledge() {
    pack.harnesses = [];
    pack.doctor.advisories = [{ id: 'new', harnessId: 'codex', title: 'Notice', remediation: 'Upgrade' }];
    save();
    return { ok: true, resolved: getActiveKnowledge().resolved };
  } };
  const controller = new RefreshController({ lifecycle: {}, state, services, screen: { render() {} },
    env: { HM_OFFLINE: '0' }, settings: { rebuildDiscoverCatalog() {} }, inventory });
  controller.catalogTracker.next();
  await controller.syncKnowledge({}, true);
  assert.equal(row.updateAction.cmd, null);
  assert.equal(state.findings[0].title, 'Notice');
  menu.run();
  assert.match(state.statusMessage, /target changed/);
});

test('a renamed builtin inherits the first matching pack and incompatible installers preserve WinGet', async t => {
  const { pack, save } = setup(t);
  save();
  const named = getEffectiveCatalog([{ id: 'codex', name: 'Named' }]).find(h => h.id === 'codex');
  const original = getEffectiveCatalog().find(h => h.id === 'codex');
  await Promise.resolve();
  pack.harnesses = [{ id: 'codex', knownBrokenVersions: [broken], defaultInstall: { cmd: 'brew', args: ['install', '--cask', 'demo'] } }];
  pack.doctor.deprecatedConfigKeys = [{ id: 'old', harnessId: 'codex', keyPath: 'provider.old' }];
  save();
  const registry = { harnesses: [{ id: 'codex', installWin: { cmd: 'winget', args: ['install', '--id', 'Vendor.App', '-e'] } }] };
  const discover = (h, platform) => buildDiscoverCatalog({ harnesses: [h] }, { registry, platform, hostProbes: false })[0];
  assert.equal(discover(original, 'win32').defaultInstall.cmd, 'winget');
  assert.equal(discover(named, 'darwin').defaultInstall.cmd, 'brew');
  const state = { harnesses: [named] };
  const services = { refreshRemoteKnowledge: async () => ({ ok: true, resolved: getActiveKnowledge().resolved }) };
  const controller = new RefreshController({ lifecycle: {}, state, services, screen: { render() {} }, env: { HM_OFFLINE: '0' },
    settings: { rebuildDiscoverCatalog() {} }, inventory: { recomputeDoctorDiagnostics() {} } });
  controller.catalogTracker.next();
  await controller.syncKnowledge({}, true);
  assert.equal(named.knownBrokenVersions[0].reason, broken.reason);
  assert.equal(deprecatedKeys('{ provider: { old: 1 } }', 'yaml', { harness: 'codex' }).length, 1);
});

test('a targeted scan cannot restore a withdrawn command after its version check', async () => {
  const row = { ...installed, id: 'droid', reinstallUpdates: true, knowledgeOverride: true,
    packageManager: 'native', updateAction: npm('obsolete-cli'), defaultInstall: npm('obsolete-cli') };
  const state = { harnesses: [row] };
  const inventory = { needsWindowsCoordWarmup: () => false, readInventoryWipeMarker() {}, recomputeDoctorDiagnostics() {} };
  const services = {
    refreshRemoteKnowledge: async () => ({ ok: true, resolved: { harnesses: [] } }),
    scanHostHarnesses: async () => ({ harnesses: [structuredClone(row)] }),
    checkLatestVersions: async () => controller.syncKnowledge({}, true),
    attachDiskFootprints() {},
  };
  const controller = new RefreshController({ lifecycle: {}, state, services, inventory, env: { HM_OFFLINE: '0' },
    screen: { render() {}, beginBusy() {}, endBusy() {} }, settings: { rebuildDiscoverCatalog() {} },
    notices: { setNotice: () => assert.fail('stale result') } });
  controller.catalogTracker.next();
  await controller.refreshTarget({ kind: 'harness', id: row.id, name: row.name });
  assert.equal(state.harnesses[0].updateAction.requiresRescan, true);
  assert.equal(state.harnesses[0].updateAction.cmd, null);
});

test('an update batch stops before a changed command or new warning', async () => {
  for (const patch of [{ updateAction: { cmd: null } }, { knownBrokenVersions: [broken] }]) {
    const items = ['demo', 'codex'].map(id => ({ ...installed, id, updateAction: npm(id) }));
    const state = { harnesses: structuredClone(items) };
    const runs = [];
    const result = await runBatchHarnessUpdates({
      state, items, render() {}, onLine() {}, updateHostHarness: async row => {
        runs.push(row.id);
        Object.assign(state.harnesses[1], patch);
        return { ok: true };
      },
    });
    assert.deepEqual(runs, ['demo']);
    assert.equal(result.cancelled, true);
  }
});

test('an installer change cancels a pending architecture fix even without reinstallUpdates', async () => {
  const row = { ...installed, knowledgeOverride: true, defaultInstall: npm('obsolete-cli'),
    updateAction: npm('demo'), fixArchAction: { ...npm('obsolete-cli'), available: true, label: 'old' } };
  const state = { harnesses: [row] };
  const core = { render() {}, runInModal: () => assert.fail('obsolete arch fix') };
  createDoctorFixActions({ state, services: {}, core, actions: {} }).confirmFixArch({ ...row });
  const services = { refreshRemoteKnowledge: async () => ({ ok: true, resolved: { harnesses: [] } }) };
  const controller = new RefreshController({ lifecycle: {}, state, services, screen: core, env: { HM_OFFLINE: '0' },
    settings: { rebuildDiscoverCatalog() {} }, inventory: { recomputeDoctorDiagnostics() {} } });
  controller.catalogTracker.next();
  await controller.syncKnowledge({}, true);
  assert.equal(row.fixArchAction, null);
  await state.confirm.onConfirm();
  assert.match(state.statusMessage, /target changed/);
});

test('round 3: modal startup cannot approve a new warning for single, selected or all updates', async () => {
  for (const mode of ['single', 'selected', 'all']) {
    const row = { ...installed, latestVersion: '1.3.0', updateAction: npm('demo'), updateStatus: 'outdated' };
    const state = createInitialTuiState({ harnesses: [row], tabFilter: { installed: 'all' } });
    let calls = 0;
    let result;
    const core = {
      getActiveItem: () => row, render() {},
      async runInModal(_title, fn) {
        await Promise.resolve();
        state.harnesses = [{ ...row, knownBrokenVersions: [broken] }];
        result = await fn(() => {}, new AbortController().signal);
      },
    };
    const ctx = { state, services: { updateHostHarness: async () => { calls++; return { ok: true }; } }, core, actions: {} };
    if (mode === 'selected') createInstallActions(ctx).confirmBatchUpdateInstalled([{ ...row }]);
    else await handleInstalledTabKeypress(ctx, mode === 'all' ? 'U' : 'u', {});
    if (mode !== 'single') await state.confirm.onConfirm();
    assert.equal(calls, 0, mode);
    assert.equal(result.cancelled, true, mode);
  }
});

test('clearing local data withdraws installed commands and pending approvals synchronously', async t => {
  const { pack, save } = setup(t);
  pack.harnesses = [{ id: 'droid', defaultInstall: npm('withdrawn-cli'), knownBrokenVersions: [broken] }];
  save();
  const row = { ...getEffectiveCatalog().find(h => h.id === 'droid'), installed: true, installedVersion: '1.2.0',
    packageManager: 'native' };
  row.defaultInstall = resolveInstallAction(row);
  row.updateAction = resolveUpdateAction(row);
  assert.equal(row.updateAction.args.at(-1), 'withdrawn-cli');
  const state = { harnesses: [row] };
  const menu = buildGatedUpdateMenuAction({ item: { ...row }, state, run: () => assert.fail('withdrawn') });
  menu.run();
  const approval = state.confirm;
  const core = { setNotice() {}, render() {}, rebuildDiscoverCatalog() {} };
  const settings = createSettingsActions({ state, core, services: {}, actions: {} });
  await settings.getSettingsCallbacks().onClearLocalData();
  assert.equal(getActiveKnowledge().source, 'bundled');
  assert.equal(row.updateAction.cmd, null);
  assert.equal(row.knownBrokenVersions, undefined);
  approval.onConfirm();
  assert.match(state.statusMessage, /target changed/);
});

test('an older download cannot win a concurrent refresh, even when it finishes first', async t => {
  const { pack, env } = setup(t);
  delete env.HM_KNOWLEDGE_URL;
  const opts = { env: { ...env, HM_OFFLINE: '0' }, force: true };
  const response = name => new Response(JSON.stringify({ ...pack, harnesses: [{ id: 'codex', npmPackages: [name] }] }));
  let release, started;
  const pending = new Promise(resolve => { release = resolve; });
  const requested = new Promise(resolve => { started = resolve; });
  const first = refreshRemoteKnowledge({ ...opts, fetchFn: () => { started(); return pending; } });
  await requested;
  let finish;
  const secondBody = new Promise(resolve => { finish = resolve; });
  const second = refreshRemoteKnowledge({ ...opts, fetchFn: () => secondBody });
  release(response('old-cli'));
  assert.equal((await first).ok, false);
  finish(response('new-cli'));
  assert.equal((await second).ok, true);
  assert.equal(getActiveKnowledge().resolved.harnesses[0].npmPackages[0], 'new-cli');
});

test('versions-only refresh changes uninstalled sources, preserves pending WSL scans and defers Doctor', async t => {
  const { save } = setup(t);
  save();
  const row = { ...getEffectiveCatalog().find(h => h.id === 'codex'), installed: false, npmPackage: '@openai/codex' };
  const state = { harnesses: [row], wslScans: new Map() };
  const resolved = { harnesses: [{ id: 'codex', npmPackages: ['demo-cli'] }], doctor: { limits: [{ metric: 'instructionLines', warnThreshold: 1 }] } };
  let workerRuns = 0;
  const inventory = { cachedFsDoctor: { items: [{ kind: 'config-syntax', key: 'config' }] }, doctorFsReady: true,
    recomputeDoctorDiagnostics() {}, runOffThreadDoctorForRefresh() { workerRuns++; } };
  const sync = () => controller.syncKnowledge({}, true, undefined, true);
  const services = { refreshRemoteKnowledge: async () => ({ ok: true, resolved }),
    async scanWslDistro() { await sync(); return { harnesses: [] }; } };
  const controller = new RefreshController({ lifecycle: {}, state, services, screen: { render() {} }, env: { HM_OFFLINE: '0' },
    settings: { rebuildDiscoverCatalog() {} }, inventory });
  controller.catalogTracker.next();
  await sync();
  assert.equal(row.latestSource.pkg, 'demo-cli');
  assert.equal(row.npmPackage, 'demo-cli');
  const generation = state.knowledgeGeneration;
  await controller.scanRunningDistros([{ name: 'Demo' }], undefined, () => true);
  assert.equal(state.knowledgeGeneration, generation);
  assert.ok(state.wslScans.has('Demo'));
  assert.equal(workerRuns, 0);
  assert.equal(inventory.doctorFsReady, true);
  assert.equal(inventory.cachedFsDoctor.knowledgeStale, true);
  assert.equal(inventory.cachedFsDoctor.items[0].key, 'config');
});

test('Linux and WSL use npm without Homebrew and honor a resolved Homebrew executable', () => {
  const h = { installLinux: { cmd: 'brew', args: ['install', 'demo'] }, defaultInstall: npm('demo') };
  for (const platform of ['linux', 'wsl']) {
    assert.equal(resolveInstallAction(h, { platform, brewCmd: null }).cmd, 'npm');
    assert.equal(resolveInstallAction(h, { platform, brewCmd: '/opt/bin/brew' }).cmd, '/opt/bin/brew');
  }
});

test('desktop association overrides support reassignment and removal', async t => {
  const { pack, save } = setup(t);
  for (const harnessId of ['claude', null]) {
    pack.desktopApps = [{ id: 'codex-desktop', harnessId }];
    save();
    assert.equal(getEffectiveDesktopCatalog().find(h => h.id === 'codex-desktop').harnessId, harnessId);
    await Promise.resolve();
  }
});

test('a custom Windows default survives selection and withdrawal of a Unix installer', async t => {
  const { pack, save } = setup(t);
  pack.harnesses = [{ id: 'droid', installUnix: npm('withdrawn-cli') }];
  save();
  const local = { cmd: 'winget', args: ['install', '--id', 'Vendor.App', '-e'] };
  const raw = { id: 'droid', name: 'Named', defaultInstall: local };
  const h = getEffectiveCatalog([raw]).find(row => row.id === 'droid');
  const row = { ...h, installed: true, packageManager: 'native', defaultInstall: resolveInstallAction(h, { platform: 'darwin' }) };
  row.updateAction = resolveUpdateAction(row);
  assert.equal(row.updateAction.args.at(-1), 'withdrawn-cli');
  assert.doesNotMatch(JSON.stringify(row), /Vendor\.App/);
  const state = { harnesses: [row] };
  const menu = buildGatedUpdateMenuAction({ item: { ...row }, state, run: () => assert.fail('withdrawn') });
  await Promise.resolve();
  pack.harnesses = [];
  save();
  const discover = platform => buildDiscoverCatalog({ harnesses: [{ ...row, installed: false }] }, { registry: {}, platform, hostProbes: false })[0];
  assert.deepEqual(discover('win32').defaultInstall, local);
  assert.doesNotMatch(JSON.stringify(discover('darwin').defaultInstall), /withdrawn-cli/);
  const services = { refreshRemoteKnowledge: async () => ({ ok: true, resolved: getActiveKnowledge().resolved }) };
  const controller = new RefreshController({ lifecycle: {}, state, services, screen: { render() {} }, env: { HM_OFFLINE: '0' },
    settings: { rebuildDiscoverCatalog() {} }, inventory: { recomputeDoctorDiagnostics() {} } });
  controller.catalogTracker.next();
  await controller.syncKnowledge({}, true);
  assert.equal(row.updateAction.requiresRescan, true);
  assert.doesNotMatch(JSON.stringify(row.defaultInstall), /withdrawn-cli/);
  menu.run();
  assert.match(state.statusMessage, /target changed/);
});

test('superseded version refreshes cannot overwrite a warning for the replacement repository', async t => {
  const { save } = setup(t);
  save();
  const goose = getEffectiveCatalog().find(h => h.id === 'goose');
  const row = { ...goose, installed: true, installedVersion: '1.0.0', updateAction: { cmd: 'goose', args: ['update'] } };
  const state = createInitialTuiState({ harnesses: [row] });
  let release, started, oldSignal;
  const wait = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  let n = 0;
  const services = {
    loadConfig: () => ({}), checkUtilityLatestVersions() {}, checkSelfUpdate: async () => ({}),
    refreshRemoteRegistry: async () => ({}),
    refreshRemoteKnowledge: async () => ({ ok: true, resolved: { harnesses: ++n === 1 ? [] : [{
      id: 'goose', githubRepo: 'vendor/new', knownBrokenVersions: [{ version: '2.0.0', reason: 'Regression' }],
    }] } }),
    async checkLatestVersions([target], { signal }) {
      if (target.latestSource.repo === 'vendor/new') target.latestVersion = '2.0.0';
      else {
        oldSignal = signal;
        started();
        await wait;
        target.latestVersion = '1.5.0';
      }
    },
  };
  const inventory = { needsWindowsCoordWarmup: () => false, readInventoryWipeMarker() {},
    recomputeDoctorDiagnostics() {}, persistInventoryCache() {} };
  const controller = new RefreshController({ lifecycle: {}, state, services, inventory, env: { HM_OFFLINE: '0' },
    screen: { render() {}, beginBusy() {}, endBusy() {} }, settings: { rebuildDiscoverCatalog() {} },
    notices: { setNotice(level, message) { assert.notEqual(level, 'error', message); } } });
  const first = controller.refreshVersionsOnly();
  await ready;
  await controller.refreshVersionsOnly();
  release();
  await first;
  assert.equal(oldSignal.aborted, true);
  assert.equal(state.harnesses[0].latestVersion, '2.0.0');
  assert.match(brokenWarnings(state.harnesses[0])[0], /2\.0\.0.*Regression/);
});

test('round 3: concurrent Discover refresh preserves versions for unchanged sources and requires new warnings', async t => {
  const { pack, save } = setup(t);
  const patch = { id: 'goose', githubRepo: 'vendor/current' };
  pack.harnesses = [patch];
  save();
  const goose = getEffectiveCatalog().find(h => h.id === 'goose');
  const rule = { version: '2.0.0', reason: 'New warning' };
  for (const mode of ['identical', 'new rule', 'new source', 'replaced', 'aborted']) {
    const row = { ...goose, defaultInstall: resolveInstallAction(goose), installed: true, installedVersion: '1.0.0', latestVersion: '1.5.0', updateAction: { cmd: 'goose' } };
    const state = { harnesses: [row] };
    const next = mode === 'identical' ? patch : { ...patch, knownBrokenVersions: [rule] };
    if (mode === 'new source') next.githubRepo = 'vendor/other';
    const services = { refreshRemoteKnowledge: async () => ({ ok: true, resolved: { harnesses: [next] } }) };
    const controller = new RefreshController({ lifecycle: {}, state, services, screen: { render() {} }, env: { HM_OFFLINE: '0' },
      settings: { rebuildDiscoverCatalog() {} }, inventory: { recomputeDoctorDiagnostics() {} } });
    controller.catalogTracker.next();
    const ac = new AbortController();
    const menu = buildGatedUpdateMenuAction({ item: { ...row }, state, run: () => assert.fail('unconfirmed') });
    await controller.checkHostVersions(async ([pending]) => {
      await controller.syncKnowledge({}, true);
      if (mode === 'replaced') state.harnesses = [{ ...row }];
      if (mode === 'aborted') ac.abort();
      pending.latestVersion = '2.0.0';
    }, { signal: ac.signal });
    if (mode === 'new source') assert.equal(row.latestVersion, null);
    else if (mode === 'replaced' || mode === 'aborted') assert.equal(row.latestVersion, '1.5.0');
    else assert.equal(row.latestVersion, '2.0.0', mode);
    if (mode === 'new rule') {
      menu.run();
      assert.match(state.confirm.lines[0], /2\.0\.0.*New warning/);
    }
  }
});

test('every updater rechecks approval after asynchronous offline checks, including TLS retries', async () => {
  for (const fn of [updateHostHarness, installDiscoverHarness, updateWslHarness, repairHostHarness, fixHarnessArch]) {
    const action = npm('withdrawn-cli');
    const h = { ...installed, updateAction: action, defaultInstall: action, repairAction: action,
      fixArchAction: action, distro: 'Demo', updateLabel: 'demo update' };
    let changed = false;
    const pending = fn(h, () => {}, { offline: false, cancelIfChanged: () => changed,
      runCommand: () => assert.fail(fn.name) });
    changed = true;
    assert.equal((await pending).cancelled, true, fn.name);
  }
  let attempts = 0;
  const res = await updateHostHarness({ ...installed, updateAction: { cmd: 'uv', args: ['self', 'update'] } },
    () => {}, { offline: false, env: {}, cancelIfChanged: () => attempts > 0, runCommand: async () => {
      attempts++;
      return { ok: false, error: 'invalid peer certificate: UnknownIssuer' };
    } });
  assert.equal(attempts, 1);
  assert.equal(res.cancelled, true);
});

test('WSL cache checks old package permissions offline and when a remote refresh fails', async t => {
  const { cacheDir, save } = setup(t);
  save();
  const stale = { ...installed, knowledgeOverride: true, npmPackages: ['withdrawn-cli'], updateOwner: 'pnpm',
    updateLabel: 'pnpm add -g withdrawn-cli@latest', distro: 'Demo' };
  const file = path.join(cacheDir, 'wsl-cache.json');
  fs.writeFileSync(file, JSON.stringify({ Demo: { scanned: true, harnesses: [stale] } }), { mode: 0o600 });
  assert.equal(loadWslCache(file).Demo.harnesses[0].updateLabel, null);
  const state = { harnesses: [], wslScans: new Map([['Demo', { cached: true, harnesses: [stale] }]]) };
  const services = { refreshRemoteKnowledge: async () => ({ ok: false }) };
  const controller = new RefreshController({ lifecycle: {}, state, services, screen: { render() {} }, env: { HM_OFFLINE: '0' },
    settings: { rebuildDiscoverCatalog() {} }, inventory: { recomputeDoctorDiagnostics() {} } });
  controller.catalogTracker.next();
  await controller.syncKnowledge({}, true);
  assert.equal(stale.updateLabel, null);
});

test('Unix fallback survives unavailable platform Homebrew commands', t => {
  const { pack, save } = setup(t);
  const brew = { cmd: 'brew', args: ['install', 'demo'] };
  pack.harnesses = [{ id: 'codex', installMac: brew, installLinux: brew, installUnix: npm('unix-cli') }];
  save();
  const row = getEffectiveCatalog().find(h => h.id === 'codex');
  for (const platform of ['linux', 'wsl', 'darwin']) {
    assert.equal(resolveInstallAction(row, { platform, brewCmd: null }).args.at(-1), 'unix-cli');
    assert.equal(resolveInstallAction(row, { platform, brewCmd: 'brew' }).cmd, 'brew');
  }
});

test('live Doctor advisory versions replace cached findings and preserve unrelated errors', () => {
  const advisories = [{ id: 'old', harnessId: 'codex', versionRange, title: 'Broken', remediation: 'Upgrade' }];
  const diagnose = h => computeInMemoryDoctorDiagnostics({ harnesses: [h], advisories, pinnedSkillOverrides: {} });
  const cached = diagnose(installed);
  cached.items.push({ key: 'config', kind: 'config-syntax', severity: 'error', title: 'Syntax' });
  assert.ok(cached.items.some(i => i.kind === 'knowledge-advisory'));
  const merged = mergeDoctorDiagnostics(diagnose({ ...installed, installedVersion: '2.0.0' }), cached);
  assert.ok(!merged.items.some(i => i.kind === 'knowledge-advisory'));
  assert.ok(merged.items.some(i => i.key === 'config'));
});

test('deprecated TOML keys include tables and implicit parents but exclude literal dots', t => {
  const { pack, save } = setup(t);
  pack.doctor.deprecatedConfigKeys = [{ id: 'old', harnessId: 'codex', keyPath: 'provider.old' }];
  save();
  const check = raw => deprecatedKeys(raw, 'toml', { harness: 'codex' }).length;
  assert.equal(check('[provider.old]\nx = 1'), 1);
  assert.equal(check('provider.old.x = 1'), 1);
  assert.equal(check('["provider.old"]\nx = 1'), 0);
});

test('Node.js stops before the first or second manager command when approval expires', async () => {
  const row = { id: 'util-node', kind: 'utility', name: 'Node.js', installed: true, nodeRuntime: { managerId: 'fnm' },
    updateAction: { cmd: 'fnm', upgradeSteps: [
      { cmd: 'fnm', args: ['install', '--lts'] }, { cmd: 'fnm', args: ['default', 'lts-latest'] },
    ] } };
  for (const max of [0, 1]) {
    let changed = false, calls = 0;
    const pending = updateHostHarness(row, () => {}, { offline: false, platform: 'linux', cancelIfChanged: () => changed,
      runCommand: async () => { calls++; changed = true; return { ok: true }; } });
    if (max === 0) changed = true;
    assert.equal((await pending).cancelled, true);
    assert.equal(calls, max);
  }
});

test('compatible custom defaults take priority over inherited Unix actions', t => {
  const { pack, save } = setup(t);
  pack.harnesses = [{ id: 'droid', installUnix: npm('unix-cli') }];
  save();
  const row = getEffectiveCatalog([{ id: 'droid', name: 'Custom', defaultInstall: npm('local-cli') }]).find(h => h.id === 'droid');
  for (const platform of ['linux', 'darwin', 'wsl', 'win32']) {
    const defaultInstall = resolveInstallAction(row, { platform });
    assert.equal(defaultInstall.args.at(-1), 'local-cli');
    assert.equal(resolveUpdateAction({ ...row, defaultInstall, packageManager: 'native' }).args.at(-1), 'local-cli');
  }
});

test('saving a second WSL distribution keeps commands valid under the same package rules', t => {
  const { pack, cacheDir, save } = setup(t);
  pack.harnesses = [{ id: 'codex', npmPackages: ['demo-cli'] }];
  save();
  const file = path.join(cacheDir, 'wsl-cache.json');
  const row = { ...getEffectiveCatalog().find(h => h.id === 'codex'), installed: true,
    updateOwner: 'pnpm', updateLabel: 'pnpm add -g demo-cli@latest' };
  saveWslDistroCache('First', { scanned: true, harnesses: [row] }, file);
  saveWslDistroCache('Second', { scanned: true, harnesses: [] }, file);
  const cache = loadWslCache(file);
  assert.equal(cache.First.harnesses[0].updateLabel, row.updateLabel);
  assert.ok(cache.Second.scanned);
});

test('round 3: explicit custom Homebrew paths survive a different detected installation or no detection', t => {
  const { pack, save } = setup(t);
  pack.harnesses = [{ id: 'droid', installUnix: npm('unix-cli') }];
  save();
  const configured = { cmd: '/usr/local/bin/brew', args: ['install', 'demo'], label: '/usr/local/bin/brew install demo' };
  const row = getEffectiveCatalog([{ id: 'droid', name: 'Custom', defaultInstall: configured }]).find(h => h.id === 'droid');
  for (const brewCmd of ['/opt/homebrew/bin/brew', null]) {
    const defaultInstall = resolveInstallAction(row, { platform: 'darwin', brewCmd });
    assert.deepEqual(defaultInstall, configured);
    assert.deepEqual(resolveUpdateAction({ ...row, defaultInstall, packageManager: 'native' }), configured);
  }
});

test('architecture reinstalls show proposed warnings and recheck them before dispatch', async () => {
  const row = { ...installed, installedVersion: '1.0.0', latestVersion: '1.3.0',
    fixArchAction: { ...npm('demo'), available: true, label: 'install demo' } };
  const state = { harnesses: [row] };
  let runs = 0;
  const core = { render() {}, runInModal: () => runs++ };
  const actions = createDoctorFixActions({ state, services: {}, core, actions: {} });
  actions.confirmFixArch(row);
  row.knownBrokenVersions = [broken];
  await state.confirm.onConfirm();
  assert.equal(runs, 0);
  actions.confirmFixArch(row);
  assert.match(stripAnsi(state.confirm.lines.join(' ')), /1.3.0.*Missing files/);
  await state.confirm.onConfirm();
  assert.equal(runs, 1);
});

test('host inventory retries a superseded scan while the request remains current', async () => {
  const state = createInitialTuiState({});
  let scans = 0;
  const controller = new RefreshController({
    state, services: {
      scanHostHarnesses: async opts => {
        assert.equal(opts.bypassVersionCache, true);
        if (++scans === 1) state.knowledgeGeneration = 1;
        return { harnesses: [{ ...installed, name: 'Scan ' + scans }] };
      },
      listWslDistros: () => ({}), scanInstalledUtilitiesAsync: () => [],
    },
    settings: { rebuildDiscoverCatalog() {} }, screen: { render() {} },
    inventory: { inventoryLive: {}, refreshInventoryStale() {}, recomputeDoctorDiagnostics() {} },
  });
  const rows = await controller.streamHostInventory({ isRefreshCurrent: () => true, bypassCaches: true, refreshCfg: {} });
  assert.equal(rows[0].name, 'Scan 2');
  assert.equal(scans, 2);
});

test('version cache failures follow the current inventory only', async () => {
  const state = { harnesses: [{ ...installed }] };
  const controller = new RefreshController({ state });
  const fail = rows => Object.defineProperty(rows, 'versionCachePersisted', { value: false, configurable: true });
  await controller.checkHostVersions(fail, {});
  assert.equal(state.harnesses.versionCachePersisted, false);
  assert.equal(Object.keys(state.harnesses).includes('versionCachePersisted'), false);
  await controller.checkHostVersions(rows => { fail(rows); state.harnesses = []; }, {});
  assert.equal(state.harnesses.versionCachePersisted, undefined);
});

test('a second WSL cache save cannot retain a withdrawn warning on a previously unmarked row', async t => {
  const { pack, cacheDir, save } = setup(t);
  const file = path.join(cacheDir, 'wsl-cache.json');
  saveWslDistroCache('First', { scanned: true, harnesses: [{ ...installed, distro: 'First' }] }, file);
  await Promise.resolve();
  pack.harnesses = [{ id: 'codex', knownBrokenVersions: [broken] }];
  save();
  saveWslDistroCache('Second', { scanned: true, harnesses: [] }, file);
  assert.equal(brokenWarnings(loadWslCache(file).First.harnesses[0]).length, 1);
  await Promise.resolve();
  pack.harnesses = [];
  save();
  assert.deepEqual(brokenWarnings(loadWslCache(file).First.harnesses[0]), []);
});

test('deprecated keys ignore TOML nested arrays and YAML quoted text but include multiline mappings', t => {
  const { pack, save } = setup(t);
  pack.doctor.deprecatedConfigKeys = [{ id: 'old', harnessId: 'codex', keyPath: 'provider.old' }];
  save();
  const check = (fmt, raw) => deprecatedKeys(raw, fmt, { harness: 'codex' }).length;
  assert.equal(check('toml', 'matrix = [\n  ["provider"]\n]\nold = 1'), 0);
  assert.equal(check('toml', 'matrix = [\n  ["provider"]\n]\n[provider]\nold = 1'), 1);
  assert.equal(check('yaml', 'provider: "start\n  old: 1\n  end"'), 0);
  assert.equal(check('yaml', 'provider: { other: 2,\n  old: 1 }\nnext: 3'), 1);
  assert.equal(check('yaml', 'provider: {old: 1}\n...'), 1);
  assert.equal(check('yaml', '---\nprovider: {\n  old: 1\n}\n...\n---\nother: 2'), 1);
  assert.equal(check('yaml', 'provider: {old: 1, label:\n  ...\n}'), 1);
  assert.equal(check('yaml', 'provider: {old: 1}\n... # end'), 1);
  assert.equal(check('yaml', 'provider: |\n  old: 1'), 0);
});

test('indented YAML marker text can supply a scalar without starting another document', () => {
  for (const value of ['...', '---']) {
    assert.equal(validateYamlSyntax('a:\n  ' + value + '\nb: 1').valid, true);
    assert.equal(validateYamlSyntax('a:\n  ' + value + '\n  bad: 1').valid, false);
    assert.equal(validateYamlSyntax('a:\n  ' + value + ' # end\n  more').valid, false);
    assert.equal(validateYamlSyntax('a:\n  ' + value + '\n  more').valid, true);
    assert.equal(validateYamlSyntax('a: {}\n  ' + value).valid, false);
  }
});

test('appxFamilyName overrides the built-in publisher filter and selects the matching Windows package', async t => {
  const { pack, save } = setup(t);
  const id = 'claude-desktop';
  const base = DESKTOP_CATALOG.find(entry => entry.id === id);
  const original = base.appxFamilyName;
  const name = 'Example.Desktop';
  const family = name + '_123456789abcd';
  pack.desktopApps = [{
    id, appxNames: [name], appxFamilyName: name + '_aaaaaaaaaaaaa',
    versionOverrides: [
      { requiresCapabilities: ['desktop.signatures.v1'], patch: { appxFamilyName: family } },
      { hmVersion: { min: '999.0.0' }, patch: { appxFamilyName: name + '_bbbbbbbbbbbbb' } },
    ],
  }];
  save();
  const [app] = getEffectiveDesktopCatalog({ platform: 'win32' }, [base]);
  assert.equal(app.appxFamilyName, family);
  assert.equal(base.appxFamilyName, original);
  assert.deepEqual(app.appxNames, [...base.appxNames, name]);
  const pkg = { Name: name, Architecture: 'X64', Version: '1.0.0.0', AppId: 'App', InstallLocation: 'C:\\Apps' };
  const wrong = { ...pkg, PackageFamilyName: name + '_zzzzzzzzzzzzz' };
  const right = { ...pkg, PackageFamilyName: family.toLowerCase() };
  const scan = appx => scanDesktopApps({
    platform: 'win32', hostArch: 'x64', catalog: [app], cliCompanions: false, env: {},
    fs: { existsSync: () => false },
    resolveWindowsCommand: () => ({ path: path.resolve('mock-pwsh'), isBatch: false }),
    execCapture: async () => ({ code: 0, stdout: JSON.stringify({ appxOk: true, appx, exeVersions: {} }) }),
  });
  assert.equal((await scan([wrong])).installed.length, 0);
  const { installed } = await scan([right, wrong]);
  assert.equal(installed[0].launchAction.aumid, right.PackageFamilyName + '!App');
});

test('family pins preserve non-Windows signatures and apply without a version override', t => {
  const { pack, save } = setup(t);
  const appxFamilyName = 'Example.App_123456789abcd';
  pack.desktopApps = [{ id: 'codex-desktop', appxFamilyName, macAppNames: ['Example.app'], processNames: ['example'] }];
  save();
  for (const opts of [{ platform: 'darwin' }, { platform: 'linux' }, { platform: 'linux', isWsl: true }]) {
    const entry = getEffectiveDesktopCatalog(opts).find(app => app.id === 'codex-desktop');
    assert.equal(entry.appxFamilyName, appxFamilyName);
    assert.ok(entry.macAppNames.includes('Example.app'));
    assert.ok(entry.processNames.includes('example'));
  }
});

test('reject unsafe MSIX family names in base data and inactive patches', t => {
  const { pack } = setup(t);
  for (const appxFamilyName of [null, 1, [], '', '*', 'Demo', 'Demo_short', 'Demo_123456789abcd!',
    'Demo_123456789abcd\n', '../Demo_123456789abcd', 'A'.repeat(51) + '_123456789abcd']) {
    pack.desktopApps = [{ id: 'demo', appxFamilyName }];
    assert.equal(validateKnowledgePack(pack), null);
    pack.desktopApps = [{ id: 'demo', versionOverrides: [
      { requiresCapabilities: ['future.v2'], patch: { appxFamilyName } },
    ] }];
    assert.equal(validateKnowledgePack(pack), null);
  }
});

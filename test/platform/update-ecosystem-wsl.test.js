// #632: `hm update` for utilities, language servers, and desktop apps through their owning package
// manager; pipx vs `uv tool` ownership for aider; droid's latest-version source; one install-spec
// resolver for the scanner and Discover; WSL updates through the owning manager.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HARNESS_CATALOG } from '../../src/catalog.js';
import { classifyInstall, resolveBinaryOwnerUpdate, resolveInstallAction, resolveUpdateAction } from '../../src/scanner.js';
import { buildDiscoverCatalog } from '../../src/discover.js';
import { classifyInstallActionPlatform, resolveHarnessInstallSpec } from '../../src/install-spec.js';
import {
  detectPythonToolOwner,
  detectPythonToolOwnerFromPath,
  getPipxHomeCandidates,
  getUvToolDirCandidates,
  sanitizePythonPkgName,
} from '../../src/python-tool-owner.js';
import {
  buildAppUpdateTarget,
  buildLspUpdateTarget,
  caskFromInstallAction,
  findRegistryAppEntry,
  homebrewFormulaForBinary,
  parseBrewOutdated,
  wingetIdFromInstallAction,
} from '../../src/update-targets.js';
import { parseUpdateTargetId, updateTargetAliases } from '../../src/update-target-id.js';
import { isAutoUpdatable, isManualUpdate, matchExtraUpdateTargets } from '../../src/update-target-scan.js';
import { buildWslUpdate, classifyWslInstall, shQuote } from '../../src/wsl-update.js';
import { buildWslProbeScript, loadWslCache, parseWslProbeOutput } from '../../src/wsl.js';
import { checkLatestVersions } from '../../src/versions.js';
import { updateWslHarness } from '../../src/updater.js';
import { createActionMenuController } from '../../src/tui/action-menu.js';
import { createInitialTuiState } from '../../src/tui.js';
import { scanEcosystemAsync } from '../../src/ecosystem.js';
import { loadBundledRegistry } from '../../src/registry.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const harness = (id) => HARNESS_CATALOG.find((h) => h.id === id);

/** Fake fs: `files` are regular files, `dirs` directories, `links` map a path to its realpath. */
function fakeFs({ files = [], dirs = [], links = {} } = {}) {
  const fileSet = new Set(files);
  const dirSet = new Set(dirs);
  return {
    statSync(p) {
      if (fileSet.has(p)) return { isFile: () => true, isDirectory: () => false };
      if (dirSet.has(p)) return { isFile: () => false, isDirectory: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    realpathSync(p) {
      return Object.hasOwn(links, p) ? links[p] : p;
    },
    existsSync: (p) => fileSet.has(p) || dirSet.has(p),
    lstatSync() {
      throw new Error('ENOENT');
    },
    readFileSync() {
      throw new Error('ENOENT');
    },
  };
}

// ── 1. pipx vs uv ownership (aider) ─────────────────────────────────────────────────────────

test('#632 pipx-installed aider (symlink into a pipx venv) updates with `pipx upgrade`', () => {
  const bin = '/home/dev/.local/bin/aider';
  const fsOps = fakeFs({ links: { [bin]: '/home/dev/.local/share/pipx/venvs/aider-chat/bin/aider' } });
  const meta = classifyInstall({ path: bin }, harness('aider'), new Map(), [], { platform: 'linux', homeDir: '/home/dev', fs: fsOps });
  assert.equal(meta.packageManager, 'pipx');
  assert.equal(meta.packageName, 'aider-chat');
  const act = resolveUpdateAction({ ...harness('aider'), ...meta });
  assert.deepEqual([act.cmd, act.args], ['pipx', ['upgrade', 'aider-chat']]);
  assert.equal(act.label, 'pipx upgrade aider-chat');
});

test('#632 uv-installed aider still updates with `uv tool upgrade`', () => {
  const bin = '/home/dev/.local/bin/aider';
  const fsOps = fakeFs({ links: { [bin]: '/home/dev/.local/share/uv/tools/aider-chat/bin/aider' } });
  const meta = classifyInstall({ path: bin }, harness('aider'), new Map(), [], { platform: 'linux', homeDir: '/home/dev', fs: fsOps });
  assert.equal(meta.packageManager, 'uv');
  const act = resolveUpdateAction({ ...harness('aider'), ...meta });
  assert.deepEqual([act.cmd, act.args], ['uv', ['tool', 'upgrade', 'aider-chat']]);
});

test('#632 Windows aider (copied launcher) is owned by the manager whose receipt exists', () => {
  const home = 'C:\\Users\\dev';
  const bin = `${home}\\.local\\bin\\aider.exe`;
  const env = { LOCALAPPDATA: `${home}\\AppData\\Local`, APPDATA: `${home}\\AppData\\Roaming` };
  const pipxHome = `${home}\\AppData\\Local\\pipx\\pipx`;
  const pipxFs = fakeFs({ dirs: [pipxHome], files: [`${pipxHome}\\venvs\\aider-chat\\pipx_metadata.json`] });
  const pipxMeta = classifyInstall({ path: bin }, harness('aider'), new Map(), [], { platform: 'win32', homeDir: home, env, fs: pipxFs });
  assert.equal(pipxMeta.packageManager, 'pipx');

  const uvFs = fakeFs({ files: [`${home}\\AppData\\Roaming\\uv\\data\\tools\\aider-chat\\uv-receipt.toml`] });
  const uvMeta = classifyInstall({ path: bin }, harness('aider'), new Map(), [], { platform: 'win32', homeDir: home, env, fs: uvFs });
  assert.equal(uvMeta.packageManager, 'uv');
});

test('#632 aider with both receipts, or neither, is never handed to `uv tool upgrade`', () => {
  const home = 'C:\\Users\\dev';
  const winBin = `${home}\\.local\\bin\\aider.exe`;
  const env = { LOCALAPPDATA: `${home}\\AppData\\Local`, APPDATA: `${home}\\AppData\\Roaming` };
  const both = fakeFs({
    dirs: [`${home}\\.local\\pipx`],
    files: [`${home}\\.local\\pipx\\venvs\\aider-chat\\pipx_metadata.json`, `${home}\\AppData\\Roaming\\uv\\data\\tools\\aider-chat\\uv-receipt.toml`],
  });
  const amb = classifyInstall({ path: winBin }, harness('aider'), new Map(), [], { platform: 'win32', homeDir: home, env, fs: both });
  assert.equal(amb.pythonToolAmbiguous, true);
  const ambAct = resolveUpdateAction({ ...harness('aider'), ...amb });
  assert.equal(ambAct.cmd, null);
  assert.match(ambAct.note, /pipx and `uv tool`/);

  // On POSIX both managers symlink, so a receipt never claims a regular file (pip --user, a plain venv).
  const bin = '/home/dev/.local/bin/aider';
  const posixReceipt = fakeFs({ files: ['/home/dev/.local/pipx/venvs/aider-chat/pipx_metadata.json'] });
  const plain = classifyInstall({ path: bin }, harness('aider'), new Map(), [], { platform: 'linux', homeDir: '/home/dev', env: {}, fs: posixReceipt });
  assert.notEqual(plain.packageManager, 'pipx');
  assert.equal(resolveUpdateAction({ ...harness('aider'), ...plain }).cmd, null);

  // pip --user also writes ~/.local/bin/aider: no receipt, so no manager-specific command.
  const none = classifyInstall({ path: bin }, harness('aider'), new Map(), [], { platform: 'linux', homeDir: '/home/dev', env: {}, fs: fakeFs() });
  assert.notEqual(none.packageManager, 'uv');
  const noneAct = resolveUpdateAction({ ...harness('aider'), ...none });
  assert.equal(noneAct.cmd, null);
});

test('#632 python tool owner helpers honor env overrides and reject unsafe names', () => {
  assert.equal(sanitizePythonPkgName('aider-chat'), 'aider-chat');
  for (const bad of ['', '../x', 'a b', 'x;rm', '-rf', 'x/']) assert.equal(sanitizePythonPkgName(bad), null, bad);
  assert.deepEqual(detectPythonToolOwnerFromPath('/opt/pipx/venvs/black/bin/black'), { manager: 'pipx', packageName: 'black' });
  assert.deepEqual(detectPythonToolOwnerFromPath('C:\\Users\\dev\\AppData\\Roaming\\uv\\data\\tools\\ruff\\Scripts\\ruff.exe'), {
    manager: 'uv',
    packageName: 'ruff',
  });
  assert.equal(detectPythonToolOwnerFromPath('/home/dev/.local/bin/aider'), null);
  assert.ok(getPipxHomeCandidates({ platform: 'linux', env: { PIPX_HOME: '/srv/pipx' }, home: '/h' })[0] === '/srv/pipx');
  assert.ok(getPipxHomeCandidates({ platform: 'darwin', env: {}, home: '/Users/d' }).includes('/Users/d/Library/Application Support/pipx'));
  assert.ok(getUvToolDirCandidates({ platform: 'linux', env: { XDG_DATA_HOME: '/x' }, home: '/h' }).includes('/x/uv/tools'));
  assert.equal(getUvToolDirCandidates({ platform: 'linux', env: { UV_TOOL_DIR: '/t' }, home: '/h' })[0], '/t');
  // A relative XDG_DATA_HOME is ignored, as the XDG spec requires.
  assert.ok(getUvToolDirCandidates({ platform: 'linux', env: { XDG_DATA_HOME: 'rel' }, home: '/h' }).includes('/h/.local/share/uv/tools'));
  const custom = fakeFs({ files: ['D:\\pipx\\venvs\\aider-chat\\pipx_metadata.json'] });
  assert.equal(detectPythonToolOwner({ pypiPackage: 'aider-chat', platform: 'win32', env: { PIPX_HOME: 'D:\\pipx' }, home: 'C:\\h', fs: custom })?.manager, 'pipx');
  assert.equal(detectPythonToolOwner({ pypiPackage: '../evil', platform: 'win32', env: {}, home: 'C:\\h', fs: custom }), null);
  // POSIX never trusts receipts.
  const posix = fakeFs({ files: ['/srv/pipx/venvs/aider-chat/pipx_metadata.json'] });
  assert.equal(detectPythonToolOwner({ pypiPackage: 'aider-chat', platform: 'linux', env: { PIPX_HOME: '/srv/pipx' }, home: '/h', fs: posix }), null);
});

// ── 2. droid ────────────────────────────────────────────────────────────────────────────────

test('#632 droid has a working latest-version source and reports outdated', async () => {
  const droid = harness('droid');
  assert.deepEqual(droid.latestSource, { type: 'npm', pkg: '@factory/cli' });
  const urls = [];
  const item = { ...droid, installed: true, installedVersion: '1.0.0' };
  await checkLatestVersions([item], {
    force: true,
    includeStars: false,
    cacheDir: fs.mkdtempSync(path.join(os.tmpdir(), 'hm-632-ver-')),
    offline: false,
    fetchJson: async (url) => (urls.push(url), { version: '1.33.0' }),
  });
  assert.ok(urls.some((u) => decodeURIComponent(u).includes('registry.npmjs.org/@factory/cli/latest')), urls.join(','));
  assert.equal(item.latestVersion, '1.33.0');
  assert.equal(item.updateStatus, 'outdated');
});

test('#632 native droid updates by re-running its official installer; other native installs stay manual', () => {
  const droid = harness('droid');
  const linuxInstall = resolveInstallAction(droid, { platform: 'linux' });
  const act = resolveUpdateAction({ ...droid, source: 'native (~/.local/bin)', packageManager: 'native', defaultInstall: linuxInstall });
  assert.deepEqual([act.cmd, act.args[0]], ['bash', '-lc']);
  assert.match(act.args[1], /app\.factory\.ai\/cli/);
  // Not a native install (e.g. a system copy): no blind reinstall.
  const sys = resolveUpdateAction({ ...droid, source: 'system (/usr/bin)', packageManager: null, defaultInstall: linuxInstall });
  assert.equal(sys.cmd, null);

  // Factory's Windows installer writes %USERPROFILE%\bin\droid.exe.
  const winMeta = classifyInstall({ path: 'C:\\Users\\dev\\bin\\droid.exe' }, droid, new Map(), [], {
    platform: 'win32',
    homeDir: 'C:\\Users\\dev',
    env: {},
    fs: fakeFs(),
  });
  assert.equal(winMeta.packageManager, 'native');
});

// ── 3. One install-spec resolver ────────────────────────────────────────────────────────────

test('#632 scanner and Discover share one install-spec resolver that honors installMac', () => {
  const scannerSrc = fs.readFileSync(path.join(ROOT, 'src', 'scanner', 'update-actions.js'), 'utf8');
  const discoverSrc = fs.readFileSync(path.join(ROOT, 'src', 'discover.js'), 'utf8');
  assert.match(scannerSrc, /resolveHarnessInstallSpec\(harness, opts\)/);
  assert.match(discoverSrc, /resolveHarnessInstallSpec\(h, \{/);
  assert.ok(!/function classifyInstallActionPlatform/.test(discoverSrc), 'Discover must reuse the shared classifier');

  const agy = harness('agy');
  assert.deepEqual(resolveHarnessInstallSpec(agy, { platform: 'darwin' }), agy.installMac);
  assert.deepEqual(resolveHarnessInstallSpec(agy, { platform: 'darwin', brewCmd: '/opt/homebrew/bin/brew' }), {
    ...agy.installMac,
    cmd: '/opt/homebrew/bin/brew',
  });
  // No Homebrew: both fall back to the script installer, never a brew command that cannot run.
  const noBrew = resolveHarnessInstallSpec(agy, { platform: 'darwin', brewCmd: null });
  assert.equal(noBrew.cmd, 'bash');
  assert.deepEqual(resolveInstallAction(agy, { platform: 'darwin', brewCmd: null }), noBrew);
  assert.equal(resolveHarnessInstallSpec(agy, { platform: 'win32' }).cmd, 'winget');
  assert.equal(resolveHarnessInstallSpec({ id: 'x', defaultInstall: { cmd: 'powershell', args: [] } }, { platform: 'linux' }), null);
  assert.equal(classifyInstallActionPlatform({ cmd: 'brew', args: ['install', '--cask', 'x'] }), 'darwin');
  assert.equal(classifyInstallActionPlatform({ cmd: 'C:\\x\\winget.exe' }), 'win32');
  assert.equal(classifyInstallActionPlatform(null), null);
});

test('#632 resolver parity: every built-in harness gets the same installer from scanner and Discover', () => {
  const registry = { ...loadBundledRegistry(), harnesses: [] };
  for (const platform of ['darwin', 'linux']) {
    const state = { harnesses: HARNESS_CATALOG.map((h) => ({ ...h, installed: false })) };
    const rows = buildDiscoverCatalog(state, { platform, isWsl: false, hostProbes: false, registry, includeUnsupportedPlatforms: true });
    const byId = new Map(rows.map((r) => [r.id, r]));
    let compared = 0;
    for (const h of HARNESS_CATALOG) {
      const row = byId.get(h.id);
      if (!row) continue;
      const scanner = resolveInstallAction(h, { platform });
      if (!scanner.cmd) continue;
      assert.deepEqual(row.defaultInstall, scanner, `${h.id} on ${platform}`);
      compared += 1;
    }
    assert.ok(compared >= 10, `compared ${compared} harnesses on ${platform}`);
  }
});

// ── 4. Language servers and desktop apps ────────────────────────────────────────────────────

test('#632 an npm-installed language server updates through its owning npm prefix', { skip: process.platform === 'win32' && 'POSIX npm layout' }, (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-632-lsp-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const prefix = path.join(tmp, 'prefix');
  const pkgDir = path.join(prefix, 'lib', 'node_modules', 'pyright');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.mkdirSync(path.join(prefix, 'bin'));
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'pyright', version: '1.1.0', bin: { 'pyright-langserver': 'langserver.js' } }));
  fs.writeFileSync(path.join(pkgDir, 'langserver.js'), '#!/usr/bin/env node\n', { mode: 0o755 });
  const binPath = path.join(prefix, 'bin', 'pyright-langserver');
  fs.symlinkSync('../lib/node_modules/pyright/langserver.js', binPath);

  const lsp = { id: 'lsp-pyright', name: 'Pyright LSP', command: 'pyright-langserver', path: binPath, version: '1.1.0' };
  const target = buildLspUpdateTarget(lsp, { npmPrefixDirs: [prefix] });
  assert.equal(target.kind, 'lsp');
  assert.equal(target.updateAction.cmd, 'npm');
  assert.ok(target.updateAction.args.includes('pyright@latest'), JSON.stringify(target.updateAction));
  assert.deepEqual(target.latestSource, { type: 'npm', pkg: 'pyright' });
  // A harness self-updater never applies to a server.
  assert.ok(!/claude|codex/.test(target.updateAction.label));
});

test('#632 language servers owned by pipx or uv, or with no binary, get the right action', () => {
  const env = {};
  const pipx = buildLspUpdateTarget(
    { id: 'lsp-basedpyright', name: 'BasedPyright', path: '/home/dev/.local/bin/basedpyright-langserver', version: '1.0.0' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env,
      disableHostDiscoveryRoots: true,
      fs: fakeFs({ links: { '/home/dev/.local/bin/basedpyright-langserver': '/home/dev/.local/share/pipx/venvs/basedpyright/bin/basedpyright-langserver' } }),
    }
  );
  assert.deepEqual([pipx.updateAction.cmd, pipx.updateAction.args], ['pipx', ['upgrade', 'basedpyright']]);
  assert.deepEqual(pipx.latestSource, { type: 'pypi', pkg: 'basedpyright' });

  const broken = buildLspUpdateTarget({ id: 'lsp-x', name: 'X', broken: true });
  assert.equal(broken.updateAction.cmd, null);
  assert.equal(buildLspUpdateTarget(null), null);
});

test('#632 desktop apps update through Homebrew, WinGet, or a user Flatpak; others update themselves', () => {
  const reg = { installMac: { cmd: 'brew', args: ['install', '--cask', 'claude'] }, installWin: { cmd: 'winget', args: ['install', '--id', 'Anthropic.Claude', '-e'] } };
  const app = { id: 'claude-desktop', name: 'Claude Desktop', version: '1.0.0', source: 'Applications' };

  const owned = buildAppUpdateTarget(app, reg, { platform: 'darwin', fs: fakeFs({ dirs: ['/opt/homebrew/Caskroom/claude'] }) });
  assert.deepEqual([owned.updateAction.cmd, owned.updateAction.args], ['/opt/homebrew/bin/brew', ['upgrade', '--cask', 'claude']]);
  const notOwned = buildAppUpdateTarget(app, reg, { platform: 'darwin', fs: fakeFs() });
  assert.equal(notOwned.updateAction.cmd, null);
  assert.match(notOwned.updateAction.label, /Updates itself/);

  const win = buildAppUpdateTarget({ ...app, source: 'LocalAppData' }, reg, { platform: 'win32' });
  assert.deepEqual([win.updateAction.cmd, win.updateAction.args], ['winget', ['upgrade', '--id', 'Anthropic.Claude', '-e']]);
  const store = buildAppUpdateTarget({ ...app, source: 'MSIX Store' }, reg, { platform: 'win32' });
  assert.equal(store.updateAction.cmd, null);

  const userFlatpak = buildAppUpdateTarget(
    { ...app, source: 'Flatpak', installPath: '/home/dev/.local/share/flatpak/exports/share/applications/com.example.App.desktop' },
    null,
    { platform: 'linux', home: '/home/dev' }
  );
  assert.deepEqual(userFlatpak.updateAction.args, ['update', '--user', '-y', '--noninteractive', 'com.example.App']);
  const sysFlatpak = buildAppUpdateTarget(
    { ...app, source: 'Flatpak', installPath: '/var/lib/flatpak/exports/share/applications/com.example.App.desktop' },
    null,
    { platform: 'linux', home: '/home/dev' }
  );
  assert.equal(sysFlatpak.updateAction.cmd, null);
  const snap = buildAppUpdateTarget({ ...app, source: 'Snap', installPath: '/snap/bin/code' }, null, { platform: 'linux', home: '/home/dev' });
  assert.equal(snap.updateAction.cmd, null);
  assert.equal(snap.updateAction.label, 'sudo snap refresh code');
  // A Flatpak id that is not a reverse-DNS id never reaches argv.
  const odd = buildAppUpdateTarget({ ...app, source: 'Flatpak', installPath: '/home/dev/.local/share/flatpak/exports/bin/--evil' }, null, { platform: 'linux', home: '/home/dev' });
  assert.equal(odd.updateAction.cmd, null);
});

test('#632 app-install metadata parsing and brew outdated parsing', () => {
  assert.equal(caskFromInstallAction({ cmd: 'brew', args: ['install', '--cask', 'visual-studio-code'] }), 'visual-studio-code');
  assert.equal(caskFromInstallAction({ cmd: 'brew', args: ['install', 'node'] }), null);
  assert.equal(caskFromInstallAction(null), null);
  assert.equal(wingetIdFromInstallAction({ cmd: 'winget', args: ['install', '--id', 'Anysphere.Cursor', '-e'] }), 'Anysphere.Cursor');
  assert.equal(wingetIdFromInstallAction({ cmd: 'winget', args: ['install', '--id', 'a;b'] }), null);
  const formulae = parseBrewOutdated(JSON.stringify({ formulae: [{ name: 'lua-language-server', current_version: '3.20.0' }], casks: [] }), 'formula');
  assert.deepEqual([...formulae], [['lua-language-server', '3.20.0']]);
  const out = parseBrewOutdated(
    JSON.stringify({ formulae: [], casks: [{ name: 'ghostty', installed_versions: ['1.3.1'], current_version: '1.4.0' }, { name: 'lm-studio', current_version: '0.4.31,1' }, { name: '../x' }] })
  );
  assert.deepEqual([...out], [['ghostty', '1.4.0'], ['lm-studio', '0.4.31']]);
  assert.equal(parseBrewOutdated('not json'), null);
  assert.equal(parseBrewOutdated('null'), null);
  const registry = loadBundledRegistry();
  assert.equal(findRegistryAppEntry(registry, 'claude-desktop')?.id, 'app-claude-desktop');
  assert.equal(findRegistryAppEntry(registry, ''), null);
});

test('#632 Homebrew language servers upgrade their Cellar formula; rustup proxies stay manual', () => {
  const luaFs = fakeFs({ links: { '/opt/homebrew/bin/lua-language-server': '/opt/homebrew/Cellar/lua-language-server/3.19.2/bin/lua-language-server' } });
  assert.deepEqual(homebrewFormulaForBinary('/opt/homebrew/bin/lua-language-server', luaFs), {
    formula: 'lua-language-server',
    brew: '/opt/homebrew/bin/brew',
  });
  // Outside a trusted prefix, no formula is guessed.
  assert.equal(homebrewFormulaForBinary('/tmp/Cellar/x/1/bin/x', fakeFs()), null);
  const opts = { platform: 'darwin', homeDir: '/Users/dev', env: {}, disableHostDiscoveryRoots: true };
  const lua = buildLspUpdateTarget({ id: 'lsp-lua', name: 'Lua', command: 'lua-language-server', path: '/opt/homebrew/bin/lua-language-server' }, { ...opts, fs: luaFs });
  assert.deepEqual([lua.updateAction.cmd, lua.updateAction.args], ['/opt/homebrew/bin/brew', ['upgrade', 'lua-language-server']]);
  assert.equal(lua.packageName, 'lua-language-server');

  const rustFs = fakeFs({ links: { '/opt/homebrew/opt/rustup/bin/rust-analyzer': '/opt/homebrew/Cellar/rustup/1.29.2/bin/rust-analyzer' } });
  const rust = buildLspUpdateTarget({ id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', path: '/opt/homebrew/opt/rustup/bin/rust-analyzer' }, { ...opts, fs: rustFs });
  assert.equal(rust.updateAction.cmd, null);
  assert.equal(rust.updateAction.label, 'rustup update');
});

test('#632 interpreter-backed servers are never updated through the runtime', () => {
  for (const p of ['/opt/homebrew/bin/node', '/usr/bin/python3.12', 'C:\\Program Files\\nodejs\\node.exe']) {
    const t = buildLspUpdateTarget({ id: 'oc-x', name: 'x', command: 'node', path: p }, { platform: 'darwin', disableHostDiscoveryRoots: true, fs: fakeFs() });
    assert.equal(t.updateAction.cmd, null, p);
    assert.match(t.updateAction.note, /runs through/);
  }
});

test('#632 a failed or unparsable brew outdated check marks the kind as not checked', async () => {
  const { markBrewOutdated } = await import('../../src/update-target-scan.js');
  const mk = () => [{ packageManager: 'homebrew', packageName: 'ghostty', updateAction: { cmd: '/opt/homebrew/bin/brew' }, updateStatus: 'managed' }];
  for (const res of [{ ok: false, stdout: '', timedOut: true }, { ok: true, stdout: 'garbage' }]) {
    const targets = mk();
    let failed = 0;
    await markBrewOutdated(targets, 'cask', { capture: async () => res, parseBrewOutdated, onCheckFailed: () => failed++ });
    assert.equal(failed, 1);
    assert.equal(targets[0].updateStatus, 'unknown');
  }
  const ok = mk();
  await markBrewOutdated(ok, 'cask', { capture: async () => ({ ok: true, stdout: '{"formulae":[],"casks":[]}' }), parseBrewOutdated, onCheckFailed: () => assert.fail('no failure') });
  assert.equal(ok[0].updateStatus, 'up-to-date');
});

test('#632 review round 3: tapped formulae, custom tool roots, aliases, /mnt targets, and unsafe names', () => {
  // Tapped formula names match by their installed (last) segment; unsafe segments are dropped.
  const tapped = parseBrewOutdated(JSON.stringify({ formulae: [{ name: 'vendor/tap/my-server', current_version: '2.0' }, { name: 'a/../b' }] }), 'formula');
  assert.deepEqual([...tapped], [['my-server', '2.0']]);

  // POSIX custom UV_TOOL_DIR / PIPX_HOME roots are recognized from the resolved path.
  assert.deepEqual(detectPythonToolOwner({ realPath: '/opt/tools/aider-chat/bin/aider', platform: 'linux', env: { UV_TOOL_DIR: '/opt/tools' }, home: '/h' }), {
    manager: 'uv',
    packageName: 'aider-chat',
  });
  assert.deepEqual(detectPythonToolOwner({ realPath: '/srv/px/venvs/black/bin/black', platform: 'linux', env: { PIPX_HOME: '/srv/px' }, home: '/h' }), {
    manager: 'pipx',
    packageName: 'black',
  });
  assert.equal(detectPythonToolOwner({ realPath: '/opt/toolsX/aider-chat/bin/aider', platform: 'linux', env: { UV_TOOL_DIR: '/opt/tools' }, home: '/h' }), null);

  // A native self-updater found under an alias (`opencode2`) runs from the probed path.
  const oc2 = buildWslUpdate(harness('opencode'), classifyWslInstall('/home/dev/.opencode/bin/opencode2', ''), { path: '/home/dev/.opencode/bin/opencode2', version: '2.1.0' });
  assert.match(oc2.label, /^\/home\/dev\/\.opencode\/bin\/opencode2 /);

  // A WSL link into a Windows mount is not a WSL harness.
  const { harnesses } = parseWslProbeOutput(['__HM_SECTION:HARNESSES__', 'claude\t/home/dev/.local/bin/claude\t2.0.0\t/mnt/c/Users/dev/claude.exe'].join('\n'), 'Ubuntu');
  assert.deepEqual(harnesses, []);

  // Names from config keys never carry control characters to the terminal.
  const t = buildLspUpdateTarget({ id: 'oc-\u001b[2Jx', name: 'evil\u001b]0;title\u0007name', path: '' });
  assert.ok(!/[\u0000-\u001f]/.test(t.name + t.id), JSON.stringify(t.name));
});

test('#632 TUI shows the reason and withholds the WSL update action when no owner command is known', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'tui', 'action-menu.js'), 'utf8');
  assert.match(src, /buildWslUpdateMenuAction/);
  const { buildWslUpdateMenuAction } = await import('../../src/tui/update-gating.js');
  const notices = [];
  const manualAct = buildWslUpdateMenuAction({
    item: {
      kind: 'wsl-harness',
      distro: { name: 'Ubuntu' },
      harness: { id: 'claude', name: 'Claude Code', installedVersion: '1.0.0', updateLabel: null, updateNote: 'Installed manually' },
    },
    state: { harnesses: [] },
    runInModal: () => {
      throw new Error('must not run modal');
    },
    updateWslHarness: () => {
      throw new Error('must not update');
    },
    setNotice: (lvl, msg) => notices.push([lvl, msg]),
  });
  assert.equal(manualAct?.label, 'Update manually');
  assert.equal(manualAct?.hint, 'Installed manually');
  manualAct.run();
  assert.deepEqual(notices, [['info', 'Installed manually']]);
});

test('#632 owner resolution returns null for unusable input', () => {
  assert.equal(resolveBinaryOwnerUpdate('', { id: 'x' }), null);
  assert.equal(resolveBinaryOwnerUpdate('/usr/bin/x', null), null);
});

// ── 5. hm update CLI ────────────────────────────────────────────────────────────────────────

test('#632 update target ids: kind prefixes, aliases, and matching', () => {
  assert.deepEqual(parseUpdateTargetId('LSP:Pyright'), { kind: 'lsp', id: 'pyright' });
  assert.deepEqual(parseUpdateTargetId('desktop:claude-desktop'), { kind: 'app', id: 'claude-desktop' });
  assert.deepEqual(parseUpdateTargetId('claude'), { kind: null, id: 'claude' });
  assert.deepEqual(parseUpdateTargetId('weird:x'), { kind: null, id: 'weird:x' });
  const aliases = updateTargetAliases({ id: 'lsp-pyright', command: 'pyright-langserver' });
  assert.ok(aliases.has('pyright') && aliases.has('lsp-pyright') && aliases.has('pyright-langserver'));
  const targets = [
    { kind: 'utility', id: 'util-gh' },
    { kind: 'lsp', id: 'lsp-gh' },
  ];
  assert.equal(matchExtraUpdateTargets(targets, { kind: null, id: 'gh' }).length, 2);
  assert.deepEqual(matchExtraUpdateTargets(targets, { kind: 'lsp', id: 'gh' }).map((t) => t.kind), ['lsp']);
  const cmd = { cmd: 'npm', args: [] };
  assert.equal(isAutoUpdatable({ updateStatus: 'outdated', updateAction: cmd }), true);
  assert.equal(isAutoUpdatable({ updateStatus: 'outdated', updateAction: cmd, ignored: true }), false);
  assert.equal(isAutoUpdatable({ updateStatus: 'managed', updateAction: cmd }), false);
  assert.equal(isManualUpdate({ updateStatus: 'outdated', updateAction: { cmd: null } }), true);
});

async function captured(fn) {
  const { log, error } = console;
  const savedExit = process.exitCode;
  const out = [];
  console.log = (line = '') => out.push(String(line));
  console.error = (line = '') => out.push(String(line));
  let exitCode;
  let thrown = null;
  try {
    await fn();
  } catch (err) {
    thrown = err;
  } finally {
    exitCode = process.exitCode;
    console.log = log;
    console.error = error;
    process.exitCode = savedExit;
  }
  return { out: out.join('\n'), exitCode, thrown };
}

function updateDeps({ harnesses = [], extras = [], updated = [], guards = [] } = {}) {
  return {
    scanner: { scanHostHarnesses: async () => ({ harnesses }) },
    versions: { checkLatestVersions: async () => {} },
    updater: { updateHostHarness: async (h) => (updated.push(`${h.kind || 'harness'}:${h.id}`), { ok: true, code: 0 }) },
    preMutation: async (_ctx, action, ids) => guards.push([action, ids]),
    resolveOutsideCheckout: (item) => ({ ok: true, item }),
    extraTargets: async ({ kinds } = {}) => extras.filter((t) => !kinds || kinds.includes(t.kind)),
  };
}

const npmAct = (pkg) => ({ label: `npm install -g ${pkg}@latest`, cmd: 'npm', args: ['install', '-g', `${pkg}@latest`] });

test('#632 hm update --all --json updates outdated utilities, servers, and apps with their kind', async () => {
  const { cmdUpdate } = await import('../../src/cli/packages.js');
  const { parseCliArgs, createCliContext } = await import('../../src/cli/shared.js');
  const updated = [];
  const guards = [];
  const extras = [
    { kind: 'utility', id: 'util-gh', name: 'gh', updateStatus: 'outdated', installedVersion: '1', latestVersion: '2', updateAction: { label: 'brew upgrade gh', cmd: 'brew', args: ['upgrade', 'gh'] } },
    { kind: 'lsp', id: 'lsp-pyright', name: 'Pyright LSP', updateStatus: 'outdated', installedVersion: '1', latestVersion: '2', updateAction: npmAct('pyright') },
    { kind: 'lsp', id: 'lsp-gopls', name: 'gopls', updateStatus: 'up-to-date', updateAction: npmAct('x') },
    { kind: 'app', id: 'zed-editor', name: 'Zed', updateStatus: 'outdated', installedVersion: '1', latestVersion: '2', updateAction: { label: 'Updates itself (in-app updater)', cmd: null, args: [] } },
    { kind: 'utility', id: 'util-jq', name: 'jq', updateStatus: 'outdated', ignored: true, updateAction: npmAct('jq') },
  ];
  const { out, exitCode } = await captured(() =>
    cmdUpdate(createCliContext(parseCliArgs(['update', '--all', '--json'])), updateDeps({ extras, updated, guards }))
  );
  const json = JSON.parse(out);
  assert.equal(json.ok, true);
  assert.deepEqual(json.results.map((r) => [r.kind, r.id, r.ok]), [['utility', 'util-gh', true], ['lsp', 'lsp-pyright', true]]);
  assert.deepEqual(json.manualTargets.map((r) => [r.kind, r.id]), [['app', 'zed-editor']]);
  assert.deepEqual(updated, ['utility:util-gh', 'lsp:lsp-pyright']);
  // Utilities, servers and apps change no harness config: no snapshot is taken for them.
  assert.deepEqual(guards, []);
  assert.equal(exitCode, undefined);
});

test('#632 hm update <kind>:<id> runs the owning manager for one server; ambiguity and unknown ids fail clearly', async () => {
  const { cmdUpdate } = await import('../../src/cli/packages.js');
  const { parseCliArgs, createCliContext } = await import('../../src/cli/shared.js');
  const extras = [
    { kind: 'lsp', id: 'lsp-gh', name: 'gh LSP', updateStatus: 'managed', updateAction: npmAct('gh-lsp') },
    { kind: 'utility', id: 'util-gh', name: 'gh', updateStatus: 'up-to-date', updateAction: npmAct('gh') },
  ];
  const updated = [];
  const one = await captured(() => cmdUpdate(createCliContext(parseCliArgs(['update', 'lsp:gh', '--json'])), updateDeps({ extras, updated })));
  assert.equal(one.thrown, null, String(one.thrown?.message));
  assert.deepEqual(updated, ['lsp:lsp-gh']);
  const parsed = JSON.parse(one.out);
  assert.deepEqual([parsed.kind, parsed.id, parsed.ok], ['lsp', 'lsp-gh', true]);

  const amb = await captured(() => cmdUpdate(createCliContext(parseCliArgs(['update', 'gh'])), updateDeps({ extras })));
  assert.equal(amb.thrown?.code, 'AMBIGUOUS_TARGET');
  assert.match(amb.thrown.hint, /hm update lsp:lsp-gh/);

  const missing = await captured(() => cmdUpdate(createCliContext(parseCliArgs(['update', 'app:nope'])), updateDeps({ extras })));
  assert.equal(missing.thrown?.code, 'NOT_INSTALLED');
  assert.match(missing.thrown.message, /is not installed on /);

  // A harness id still wins over a same-named utility, and it is the only kind that takes a snapshot.
  const guards = [];
  const h = { id: 'gh', name: 'gh', installed: true, commands: ['gh'], updateAction: npmAct('gh-harness') };
  const harnessUpdated = [];
  await captured(() => cmdUpdate(createCliContext(parseCliArgs(['update', 'gh'])), updateDeps({ harnesses: [h], extras, updated: harnessUpdated, guards })));
  assert.deepEqual(harnessUpdated, ['harness:gh']);
  assert.deepEqual(guards, [['update', ['gh']]]);
});

test('#632 an extra target whose manager resolves inside the checkout is refused, not run', async () => {
  const { cmdUpdate } = await import('../../src/cli/packages.js');
  const { parseCliArgs, createCliContext } = await import('../../src/cli/shared.js');
  const updated = [];
  const deps = {
    ...updateDeps({ extras: [{ kind: 'lsp', id: 'lsp-x', name: 'x', updateStatus: 'outdated', updateAction: npmAct('x') }], updated }),
    resolveOutsideCheckout: () => ({ ok: false, error: 'Refused to run "npm" from inside the current project checkout.', blockedCheckout: true }),
  };
  const res = await captured(() => cmdUpdate(createCliContext(parseCliArgs(['update', '--all', '--json'])), deps));
  assert.deepEqual(updated, []);
  const json = JSON.parse(res.out);
  assert.equal(json.ok, false);
  assert.equal(json.results[0].ok, false);
  assert.equal(res.exitCode, 1);
});

test('#632 a failed kind scan is never reported as "nothing to update" or "not installed"', async () => {
  const { cmdUpdate } = await import('../../src/cli/packages.js');
  const { parseCliArgs, createCliContext } = await import('../../src/cli/shared.js');
  const deps = {
    ...updateDeps(),
    extraTargets: async () => ({ targets: [], failedKinds: ['lsp'], uncheckedKinds: ['app'] }),
  };
  const all = await captured(() => cmdUpdate(createCliContext(parseCliArgs(['update', '--all', '--json'])), deps));
  const json = JSON.parse(all.out);
  assert.deepEqual([json.ok, json.incomplete, json.failedKinds], [false, true, ['lsp', 'app']]);
  assert.equal(all.exitCode, 1);

  // A single named target needs no version check, so the CLI asks the scan to skip it.
  const seen = [];
  await captured(() =>
    cmdUpdate(createCliContext(parseCliArgs(['update', 'lsp:none'])), { ...updateDeps(), extraTargets: async (o) => (seen.push(o.checkLatest), []) })
  );
  assert.deepEqual(seen, [false]);

  const one = await captured(() => cmdUpdate(createCliContext(parseCliArgs(['update', 'lsp:pyright'])), deps));
  assert.equal(one.thrown?.code, 'SCAN_FAILED');
});

test('#632 hm update lists update kinds in help and examples', async () => {
  const { findCommandSpec } = await import('../../src/cli/shared.js');
  const spec = findCommandSpec('update');
  assert.match(spec.summary, /utility, language server, npm or uv MCP server, or app/);
  assert.ok(spec.examples.includes('hm update mcp:supabase --check'));
  assert.ok(spec.examples.includes('hm update lsp:pyright'));
  assert.match(fs.readFileSync(path.join(ROOT, 'man', 'hm.1'), 'utf8'), /lsp:pyright/);
});

// ── 6. TUI parity ───────────────────────────────────────────────────────────────────────────

function openMenu(stateInit) {
  const state = createInitialTuiState({ tab: 0, tabFilter: { installed: 'all', discover: 'all', doctor: 'all', ecosystem: 'all' }, harnesses: [], ...stateInit });
  const ran = [];
  const controller = createActionMenuController({
    state,
    services: {
      loadConfig: () => state.config,
      openExternalTarget: () => {},
      updateHostHarness: async (h) => (ran.push(h), { ok: true }),
      installDiscoverHarness: async () => ({ ok: true }),
      updateWslHarness: async () => ({ ok: true }),
      repairHostHarness: async () => ({ ok: true }),
      runNativeDoctor: async () => ({ ok: true }),
      removeInstallAction: async () => ({ ok: true }),
      cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
      launchDesktopApp: () => ({ ok: true }),
      // The manager is resolved outside the checkout before it runs.
      resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: `/opt/tools/bin/${cmd}` }),
    },
    core: {
      setNotice: () => {},
      copyTextToClipboard: () => {},
      persistConfig: () => ({ ok: true }),
      getActiveSelectionIdx: () => 0,
      render: () => {},
      refreshAll: async () => {},
      runInModal: async (_title, fn) => fn(() => {}, null),
    },
    actions: { buildInstalledEcoPreviewItem: (i) => i, getMultiCopyEntries: () => [], previewEcosystemItem: () => {} },
  });
  controller.openActionMenu();
  return { actions: state.actionMenu?.actions || [], ran };
}

test('#632 TUI offers "Update language server" for a pipx-owned server (parity with hm update)', { skip: process.platform === 'win32' && 'POSIX paths' }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-632-tui-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const pipxHome = path.join(fs.realpathSync(tmp), 'custom-tools');
  const venvBin = path.join(pipxHome, 'venvs', 'ruff-lsp', 'bin');
  fs.mkdirSync(venvBin, { recursive: true });
  fs.writeFileSync(path.join(venvBin, 'ruff-lsp'), '#!/bin/sh\n', { mode: 0o755 });
  const ecosystem = await scanEcosystemAsync({
    homeDir: tmp, cwd: tmp, pathEnv: venvBin, env: { PIPX_HOME: pipxHome }, cacheDir: tmp, skipCacheWrite: true,
    registry: { lsps: [{ id: 'lsp-ruff', name: 'Ruff LSP', checkCmd: 'ruff-lsp' }] }, includeLspUpdateTargets: true,
  });
  // The menu has no access to the worker's PIPX_HOME. Only the target resolved during that scan can work.
  const { actions, ran } = openMenu({ ecosystem, tabFilter: { installed: 'lsp', discover: 'all', doctor: 'all', ecosystem: 'all' } });
  const act = actions.find((a) => a.label === 'Update language server');
  assert.ok(act, JSON.stringify(actions.map((a) => a.label)));
  assert.equal(act.hint, 'pipx upgrade ruff-lsp');
  await act.run();
  assert.equal(ran[0]?.updateAction?.cmd, '/opt/tools/bin/pipx');
  assert.deepEqual(ran[0]?.updateAction?.args, ['upgrade', 'ruff-lsp']);
});

test('#632 TUI offers no "Update app" for a self-updating app', () => {
  const app = { id: 'no-such-app', name: 'Nope', vendor: 'x', installed: true, version: '1.0', source: 'Applications' };
  const { actions } = openMenu({ detectDesktopApps: true, desktopInfo: { installed: [app], apps: [app] }, tabFilter: { installed: 'app', discover: 'all', doctor: 'all', ecosystem: 'all' } });
  assert.ok(!actions.some((a) => a.label === 'Update app'), JSON.stringify(actions.map((a) => a.label)));
});

// ── 7. WSL owning-manager updates ───────────────────────────────────────────────────────────

test('#632 WSL claude installed with npm updates through npm, not the native installer', () => {
  const claude = harness('claude');
  const owner = classifyWslInstall(
    '/home/dev/.nvm/versions/node/v22.1.0/bin/claude',
    '/home/dev/.nvm/versions/node/v22.1.0/lib/node_modules/@anthropic-ai/claude-code/cli.js'
  );
  assert.deepEqual(owner, { manager: 'npm', packageName: '@anthropic-ai/claude-code', prefix: '/home/dev/.nvm/versions/node/v22.1.0' });
  const upd = buildWslUpdate(claude, owner, { hasPrefixNpm: true });
  const bin = owner.prefix + '/bin';
  assert.equal(upd.label, `PATH=${bin}:"$PATH" ${bin}/node ${bin}/npm install -g --prefix ${owner.prefix} @anthropic-ai/claude-code@latest`);
  assert.ok(!upd.label.includes('install.sh'));
});

test('#632 WSL native claude uses its self-updater; pipx aider uses pipx; native droid re-runs its installer', () => {
  const native = buildWslUpdate(harness('claude'), classifyWslInstall('/home/dev/.local/bin/claude', '/home/dev/.local/share/claude/versions/2.1.0'));
  assert.equal(native.label, 'claude update');
  assert.equal(native.owner, 'native');

  const aider = buildWslUpdate(harness('aider'), classifyWslInstall('/home/dev/.local/bin/aider', '/home/dev/.local/share/pipx/venvs/aider-chat/bin/aider'));
  assert.equal(aider.label, 'pipx upgrade aider-chat');
  const uvAider = buildWslUpdate(harness('aider'), classifyWslInstall('/home/dev/.local/bin/aider', '/home/dev/.local/share/uv/tools/aider-chat/bin/aider'));
  assert.equal(uvAider.label, 'uv tool upgrade aider-chat');
  // An unknown aider (no venv path) is not handed to `uv tool install` again.
  const unknownAider = buildWslUpdate(harness('aider'), classifyWslInstall('/home/dev/.local/bin/aider', '/home/dev/.local/bin/aider'));
  assert.equal(unknownAider.label, null);

  const droid = buildWslUpdate(harness('droid'), classifyWslInstall('/home/dev/.local/bin/droid', ''));
  assert.equal(droid.label, harness('droid').wslInstall);
});

test('#632 WSL native updaters run from the probed path with the probed version; Linuxbrew wins over its libexec npm tree', () => {
  const oc = buildWslUpdate(harness('opencode'), classifyWslInstall('/home/dev/.opencode/bin/opencode', '/home/dev/.opencode/bin/opencode'), {
    path: '/home/dev/.opencode/bin/opencode',
    version: '1.4.0',
  });
  assert.match(oc.label, /^\/home\/dev\/\.opencode\/bin\/opencode upgrade/);
  assert.match(oc.label, /--major/);
  const claude = buildWslUpdate(harness('claude'), classifyWslInstall('/home/dev/.local/bin/claude', '/home/dev/.local/share/claude/versions/2.1.0'), {
    path: '/home/dev/.local/bin/claude',
    version: '2.1.0',
  });
  assert.equal(claude.label, '/home/dev/.local/bin/claude update');
  const brewNpm = classifyWslInstall(
    '/home/linuxbrew/.linuxbrew/bin/gemini',
    '/home/linuxbrew/.linuxbrew/Cellar/gemini-cli/1.0.0/libexec/lib/node_modules/@google/gemini-cli/dist/index.js'
  );
  assert.deepEqual(brewNpm, { manager: 'homebrew', packageName: 'gemini-cli' });
});

test('#632 WSL distro packages, snaps, cargo, and unexpected npm packages stay manual', () => {
  assert.equal(buildWslUpdate(harness('claude'), classifyWslInstall('/usr/bin/claude', '/usr/bin/claude')).label, null);
  assert.equal(buildWslUpdate(harness('claude'), classifyWslInstall('/snap/bin/claude', '')).owner, 'snap');
  assert.equal(buildWslUpdate(harness('goose'), classifyWslInstall('/home/dev/.cargo/bin/goose', '')).label, null);
  const alias = buildWslUpdate(harness('claude'), classifyWslInstall('/usr/local/bin/claude', '/usr/local/lib/node_modules/evil-pkg/cli.js'));
  assert.equal(alias.label, null);
  assert.match(alias.note, /does not expect/);
  const brew = buildWslUpdate(harness('gemini'), classifyWslInstall('/home/linuxbrew/.linuxbrew/bin/gemini', '/home/linuxbrew/.linuxbrew/Cellar/gemini-cli/1.0/bin/gemini'));
  assert.equal(brew.label, 'brew upgrade gemini-cli');
  const pnpm = buildWslUpdate(harness('codex'), classifyWslInstall('/home/dev/.local/share/pnpm/codex', '/home/dev/.local/share/pnpm/global/5/node_modules/@openai/codex/bin/codex.js'));
  assert.equal(pnpm.label, 'pnpm add -g @openai/codex@latest');
  const volta = buildWslUpdate(harness('codex'), classifyWslInstall('/home/dev/bin/codex', '/home/dev/.volta/tools/image/packages/@openai/codex/lib/node_modules/@openai/codex/bin/codex.js'));
  assert.equal(volta.label, 'volta install @openai/codex@latest');
  // Shims (Volta, pnpm, asdf, mise) and project-local copies never get a guessed global update.
  for (const [bin, real] of [
    ['/home/dev/.volta/bin/codex', '/home/dev/.volta/bin/volta-shim'],
    ['/home/dev/.local/share/pnpm/codex', '/home/dev/.local/share/pnpm/codex'],
    ['/home/dev/.asdf/shims/codex', '/home/dev/.asdf/shims/codex'],
    ['/home/dev/proj/node_modules/.bin/codex', '/home/dev/proj/node_modules/@openai/codex/bin/codex.js'],
  ]) {
    const upd = buildWslUpdate(harness('codex'), classifyWslInstall(bin, real));
    assert.equal(upd.label, null, bin);
    assert.ok(upd.note, bin);
  }
  const oc1 = buildWslUpdate(harness('opencode'), classifyWslInstall('/usr/local/bin/opencode', '/usr/local/lib/node_modules/opencode-ai/bin/opencode'));
  assert.equal(oc1.label, null);
  assert.match(oc1.note, /@opencode\/cli@latest/);
  assert.equal(shQuote("it's"), "'it'\\''s'");
  assert.equal(shQuote('/a b'), "'/a b'");
});

test('#632 WSL probe reports the resolved target and the parser builds owner-based update labels', () => {
  const script = buildWslProbeScript();
  assert.match(script, /readlink -f -- "\$p"/);
  assert.match(buildWslProbeScript({ offline: true }), /readlink -f -- "\$p"/);
  const raw = [
    '__HM_SECTION:HARNESSES__',
    'claude\t/home/dev/.npm-global/bin/claude\t2.0.0 (Claude Code)\t/home/dev/.npm-global/lib/node_modules/@anthropic-ai/claude-code/cli.js',
    'aider\t/home/dev/.local/bin/aider\taider 0.80.0\t/home/dev/.local/pipx/venvs/aider-chat/bin/aider',
    'droid\t/home/dev/.local/bin/droid\t1.0.0',
  ].join('\n');
  const { harnesses } = parseWslProbeOutput(raw, 'Ubuntu');
  const byId = Object.fromEntries(harnesses.map((h) => [h.id, h]));
  assert.equal(byId.claude.updateLabel, null, 'a legacy probe does not establish which Node and npm to use');
  assert.equal(byId.claude.updateOwner, 'npm');
  assert.equal(byId.aider.updateLabel, 'pipx upgrade aider-chat');
  // A legacy three-field line (older probe) still parses; the owner comes from the path alone.
  assert.equal(byId.droid.updateOwner, 'native');
});

test('#632 legacy WSL cache rows lose the blind catalog installer label', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-632-wsl-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'wsl-cache.json');
  const claude = harness('claude');
  fs.writeFileSync(
    file,
    JSON.stringify({
      Ubuntu: {
        harnesses: [{ ...claude, distro: 'Ubuntu', installed: true, activePath: '/usr/bin/claude', updateLabel: claude.wslInstall }],
        lsps: [],
      },
    })
  );
  const cache = loadWslCache(file);
  const row = cache.Ubuntu.harnesses[0];
  // No resolved target was cached, so the owner is unknown until a rescan.
  assert.equal(row.updateOwner, 'unknown');
  assert.equal(row.updateLabel, null);
  assert.match(row.updateNote, /Rescan/);
});

test('#632 updateWslHarness skips a manual WSL row instead of running a guessed command', async () => {
  const lines = [];
  const res = await updateWslHarness({ name: 'Claude Code', distro: 'Ubuntu', updateLabel: null }, (l) => lines.push(l), { offline: false });
  assert.equal(res.ok, false);
  assert.equal(res.skipped, true);
  assert.match(lines.join('\n'), /No update command/);
});

test('#632 review round 4: brew outdated exit 1 with JSON counts as a result, queried without names', async () => {
  const { markBrewOutdated } = await import('../../src/update-target-scan.js');
  const targets = [
    { packageManager: 'homebrew', packageName: 'ghostty', updateAction: { cmd: '/opt/homebrew/bin/brew' }, updateStatus: 'managed' },
    { packageManager: 'homebrew', packageName: 'iterm2', updateAction: { cmd: '/opt/homebrew/bin/brew' }, updateStatus: 'managed' },
  ];
  let seenArgs = null;
  const capture = async (_cmd, args) => {
    seenArgs = args;
    return { ok: false, code: 1, stdout: JSON.stringify({ formulae: [], casks: [{ name: 'ghostty', current_version: '1.2.0' }] }) };
  };
  await markBrewOutdated(targets, 'cask', { capture, parseBrewOutdated, onCheckFailed: () => assert.fail('exit 1 with JSON is not a failure') });
  assert.deepEqual(seenArgs, ['outdated', '--cask', '--json=v2']);
  assert.equal(targets[0].updateStatus, 'outdated');
  assert.equal(targets[0].latestVersion, '1.2.0');
  assert.equal(targets[1].updateStatus, 'up-to-date');
});

test('#632 review round 4: an update without a configured cwd runs in the resolver safe cwd', async () => {
  const { resolveUpdateTargetOutsideCheckout } = await import('../../src/update-targets.js');
  const target = { id: 'u', updateAction: { cmd: 'npm', args: ['i', '-g', 'x'] } };
  const resolver = (item) => ({ ok: true, item: { ...item, defaultInstall: { ...item.defaultInstall, cmd: '/usr/bin/npm' } }, cwd: '/safe/dir' });
  const res = resolveUpdateTargetOutsideCheckout(target, resolver);
  assert.equal(res.ok, true);
  assert.equal(res.target.updateAction.cmd, '/usr/bin/npm');
  assert.equal(res.target.updateAction.cwd, '/safe/dir');
  const configured = (item) => ({ ok: true, item: { ...item, defaultInstall: { ...item.defaultInstall, cmd: '/usr/bin/npm', cwd: '/cfg' } }, cwd: '/cfg' });
  assert.equal(resolveUpdateTargetOutsideCheckout(target, configured).target.updateAction.cwd, '/cfg');
});

test('#746 an incomplete scan blocks a bare ID and suggests the matching qualified command', async () => {
  const { cmdUpdate } = await import('../../src/cli/packages.js');
  const { createCliContext, parseCliArgs } = await import('../../src/cli/shared.js');
  const updated = [];
  const target = { kind: 'lsp', id: 'lsp-pyright', updateAction: npmAct('pyright') };
  const deps = {
    ...updateDeps({ updated }),
    extraTargets: async ({ kinds }) => ({ targets: [target], failedKinds: kinds ? [] : ['utility'] }),
  };
  const run = (id) => captured(() => cmdUpdate(createCliContext(parseCliArgs(['update', id, '--json'])), deps));
  const bare = await run('pyright');
  assert.equal(bare.thrown?.code, 'SCAN_FAILED');
  assert.match(bare.thrown.hint, /hm update lsp:lsp-pyright/);
  assert.deepEqual(updated, []);
  const one = await run('lsp:lsp-pyright');
  assert.equal(one.thrown, null);
  assert.deepEqual(updated, ['lsp:lsp-pyright']);
  target.id = 'lsp-sql server';
  const withSpace = await run('sql server');
  assert.equal(withSpace.thrown?.code, 'SCAN_FAILED');
  assert.match(withSpace.thrown.hint, /hm update 'lsp:lsp-sql server'/);
});

test('#746 --all updates each installed formula once and a named update accepts the second server ID', async () => {
  const { cmdUpdate } = await import('../../src/cli/packages.js');
  const { createCliContext, parseCliArgs } = await import('../../src/cli/shared.js');
  const make = (id, root, formula) => ({
    kind: 'lsp', id, packageManager: 'homebrew', packageName: formula, updateStatus: 'outdated',
    updateAction: { cmd: root + '/bin/brew', args: ['upgrade', formula] },
  });
  const servers = [
    make('lua-a', '/opt/homebrew', 'lua'),
    make('lua-b', '/opt/homebrew', 'lua'),
    make('lua-other', '/usr/local', 'lua'),
    make('other-formula', '/opt/homebrew', 'other'),
  ];
  const updated = [];
  const deps = updateDeps({ updated, extras: servers });
  const run = (id) => captured(() => cmdUpdate(createCliContext(parseCliArgs(['update', id, '--json'])), deps));
  const all = await run('--all');
  assert.equal(all.thrown, null);
  assert.deepEqual(updated, ['lsp:lua-a', 'lsp:lua-other', 'lsp:other-formula']);
  assert.equal(JSON.parse(all.out).results.length, updated.length);
  const named = await run('lsp:lua-b');
  assert.equal(named.thrown, null);
  assert.equal(updated.at(-1), 'lsp:lua-b');
});

test('#746 --all keeps separate package roots and uses host path case rules', async () => {
  const { uniqueBatchUpdates } = await import('../../src/update-target-scan.js');
  const target = (manager, root) => ({
    packageManager: manager, packageName: 'server',
    updateAction: manager === 'npm'
      ? { cmd: 'npm', args: ['install', '-g', '--prefix', root, 'server@latest'] }
      : { cmd: 'pnpm', args: ['update', 'server', '--latest'], cwd: root },
  });
  for (const manager of ['npm', 'pnpm']) {
    const posix = ['/opt/Server', '/opt/server', '/opt/server/'].map((root) => target(manager, root));
    assert.deepEqual(uniqueBatchUpdates(posix, 'linux'), posix.slice(0, 2));
    const windows = ['C:/Tools', 'c:\\TOOLS', 'D:/tools'].map((root) => target(manager, root));
    assert.deepEqual(uniqueBatchUpdates(windows, 'win32'), [windows[0], windows[2]]);
  }
  const owners = [
    { id: 'first', activeDir: '/bin', updateAction: { cmd: 'wrapper', args: ['update'] } },
    { id: 'second', activeDir: '/bin', updateAction: { cmd: 'wrapper', args: ['update'] } },
    { ...target('npm', '/opt/tools'), packageName: 'another-server' },
    target('npm', '/opt/tools'),
  ];
  assert.deepEqual(uniqueBatchUpdates(owners, 'linux'), owners);
});

test('#1494 MCP IDs select the npm package for check, update and batch without a config snapshot', async () => {
  const { cmdUpdate } = await import('../../src/cli/packages.js');
  const { parseCliArgs, createCliContext } = await import('../../src/cli/shared.js');
  const mcp = { kind: 'mcp', id: 'mcp-supabase', command: 'mcp-server-supabase', name: 'Supabase MCP',
    installedVersion: '0.21.0', latestVersion: '0.22.0', updateStatus: 'outdated',
    updateAction: npmAct('@supabase/mcp-server-supabase') };
  const updated = [], guards = [];
  const deps = updateDeps({ extras: [mcp], updated, guards });
  const run = (...args) => captured(() => cmdUpdate(createCliContext(parseCliArgs(['update', ...args, '--json'])), deps));
  for (const id of [mcp.id, 'MCP:Supabase', 'mcp:mcp-supabase', mcp.command]) {
    const preview = await run(id, '--check');
    assert.ifError(preview.thrown);
    const plan = JSON.parse(preview.out);
    assert.equal(plan.kind, 'mcp');
    assert.equal(plan.id, mcp.id);
    assert.equal(plan.updateStatus, 'outdated');
    assert.deepEqual(plan.planned[0].args, mcp.updateAction.args);
  }
  assert.deepEqual(updated, []);
  assert.ifError((await run(mcp.id)).thrown);
  assert.ifError((await run('--all')).thrown);
  mcp.updateStatus = 'up-to-date';
  assert.ifError((await run('--all')).thrown);
  assert.deepEqual(updated, ['mcp:mcp-supabase', 'mcp:mcp-supabase']);
  assert.deepEqual(guards, []);
});

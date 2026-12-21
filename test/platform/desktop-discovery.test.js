import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';
import {
  DESKTOP_CATALOG,
  detectCompanionBinaries,
  getPathAnchoredProcessNames,
  scanDesktopApps,
  buildDesktopArchNote,
  scanMacDesktopApps,
  selectLinuxDesktopEntry,
  parseInfoPlist,
} from '../../src/desktop.js';
import { collectDesktopCliItems, detectCliCompanions, DESKTOP_CLI_COMPANIONS, isCliCompanion } from '../../src/desktop-cli-companions.js';
import { buildRegistryDesktopEntry, mergeRegistryDesktopApps, registryAppDesktopId } from '../../src/desktop-registry.js';
import {
  resolveRegistryInstallAction,
  validateInstallAction,
  validateRegistryPayload,
  loadBundledRegistry,
} from '../../src/registry.js';
import { isEntrySupportedInEnvironment, buildDiscoverCatalog } from '../../src/discover.js';
import { DOCTOR_KIND_META } from '../../src/doctor-kinds.js';
import { IN_MEMORY_DOCTOR_KINDS } from '../../src/doctor-worker.js';
import { runDoctorDiagnostics } from '../../src/doctor/diagnostics.js';
import {
  applyUninstall,
  planUninstall,
  publicUninstallPlan,
  runUninstall,
  uninstallKindOf,
  uninstallRefusal,
} from '../../src/uninstall.js';
import { findHarnessEntry, harnessPackageItem, resolveAppUninstallAction } from '../../src/uninstall-targets.js';
import { cmdUninstall, resolveUninstallTarget } from '../../src/cli/uninstall.js';
import { createCliContext, parseCliArgs, findCommandSpec } from '../../src/cli/shared.js';
import { canOfferUninstall, resolveTuiUninstallTarget } from '../../src/tui/actions/uninstall.js';
import { findInstalledDesktopApp, runManualAppInstall, verifyDesktopAppInstall } from '../../src/cli/app-install.js';
import { fileURLToPath } from 'node:url';
import { buildDynamicProcessRegistry, scanRunningProcesses } from '../../src/processes.js';
import { resolveInstallCandidate } from '../../src/cli/packages.js';
import { buildAppUpdateTarget } from '../../src/update-targets.js';
import { buildUnifiedInstalledRows } from '../../src/utilities.js';

describe('desktop-apps-637', () => {
// #637: desktop CLI companions, registry-merged desktop detection, Linux/manual app installs with a
// post-manual rescan, and `hm uninstall` for desktop apps and harnesses.

const REGISTRY = JSON.parse(fs.readFileSync(new URL('../../catalog/registry.json', import.meta.url), 'utf8'));
const regApp = (id) => ({ ...REGISTRY.apps.find((a) => a.id === id), discoverKind: 'app' });
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');
const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

/** A fake fs: `files` (path -> mode) are runnable files, `dirs` are directories; nothing else exists. */
function fakeFs({ files = {}, dirs = [], links = {}, texts = {} } = {}) {
  const norm = (p) => String(p).replace(/\\/g, '/');
  const fileMap = new Map(Object.entries(files).map(([p, m]) => [norm(p), m]));
  const dirSet = new Set(dirs.map(norm));
  const linkMap = new Map(Object.entries(links).map(([p, t]) => [norm(p), t]));
  const stat = (p) => {
    const k = norm(p);
    if (fileMap.has(k)) return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, mode: fileMap.get(k), size: 16 };
    if (dirSet.has(k)) return { isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false, mode: 0o40755, size: 0 };
    throw enoent();
  };
  return {
    constants: fs.constants,
    existsSync: (p) => fileMap.has(norm(p)) || dirSet.has(norm(p)) || p in texts,
    statSync: stat,
    lstatSync: (p) => (linkMap.has(norm(p)) ? { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true } : stat(p)),
    readlinkSync: (p) => {
      if (!linkMap.has(norm(p))) throw enoent();
      return linkMap.get(norm(p));
    },
    // The direct children of a directory, from every path the fake knows.
    readdirSync: (p) => {
      const dir = `${norm(p).replace(/\/$/, '')}/`;
      const kids = [...linkMap.keys(), ...fileMap.keys(), ...dirSet].filter((k) => k.startsWith(dir)).map((k) => k.slice(dir.length).split('/')[0]);
      return [...new Set(kids)];
    },
    readFileSync: (p) => {
      if (norm(p) in texts) return texts[norm(p)];
      throw enoent();
    },
    realpathSync: (p) => String(p),
  };
}

function tmpDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-637-')));
  t.after(() => rmTemp(dir));
  return dir;
}

async function capture(fn) {
  const out = [];
  const err = [];
  const log = console.log;
  const error = console.error;
  const prevExit = process.exitCode;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  try {
    let thrown = null;
    let value;
    try {
      value = await fn();
    } catch (e) {
      thrown = e;
    }
    return { out: stripAnsi(out.join('\n')), err: stripAnsi(err.join('\n')), thrown, value, exitCode: process.exitCode };
  } finally {
    console.log = log;
    console.error = error;
    process.exitCode = prevExit;
  }
}

// ── 1. CLI companions ────────────────────────────────────────────────────────

test('the desktop catalog defines CLI companions for code, cursor, zed and windsurf', () => {
  const byId = new Map(DESKTOP_CATALOG.map((e) => [e.id, e]));
  for (const [id, cmd] of [['vscode', 'code'], ['cursor-ide', 'cursor'], ['zed-editor', 'zed'], ['windsurf-ide', 'windsurf'], ['ollama', 'ollama'], ['lm-studio', 'lms']]) {
    const cli = (byId.get(id).companionBinaries || []).filter(isCliCompanion);
    assert.deepEqual(cli.map((c) => c.command), [cmd], id);
  }
  // Every definition belongs to a real catalog entry, and Rex keeps its daemon companion.
  for (const id of Object.keys(DESKTOP_CLI_COMPANIONS)) assert.ok(byId.has(id), id);
  assert.deepEqual(byId.get('superlogical-rex').companionBinaries.map((c) => c.id), ['rex-server']);
});

test('CLI companions are not daemons: no path-anchored process names, no headless install', () => {
  const anchored = getPathAnchoredProcessNames();
  for (const name of ['code', 'cursor', 'zed', 'windsurf', 'lms']) assert.equal(anchored.has(name), false, name);
  assert.ok(anchored.has('rex-server'));
  const vscode = DESKTOP_CATALOG.find((e) => e.id === 'vscode');
  // Even with `code` on disk, the daemon detector reports nothing, so VS Code never shows as a headless install.
  assert.deepEqual(detectCompanionBinaries(vscode, { platform: 'linux', fs: fakeFs({ files: { '/usr/bin/code': 0o755 } }) }), []);
});

test('detectCliCompanions: on PATH, bundled but not on PATH, and missing (macOS)', () => {
  const vscode = { ...DESKTOP_CATALOG.find((e) => e.id === 'vscode'), installed: true, installPath: "/Applications/Visual Studio Code's.app", source: '/Applications' };
  const bundled = "/Applications/Visual Studio Code's.app/Contents/Resources/app/bin/code";
  const onPath = detectCliCompanions(vscode, { platform: 'darwin', fs: fakeFs({ files: { [bundled]: 0o755 } }), resolveCommand: (c) => (c === 'code' ? '/usr/local/bin/code' : null) });
  assert.equal(onPath[0].status, 'ok');
  assert.equal(onPath[0].path, '/usr/local/bin/code');
  assert.equal(onPath[0].hint, null);

  const unwired = detectCliCompanions(vscode, { platform: 'darwin', fs: fakeFs({ files: { [bundled]: 0o755 } }), resolveCommand: () => null });
  assert.equal(unwired[0].status, 'unwired');
  assert.equal(unwired[0].bundledPath, bundled);
  // The quote in the path is escaped for a POSIX shell.
  assert.equal(unwired[0].hint, `mkdir -p ~/.local/bin && ln -s '/Applications/Visual Studio Code'\\''s.app/Contents/Resources/app/bin/code' ~/.local/bin/code`);

  // A bundled file without the execute bit does not count.
  const missing = detectCliCompanions(vscode, { platform: 'darwin', fs: fakeFs({ files: { [bundled]: 0o644 } }), resolveCommand: () => null });
  assert.equal(missing[0].status, 'missing');
  assert.equal(missing[0].bundledPath, null);
});

test('detectCliCompanions: Windows bin/*.cmd, Linux alt command names, home-relative CLIs', () => {
  const win = { ...DESKTOP_CATALOG.find((e) => e.id === 'cursor-ide'), installed: true, installPath: 'C:/Users/u/AppData/Local/Programs/cursor/Cursor.exe', source: 'LocalAppData' };
  const res = detectCliCompanions(win, { platform: 'win32', fs: fakeFs({ files: { 'C:/Users/u/AppData/Local/Programs/cursor/resources/app/bin/cursor.cmd': 0 } }), resolveCommand: () => null });
  assert.equal(res[0].status, 'unwired');
  assert.match(res[0].hint, /^Add ".*bin" to your user PATH/);

  // MSIX packages and Linux .desktop launchers have no bundle path hm can name.
  assert.equal(detectCliCompanions({ ...win, source: 'MSIX Store' }, { platform: 'win32', fs: fakeFs(), resolveCommand: () => null })[0].status, 'missing');

  const zed = { ...DESKTOP_CATALOG.find((e) => e.id === 'zed-editor'), installed: true, installPath: '/usr/share/applications/dev.zed.Zed.desktop' };
  const seen = [];
  const zres = detectCliCompanions(zed, { platform: 'linux', fs: fakeFs(), resolveCommand: (c) => (seen.push(c), c === 'zeditor' ? '/usr/bin/zeditor' : null) });
  assert.deepEqual(seen, ['zed', 'zeditor']);
  assert.equal(zres[0].status, 'ok');
  // A PATH `zed` that is another program (the ZFS event daemon) is skipped for the editor alias.
  const verified = detectCliCompanions(zed, {
    platform: 'linux',
    fs: fakeFs(),
    resolveCommand: (c) => (c === 'zed' ? '/usr/sbin/zed' : c === 'zeditor' ? '/usr/bin/zeditor' : null),
    verifyCommand: (comp, cmd, p) => p !== '/usr/sbin/zed',
  });
  assert.equal(verified[0].path, '/usr/bin/zeditor');
  const daemonOnly = detectCliCompanions(zed, { platform: 'linux', fs: fakeFs(), resolveCommand: (c) => (c === 'zed' ? '/usr/sbin/zed' : null), verifyCommand: () => false });
  assert.equal(daemonOnly[0].status, 'missing');

  const lms = { ...DESKTOP_CATALOG.find((e) => e.id === 'lm-studio'), installed: true, installPath: '/Applications/LM Studio.app' };
  const lres = detectCliCompanions(lms, { platform: 'darwin', home: '/home/u', fs: fakeFs({ files: { '/home/u/.lmstudio/bin/lms': 0o755 } }), resolveCommand: () => null });
  assert.equal(lres[0].status, 'unwired');
  assert.equal(lres[0].bundledPath, '/home/u/.lmstudio/bin/lms');

  // Zed's launcher already sits at ~/.local/bin/zed: the fix is PATH, not a self-referencing `ln -s`.
  const zlocal = { ...zed, installPath: '/home/u/.local/libexec/zed-editor' };
  const zl = detectCliCompanions(zlocal, { platform: 'linux', home: '/home/u', fs: fakeFs({ files: { '/home/u/.local/bin/zed': 0o755 } }), resolveCommand: () => null });
  assert.equal(zl[0].status, 'unwired');
  assert.equal(zl[0].hint, 'Add ~/.local/bin to your PATH, then open a new terminal.');

  // VS Code Insiders checks and links `code-insiders`; stable VS Code still needs `code` itself.
  const vsc = DESKTOP_CATALOG.find((e) => e.id === 'vscode');
  const insiders = { ...vsc, installed: true, installPath: '/Applications/Visual Studio Code - Insiders.app' };
  // The macOS Insiders bundle names its launcher `bin/code`.
  const insBin = '/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code';
  const onlyInsiders = (c) => (c === 'code-insiders' ? '/usr/local/bin/code-insiders' : null);
  const insOk = detectCliCompanions(insiders, { platform: 'darwin', fs: fakeFs({ files: { [insBin]: 0o755 } }), resolveCommand: onlyInsiders });
  assert.equal(insOk[0].status, 'ok');
  const insUnwired = detectCliCompanions(insiders, { platform: 'darwin', fs: fakeFs({ files: { [insBin]: 0o755 } }), resolveCommand: () => null });
  assert.equal(insUnwired[0].command, 'code-insiders');
  assert.equal(insUnwired[0].hint, `mkdir -p ~/.local/bin && ln -s '${insBin}' ~/.local/bin/code-insiders`);
  // A parent directory named `insiders` does not make stable VS Code the Insiders edition.
  const stablePath = '/Users/insiders/Applications/Visual Studio Code.app';
  const stable = detectCliCompanions({ ...vsc, installed: true, installPath: stablePath }, { platform: 'darwin', fs: fakeFs(), resolveCommand: onlyInsiders });
  assert.equal(stable[0].command, 'code');
  assert.equal(stable[0].status, 'missing');
  // The scan finds an Insiders-only install on Windows and Linux too.
  assert.ok(vsc.exePaths.some((p) => p.endsWith('Code - Insiders.exe')));
  const linuxIns = detectCliCompanions({ ...vsc, installed: true, installPath: '/usr/share/code-insiders/code-insiders' }, { platform: 'linux', fs: fakeFs({ files: { '/usr/share/code-insiders/bin/code-insiders': 0o755 } }), resolveCommand: () => null });
  assert.equal(linuxIns[0].command, 'code-insiders');
  assert.equal(linuxIns[0].status, 'unwired');
});

test('detectCliCompanions skips apps that are not installed or only headless', () => {
  const vscode = DESKTOP_CATALOG.find((e) => e.id === 'vscode');
  assert.deepEqual(detectCliCompanions({ ...vscode, installed: false }, { resolveCommand: () => null }), []);
  assert.deepEqual(detectCliCompanions({ ...vscode, installed: true, headless: true }, { resolveCommand: () => null }), []);
  assert.deepEqual(detectCliCompanions({ id: 'x', installed: true, companionBinaries: [{ kind: 'cli', command: '../evil' }] }, { resolveCommand: () => '/x' }), []);
});

test('doctor and status surface CLI companions that are not on PATH', () => {
  const app = (status, extra = {}) => ({
    id: 'vscode',
    name: 'VS Code',
    installed: true,
    homepage: 'https://code.visualstudio.com',
    cliCompanions: [{ command: 'code', status, bundledPath: status === 'unwired' ? '/A/code' : null, hint: status === 'unwired' ? "ln -s '/A/code' ~/.local/bin/code" : null }],
    ...extra,
  });
  assert.deepEqual(collectDesktopCliItems({ installed: [app('ok')] }), []);
  const [warn] = collectDesktopCliItems({ installed: [app('unwired')] });
  assert.equal(warn.kind, 'desktop-cli');
  assert.equal(warn.severity, 'warn');
  assert.match(warn.detail, /Fix: ln -s/);
  const [info] = collectDesktopCliItems({ installed: [app('missing')] });
  assert.equal(info.severity, 'info');
  assert.ok(info.detail.endsWith('(see https://code.visualstudio.com).'));
  assert.equal(DOCTOR_KIND_META['desktop-cli'].category, 'installs');
  assert.ok(IN_MEMORY_DOCTOR_KINDS.has('desktop-cli'));

  const diag = runDoctorDiagnostics({ harnesses: [], desktopInfo: { installed: [app('unwired')] }, detectDesktopApps: true, pathEnv: '', env: {} });
  assert.ok(diag.items.some((it) => it.kind === 'desktop-cli' && it.key === 'desktop-cli:vscode:code'));
  const off = runDoctorDiagnostics({ harnesses: [], desktopInfo: { installed: [app('unwired')] }, detectDesktopApps: false, pathEnv: '', env: {} });
  assert.ok(!off.items.some((it) => it.kind === 'desktop-cli'));
});

// ── 2. Registry-merged detection ─────────────────────────────────────────────

test('registry apps become detection entries with safe, derived install paths', () => {
  assert.equal(registryAppDesktopId({ id: 'app-acme', desktopId: 'Acme-IDE' }), 'acme-ide');
  assert.equal(registryAppDesktopId({ id: 'app-acme' }), 'acme');
  assert.equal(registryAppDesktopId({ id: 'app-../../etc' }), null);

  const e = buildRegistryDesktopEntry({ id: 'app-acme.ai', name: 'Acme AI', macAppNames: ['Acme Beta.app', '../Evil.app', 'x/y.app'] }, { home: '/home/u', localAppData: 'C:\\L', programFiles: 'C:\\PF' });
  assert.equal(e.id, 'acme.ai');
  assert.deepEqual(e.macAppNames, ['Acme Beta.app', 'Acme AI.app']);
  assert.deepEqual(e.exePaths, ['C:\\L\\Programs\\Acme AI\\Acme AI.exe', 'C:\\PF\\Acme AI\\Acme AI.exe']);
  assert.deepEqual(e.linuxSpec.bins, ['/opt/Acme AI/acme.ai', '/home/u/Applications/Acme AI.AppImage']);
  // The id is escaped: `.` matches only a literal dot.
  assert.ok(e.linuxSpec.desktopRe.test('acme.ai.desktop'));
  assert.ok(!e.linuxSpec.desktopRe.test('acmeXai.desktop'));
  assert.equal(e.fromRegistry, true);

  // A name that is not a safe path segment adds no name-derived paths.
  const unsafe = buildRegistryDesktopEntry({ id: 'app-bad', name: '../../Windows' });
  assert.deepEqual(unsafe.exePaths, []);
  assert.deepEqual(unsafe.macAppNames, []);
  assert.deepEqual(unsafe.linuxSpec.bins, []);
  // A registry id never claims a generic system command (`/usr/bin/date`).
  assert.ok(!buildRegistryDesktopEntry({ id: 'app-date', name: 'Date' }).linuxSpec.bins.some((b) => b.startsWith('/usr/')));
  // A Flathub install is detected by its exported launcher id.
  const flat = buildRegistryDesktopEntry({ id: 'app-acme', name: 'Acme Editor', installLinux: { cmd: 'flatpak', args: ['install', '--user', '-y', 'flathub', 'org.vendor.Editor'] } });
  assert.ok(flat.linuxSpec.desktopRe.test('org.vendor.Editor.desktop'));
  assert.ok(flat.linuxSpec.desktopRe.test('acme.desktop'));
  assert.ok(!flat.linuxSpec.desktopRe.test('orgXvendor.Editor.desktop'));
});

test('mergeRegistryDesktopApps keeps built-in entries and adds only registry-only apps', () => {
  const merged = mergeRegistryDesktopApps(DESKTOP_CATALOG, [...REGISTRY.apps, { id: 'app-acme', name: 'Acme' }, { id: 'app-acme', name: 'Dup' }]);
  assert.equal(merged.length, DESKTOP_CATALOG.length + 1);
  assert.equal(merged.at(-1).id, 'acme');
  // Every bundled registry app maps onto a built-in entry.
  assert.equal(mergeRegistryDesktopApps(DESKTOP_CATALOG, REGISTRY.apps), DESKTOP_CATALOG);
});

test('scanDesktopApps detects a registry-only app (Linux) and checks CLI companions', async () => {
  const res = await scanDesktopApps({
    platform: 'linux',
    home: '/nonexistent-home-637',
    desktopDirs: [],
    registryApps: [{ id: 'app-acme', name: 'Acme', vendor: 'Acme', category: 'AI IDE' }],
    fs: fakeFs({ files: { '/opt/Acme/acme': 0o755 } }),
    readElfArch: () => null,
    pathEnv: '',
    resolveCommand: () => null,
  });
  const acme = res.installed.find((a) => a.id === 'acme');
  assert.ok(acme, 'registry app is detected');
  assert.equal(acme.fromRegistry, true);
  assert.equal(acme.installPath, '/opt/Acme/acme');
  assert.equal(res.installed.length, 1);

  // An Insiders-only Linux install is found by the scan, and its CLI check names `code-insiders`.
  const ins = await scanDesktopApps({
    platform: 'linux',
    home: '/nonexistent-home-637',
    desktopDirs: [],
    registryApps: [],
    fs: fakeFs({ files: { '/usr/share/code-insiders/code-insiders': 0o755, '/usr/share/code-insiders/bin/code-insiders': 0o755 } }),
    readElfArch: () => null,
    pathEnv: '',
    resolveCommand: () => null,
  });
  const vscIns = ins.installed.find((a) => a.id === 'vscode');
  assert.equal(vscIns?.installPath, '/usr/share/code-insiders/code-insiders');
  assert.equal(vscIns.cliCompanions[0].command, 'code-insiders');
  assert.equal(vscIns.cliCompanions[0].status, 'unwired');

  // A stable Flatpak launcher wins over an Insiders binary: Insiders is only the fallback.
  const flatDir = '/home/u/.local/share/flatpak/exports/share/applications';
  const flatEntry = `${flatDir}/com.visualstudio.code.desktop`;
  const both = await scanDesktopApps({
    platform: 'linux',
    home: '/home/u',
    desktopDirs: [flatDir],
    registryApps: [],
    fs: fakeFs({
      dirs: [flatDir],
      files: { [flatEntry]: 0o644, '/usr/bin/code-insiders': 0o755 },
      texts: { [flatEntry]: '[Desktop Entry]\nName=Visual Studio Code\nExec=/usr/bin/flatpak run com.visualstudio.code\n' },
    }),
    readElfArch: () => null,
    pathEnv: '',
    resolveCommand: () => null,
  });
  const vscBoth = both.installed.find((a) => a.id === 'vscode');
  assert.equal(vscBoth?.source, 'Flatpak');
  assert.doesNotMatch(String(vscBoth.installPath), /insiders/);
  // The stable pattern is anchored: an Insiders launcher listed first never stands in for the stable one.
  const insEntry = `${flatDir}/visual-studio-code-insiders.desktop`;
  const order = await scanDesktopApps({
    platform: 'linux',
    home: '/home/u',
    desktopDirs: [flatDir],
    registryApps: [],
    fs: fakeFs({
      dirs: [flatDir],
      files: { [insEntry]: 0o644, [flatEntry]: 0o644 },
      texts: {
        [insEntry]: '[Desktop Entry]\nName=Visual Studio Code - Insiders\nExec=/usr/bin/flatpak run com.visualstudio.code.insiders\n',
        [flatEntry]: '[Desktop Entry]\nName=Visual Studio Code\nExec=/usr/bin/flatpak run com.visualstudio.code\n',
      },
    }),
    readElfArch: () => null,
    pathEnv: '',
    resolveCommand: () => null,
  });
  assert.equal(order.installed.find((a) => a.id === 'vscode')?.installPath, path.normalize(flatEntry));
  // With no stable install, the Insiders launcher alone is found through the edition fallback.
  const onlyIns = await scanDesktopApps({
    platform: 'linux',
    home: '/home/u',
    desktopDirs: [flatDir],
    registryApps: [],
    fs: fakeFs({
      dirs: [flatDir],
      files: { [insEntry]: 0o644 },
      texts: { [insEntry]: '[Desktop Entry]\nName=Visual Studio Code - Insiders\nExec=/usr/bin/flatpak run com.visualstudio.code.insiders\n' },
    }),
    readElfArch: () => null,
    pathEnv: '',
    resolveCommand: () => null,
  });
  assert.equal(onlyIns.installed.find((a) => a.id === 'vscode')?.installPath, path.normalize(insEntry));
  // A vendor-prefixed stable launcher (`<vendor>-visual-studio-code.desktop`) still counts as stable VS Code.
  const vendorEntry = `${flatDir}/vendor-visual-studio-code.desktop`;
  const vendor = await scanDesktopApps({
    platform: 'linux',
    home: '/home/u',
    desktopDirs: [flatDir],
    registryApps: [],
    fs: fakeFs({
      dirs: [flatDir],
      files: { [vendorEntry]: 0o644 },
      texts: { [vendorEntry]: '[Desktop Entry]\nName=Visual Studio Code\nExec=/usr/bin/flatpak run com.visualstudio.code\n' },
    }),
    readElfArch: () => null,
    pathEnv: '',
    resolveCommand: () => null,
  });
  assert.equal(vendor.installed.find((a) => a.id === 'vscode')?.installPath, path.normalize(vendorEntry));

  const none = await scanDesktopApps({ platform: 'linux', home: '/nonexistent-home-637', desktopDirs: [], registryApps: [], fs: fakeFs(), pathEnv: '', resolveCommand: () => null });
  assert.equal(none.installed.length, 0);
  assert.equal(none.apps.length, DESKTOP_CATALOG.length);
});

// ── 3. Linux installers and manual platforms ─────────────────────────────────

test('flatpak installs are validated: per-user, Flathub, reverse-DNS app id only', () => {
  const ok = validateInstallAction({ cmd: 'flatpak', args: ['install', '--user', '-y', 'flathub', 'dev.zed.Zed'] });
  assert.deepEqual(ok, { label: 'flatpak install --user -y flathub dev.zed.Zed', cmd: 'flatpak', args: ['install', '--user', '-y', 'flathub', 'dev.zed.Zed'] });
  for (const args of [
    ['install', '-y', 'flathub', 'dev.zed.Zed'],
    ['install', '--system', '-y', 'flathub', 'dev.zed.Zed'],
    ['install', '--user', '-y', 'evil-remote', 'dev.zed.Zed'],
    ['install', '--user', '-y', 'flathub', 'https://x.example/a.flatpakref'],
    ['install', '--user', '-y', 'flathub', 'zed'],
    ['install', '--user', '-y', 'flathub', '--from=dev.zed.Zed'],
  ]) {
    assert.equal(validateInstallAction({ cmd: 'flatpak', args }), null, args.join(' '));
  }
});

test('registry apps: every listed platform has an installer or is marked manual', () => {
  const validated = validateRegistryPayload(REGISTRY);
  for (const a of validated.apps) {
    const manual = new Set(a.manualPlatforms || []);
    for (const pl of (a.platforms || []).filter((p) => p !== 'wsl')) {
      const act = resolveRegistryInstallAction(a, 'app', { platform: pl, brewCmd: 'brew' });
      assert.equal(Boolean(act.cmd), !manual.has(pl), `${a.id} on ${pl}: installer ${act.label}, manual ${manual.has(pl)}`);
    }
    for (const pl of manual) assert.ok(a.platforms.includes(pl), `${a.id}: manual platform ${pl} is listed`);
  }
  for (const id of ['app-opencode-desktop', 'app-goose-desktop', 'app-antigravity', 'app-superlogical-rex']) {
    const a = validated.apps.find((x) => x.id === id);
    assert.deepEqual(a.manualPlatforms, a.platforms.filter((p) => p !== 'wsl'), id);
  }
  // Linux installers were added where one exists.
  const zed = validated.apps.find((x) => x.id === 'app-zed');
  assert.equal(resolveRegistryInstallAction(zed, 'app', { platform: 'linux' }).label, 'flatpak install --user -y flathub dev.zed.Zed');
  assert.equal(resolveRegistryInstallAction(zed, 'app', { platform: 'darwin', brewCmd: 'brew' }).cmd, 'brew');
  assert.equal(resolveRegistryInstallAction(zed, 'app', { platform: 'win32' }).cmd, 'winget');
  const ollama = validated.apps.find((x) => x.id === 'app-ollama');
  assert.equal(resolveRegistryInstallAction(ollama, 'app', { platform: 'linux', brewCmd: 'brew' }).label, 'brew install ollama');
});

test('a flatpak-only installLinux supports Linux and nothing else', () => {
  const entry = { id: 'app-x', installLinux: { cmd: 'flatpak', args: ['install', '--user', '-y', 'flathub', 'org.x.X'] } };
  assert.equal(isEntrySupportedInEnvironment(entry, 'app', { platform: 'linux' }), true);
  assert.equal(isEntrySupportedInEnvironment(entry, 'app', { platform: 'darwin' }), false);
  assert.equal(isEntrySupportedInEnvironment(entry, 'app', { platform: 'win32' }), false);
  // A bad manualPlatforms value is dropped, a good one kept.
  const v = validateRegistryPayload({ schemaVersion: 2, apps: [{ id: 'app-y', name: 'Y', platforms: ['linux'], manualPlatforms: ['linux'], macAppNames: ['Y.app', '../z.app'] }, { id: 'app-z', name: 'Z', manualPlatforms: ['beos'] }] });
  assert.deepEqual(v.apps[0].manualPlatforms, ['linux']);
  assert.deepEqual(v.apps[0].macAppNames, ['Y.app']);
  assert.equal(v.apps[1].manualPlatforms, undefined);
});

test('manual app install: points at the download, then rescans when the user confirms', async () => {
  const goose = { ...regApp('app-goose-desktop'), defaultInstall: { label: 'Download', cmd: null, args: [] } };
  const found = { installed: [{ id: 'goose-desktop', installPath: '/Applications/Goose.app', version: '1.2.0' }] };
  const ctx = (argv = []) => createCliContext(parseCliArgs(['install', goose.id, ...argv]));

  const later = await capture(() => runManualAppInstall(ctx(), goose, { scan: async () => assert.fail('no rescan without a prompt'), canPrompt: () => false }));
  assert.equal(later.exitCode, 1);
  assert.match(later.out, /Download and install it from https:\/\/goose-docs\.ai\//);
  assert.match(later.out, /Run hm install app-goose-desktop again/);

  const confirmed = await capture(() => runManualAppInstall(ctx(), goose, { scan: async () => found, canPrompt: () => true, confirm: async () => true }));
  assert.equal(confirmed.exitCode, 0);
  assert.match(confirmed.out, /Verified: Goose Desktop is installed \(\/Applications\/Goose\.app, v1\.2\.0\)/);

  const notYet = await capture(() => runManualAppInstall(ctx(), goose, { scan: async () => ({ installed: [] }), canPrompt: () => true, confirm: async () => true }));
  assert.equal(notYet.exitCode, 1);
  assert.match(notYet.err, /was not found/);

  // --no-input never prompts; --json reports the verify command.
  // --quiet still says why it failed, on stderr.
  const quiet = await capture(() => runManualAppInstall(ctx(['--quiet']), goose, { scan: async () => assert.fail('no rescan'), quiet: true, canPrompt: () => false }));
  assert.equal(quiet.out, '');
  assert.match(quiet.err, /needs a manual install: download it from https:\/\/goose-docs\.ai\//);

  const json = await capture(() => runManualAppInstall(ctx(['--json', '--no-input']), goose, { scan: async () => found, isJson: true, canPrompt: () => true, confirm: async () => assert.fail('no prompt') }));
  const body = JSON.parse(json.out);
  assert.equal(body.manualInstall, true);
  assert.equal(body.verifyCommand, 'hm install app-goose-desktop');
  assert.equal(body.ok, false);
});

test('app install verification: a rescan finds the app by its desktop id', async () => {
  const zed = regApp('app-zed');
  const scan = async () => ({ installed: [{ id: 'zed-editor', installPath: '/Applications/Zed.app', version: '0.200.0', source: 'brew' }] });
  assert.equal((await findInstalledDesktopApp(zed, scan)).installPath, '/Applications/Zed.app');
  assert.deepEqual(await verifyDesktopAppInstall(zed, scan), { verified: true, installPath: '/Applications/Zed.app', version: '0.200.0', source: 'brew' });
  assert.equal((await verifyDesktopAppInstall(zed, async () => ({ installed: [] }))).verified, false);
  assert.equal(await findInstalledDesktopApp(zed, async () => { throw new Error('scan failed'); }), null);
  // A headless companion server is not the desktop GUI app (`app-superlogical-rex`).
  assert.equal(await findInstalledDesktopApp(regApp('app-superlogical-rex'), async () => ({ installed: [{ id: 'superlogical-rex', headless: true }] }), { platform: 'darwin', isWsl: false }), null);
  assert.equal(await findInstalledDesktopApp(regApp('app-superlogical-rex'), async () => ({ installed: [{ id: 'superlogical-rex', headless: true }] }), { platform: 'win32', isWsl: false }), null);
  assert.equal(await findInstalledDesktopApp(regApp('app-superlogical-rex'), async () => ({ installed: [{ id: 'superlogical-rex', headless: true }] }), { platform: 'linux', isWsl: false }), null);
});

// ── 4. Uninstall: desktop apps ───────────────────────────────────────────────

test('app uninstall dispatches to the owning manager per platform', () => {
  const zed = regApp('app-zed');
  const mac = { id: 'zed-editor', installed: true, installPath: '/Applications/Zed.app', source: '/Applications' };
  // Homebrew moves the declared app to its appdir and leaves `Caskroom/<token>/<version>/<source>` as a link to it.
  const room = '/opt/homebrew/Caskroom/zed';
  const meta = (appdir) => ({
    [`${room}/.metadata/INSTALL_RECEIPT.json`]: JSON.stringify({ source: { version: '0.200.0' }, uninstall_artifacts: [{ app: ['Zed.app'] }] }),
    [`${room}/.metadata/config.json`]: JSON.stringify({ default: { appdir } }),
  });
  const caskFs = (appdir, links = { [`${room}/0.200.0/Zed.app`]: `${appdir}/Zed.app` }, texts = meta(appdir)) =>
    fakeFs({ dirs: [room, '/Applications/Zed.app', '/Users/u/Applications/Zed.app'], links, texts });
  const cask = resolveAppUninstallAction(zed, mac, { platform: 'darwin', fs: caskFs('/Applications') });
  assert.equal(cask.status, 'uninstall');
  assert.deepEqual(cask.action, { cmd: '/opt/homebrew/bin/brew', args: ['uninstall', '--cask', 'zed'], label: 'brew uninstall --cask zed' });
  // The cask owns another copy (custom --appdir): name only the scanned bundle, never the cask.
  const other = 'Homebrew cask zed did not install /Applications/Zed.app; move /Applications/Zed.app to the Trash';
  assert.equal(resolveAppUninstallAction(zed, mac, { platform: 'darwin', fs: caskFs('/Users/u/Applications') }).reason, other);
  // Intel Homebrew can own the scanned copy while Apple silicon Homebrew owns another one.
  const intel = '/usr/local/Caskroom/zed';
  const twoFs = fakeFs({
    dirs: [room, intel, '/Applications/Zed.app', '/Users/u/Applications/Zed.app'],
    links: { [`${room}/0.200.0/Zed.app`]: '/Users/u/Applications/Zed.app', [`${intel}/0.200.0/Zed.app`]: '/Applications/Zed.app' },
    texts: { ...meta('/Users/u/Applications'), ...Object.fromEntries(Object.entries(meta('/Applications')).map(([k, v]) => [k.replace(room, intel), v])) },
  });
  assert.equal(resolveAppUninstallAction(zed, mac, { platform: 'darwin', fs: twoFs }).action?.cmd, '/usr/local/bin/brew');
  // A stale version, or a link the cask does not declare, never proves ownership.
  const extra = { [`${room}/0.200.0/Zed.app`]: '/Users/u/Applications/Zed.app', [`${room}/0.199.0/Zed.app`]: '/Applications/Zed.app', [`${room}/0.200.0/Other.app`]: '/Applications/Zed.app' };
  assert.equal(resolveAppUninstallAction(zed, mac, { platform: 'darwin', fs: caskFs('/Users/u/Applications', extra) }).reason, other);
  // Ownership is unknown (an entry that is not a link, no receipt, a link that is not the declared target, or a
  // spelling hm cannot stat): hm names the check, never the Trash or the cask.
  const unknown = 'hm cannot read the Homebrew records of cask zed; run `brew list --cask zed` to check that it owns /Applications/Zed.app before you remove it';
  assert.equal(resolveAppUninstallAction(zed, mac, { platform: 'darwin', fs: caskFs('/Applications', {}) }).reason, unknown);
  assert.equal(resolveAppUninstallAction(zed, mac, { platform: 'darwin', fs: caskFs('/Applications', undefined, {}) }).reason, unknown);
  assert.equal(resolveAppUninstallAction(zed, mac, { platform: 'darwin', fs: caskFs('/Applications', { [`${room}/0.200.0/Zed.app`]: '/tmp/Zed.app' }) }).reason, unknown);
  assert.equal(resolveAppUninstallAction(zed, mac, { platform: 'darwin', fs: caskFs('/applications') }).reason, unknown);
  // File identity uses BigInt IDs: 64-bit inode numbers that differ only above 2^53 are different bundles.
  const inoFs = (scannedIno) => {
    const base = caskFs('/Users/u/Applications');
    const stat = base.statSync;
    return { ...base, statSync: (p, o) => (o?.bigint ? { ...stat(p), dev: 1n, ino: p.startsWith('/Users/') ? 2n ** 60n : scannedIno } : stat(p)) };
  };
  assert.equal(resolveAppUninstallAction(zed, mac, { platform: 'darwin', fs: inoFs(2n ** 60n + 1n) }).reason, other);
  assert.equal(resolveAppUninstallAction(zed, mac, { platform: 'darwin', fs: inoFs(2n ** 60n) }).status, 'uninstall');
  // `brew install --cask --appdir` records the override as `explicit.appdir`, which wins over the default.
  const explicitMeta = { ...meta('/Applications'), [`${room}/.metadata/config.json`]: JSON.stringify({ default: { appdir: '/Users/u/Applications' }, explicit: { appdir: '/Applications' } }) };
  assert.equal(resolveAppUninstallAction(zed, mac, { platform: 'darwin', fs: caskFs('/Applications', undefined, explicitMeta) }).status, 'uninstall');
  const dragged = resolveAppUninstallAction(zed, mac, { platform: 'darwin', fs: fakeFs() });
  assert.equal(dragged.status, 'manual');
  assert.match(dragged.reason, /not a Homebrew cask; move it to the Trash/);

  // winget is bound to the scope of the detected copy; a copy hm cannot place is manual.
  const win = resolveAppUninstallAction(zed, { ...mac, installPath: 'C:\\Users\\u\\AppData\\Local\\Programs\\Zed\\Zed.exe' }, { platform: 'win32', fs: fakeFs() });
  assert.deepEqual(win.action, { cmd: 'winget', args: ['uninstall', '--id', 'ZedIndustries.Zed', '-e', '--scope', 'user'], label: 'winget uninstall --id ZedIndustries.Zed -e --scope user' });
  assert.equal(resolveAppUninstallAction(zed, { ...mac, installPath: 'C:/Program Files/Zed/Zed.exe' }, { platform: 'win32', fs: fakeFs() }).action.args.at(-1), 'machine');
  assert.equal(resolveAppUninstallAction(zed, { ...mac, installPath: 'D:/Tools/Zed/Zed.exe' }, { platform: 'win32', fs: fakeFs() }).status, 'manual');
  assert.equal(resolveAppUninstallAction(regApp('app-goose-desktop'), mac, { platform: 'win32', fs: fakeFs() }).status, 'manual');
  // VS Code Insiders is not the stable winget package: manual, never `winget uninstall Microsoft.VisualStudioCode`.
  const ins = resolveAppUninstallAction(regApp('app-vscode'), { ...mac, installPath: 'C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code Insiders\\Code - Insiders.exe' }, { platform: 'win32', fs: fakeFs() });
  assert.equal(ins.status, 'manual');
  const stableWin = resolveAppUninstallAction(regApp('app-vscode'), { ...mac, installPath: 'C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe' }, { platform: 'win32', fs: fakeFs() });
  assert.equal(stableWin.action?.args[2], 'Microsoft.VisualStudioCode');

  const home = '/home/u';
  const flat = resolveAppUninstallAction(zed, { ...mac, installPath: '/home/u/.local/share/flatpak/exports/share/applications/dev.zed.Zed.desktop' }, { platform: 'linux', homeDir: home, fs: fakeFs({ dirs: ['/home/u/.local/share/flatpak/app/dev.zed.Zed'] }) });
  assert.deepEqual(flat.action?.args, ['uninstall', '--user', '-y', 'dev.zed.Zed']);
  // A system-wide Flatpak (no per-user app dir) needs root: manual.
  assert.equal(resolveAppUninstallAction(zed, { ...mac, installPath: '/usr/bin/zed' }, { platform: 'linux', homeDir: home, fs: fakeFs() }).status, 'manual');
  // The scan picked a different copy (/usr/bin): the user Flatpak is never removed in its place.
  // Another edition's exported launcher (`<appId>.insiders.desktop`) is not this Flatpak.
  const insFlat = resolveAppUninstallAction(regApp('app-vscode'), { ...mac, installPath: '/home/u/.local/share/flatpak/exports/share/applications/com.visualstudio.code.insiders.desktop' }, { platform: 'linux', homeDir: home, fs: fakeFs({ dirs: ['/home/u/.local/share/flatpak/app/com.visualstudio.code'] }) });
  assert.equal(insFlat.status, 'manual');
  const otherCopy = resolveAppUninstallAction(regApp('app-vscode'), { ...mac, installPath: '/usr/bin/code' }, { platform: 'linux', homeDir: home, fs: fakeFs({ dirs: ['/home/u/.local/share/flatpak/app/com.visualstudio.code'] }) });
  assert.equal(otherCopy.status, 'manual');
  const snap = resolveAppUninstallAction(regApp('app-vscode'), { ...mac, installPath: '/snap/bin/code', source: 'Snap' }, { platform: 'linux', homeDir: home, fs: fakeFs() });
  assert.match(snap.reason, /sudo snap remove/);
  const brew = resolveAppUninstallAction(regApp('app-ollama'), { ...mac, installPath: '/home/linuxbrew/.linuxbrew/bin/ollama' }, { platform: 'linux', homeDir: home, fs: fakeFs(), realpathSync: () => '/home/linuxbrew/.linuxbrew/Cellar/ollama/0.9.0/bin/ollama' });
  assert.deepEqual(brew.action, { cmd: '/home/linuxbrew/.linuxbrew/bin/brew', args: ['uninstall', 'ollama'], label: 'brew uninstall ollama' });
  assert.equal(resolveAppUninstallAction(zed, { ...mac, headless: true }, { platform: 'darwin', fs: fakeFs({ dirs: ['/opt/homebrew/Caskroom/zed'] }) }).status, 'manual');
});

function appPlanOpts(home, installed) {
  let scans = 0;
  return {
    homeDir: home,
    platform: 'darwin',
    fs: fakeFs({
      dirs: ['/opt/homebrew/Caskroom/claude'],
      links: { '/opt/homebrew/Caskroom/claude/1.0.0/Claude.app': '/Applications/Claude.app' },
      texts: {
        '/opt/homebrew/Caskroom/claude/.metadata/INSTALL_RECEIPT.json': JSON.stringify({ source: { version: '1.0.0' }, uninstall_artifacts: [{ app: ['Claude.app'] }] }),
        '/opt/homebrew/Caskroom/claude/.metadata/config.json': JSON.stringify({ default: { appdir: '/Applications' } }),
      },
    }),
    scanDesktop: async () => {
      scans++;
      return { installed: typeof installed === 'function' ? installed(scans) : installed };
    },
  };
}

test('app uninstall: dry-run plan, backup of the linked harness config, run, and rescan', async (t) => {
  const home = tmpDir(t);
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"theme":"dark"}');
  const app = { id: 'claude-desktop', harnessId: 'claude', installed: true, installPath: '/Applications/Claude.app', source: '/Applications', version: '1.0' };
  const item = regApp('app-claude-desktop');
  assert.equal(uninstallKindOf(item), 'app');
  assert.equal(uninstallRefusal(item), null);

  const opts = appPlanOpts(home, (n) => (n === 1 ? [app] : []));
  const plan = await planUninstall(item, opts);
  assert.equal(plan.hasWork, true);
  const pub = publicUninstallPlan(plan);
  assert.deepEqual(pub.app, { desktopId: 'claude-desktop', installed: true, installPath: '/Applications/Claude.app', source: '/Applications', version: '1.0' });
  assert.deepEqual(pub.backup, { harnesses: ['claude'] });
  assert.equal(pub.package.command, 'brew uninstall --cask claude');

  const snaps = [];
  const runs = [];
  const res = await applyUninstall(plan, {
    ...opts,
    snapshot: async (paths) => (snaps.push([...paths]), 'snap-637'),
    runCommand: async (cmd, args) => (runs.push([cmd, ...args]), { ok: true, code: 0 }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.backupId, 'snap-637');
  assert.ok(snaps[0].some((p) => p.endsWith(path.join('.claude', 'settings.json'))), 'the Claude config is backed up');
  assert.deepEqual(runs, [['/opt/homebrew/bin/brew', 'uninstall', '--cask', 'claude']]);
  assert.equal(res.package.status, 'uninstalled');
});

test('app uninstall: a failed backup runs nothing; an app still there after exit 0 is an error', async (t) => {
  const home = tmpDir(t);
  const app = { id: 'claude-desktop', installed: true, installPath: '/Applications/Claude.app' };
  const item = regApp('app-claude-desktop');
  const opts = appPlanOpts(home, [app]);
  const plan = await planUninstall(item, opts);
  await assert.rejects(
    applyUninstall(plan, { ...opts, snapshot: async () => { throw new Error('backup store is full'); }, runCommand: async () => assert.fail('must not run') }),
    /backup store is full/
  );
  const still = await applyUninstall(plan, { ...opts, snapshot: async () => null, runCommand: async () => ({ ok: true, code: 0 }) });
  assert.equal(still.ok, false);
  assert.equal(still.package.status, 'error');
  assert.match(still.package.reason, /still there/);

  const failed = await applyUninstall(plan, { ...opts, snapshot: async () => null, runCommand: async () => ({ ok: false, code: 3 }) });
  assert.equal(failed.package.status, 'error');
  assert.match(failed.package.reason, /exited with code 3/);

  // A rescan that fails after exit 0 is not a confirmed removal.
  const unverified = await applyUninstall(plan, { ...opts, scanDesktop: async () => { throw new Error('scan crashed'); }, snapshot: async () => null, runCommand: async () => ({ ok: true, code: 0 }) });
  assert.equal(unverified.ok, false);
  assert.match(unverified.package.reason, /could not rescan to confirm the removal \(scan crashed\)/);

  // Another copy found by the rescan is reported, not mistaken for the removed one.
  const other = await applyUninstall(plan, { ...opts, scanDesktop: async () => ({ installed: [{ ...app, installPath: '/Users/u/Applications/Claude.app' }] }), snapshot: async () => null, runCommand: async () => ({ ok: true, code: 0 }) });
  assert.equal(other.ok, true);
  assert.match(other.package.note, /another copy remains at \/Users\/u\/Applications\/Claude\.app/);
  // An MSIX app needs the MSIX inventory to prove removal.
  const msixPlan = { ...plan, app: { ...plan.app, source: 'MSIX Store' } };
  const msix = await applyUninstall(msixPlan, { ...opts, scanDesktop: async () => ({ installed: [], appxAvailable: false }), snapshot: async () => null, runCommand: async () => ({ ok: true, code: 0 }) });
  assert.match(msix.package.reason, /MSIX package query was unavailable/);
  // #1446: switching metadata sources changes the reported path, not the installed MSIX identity.
  const family = 'Claude_pzs8sxrjxfjjc';
  const location = 'C:\\Program Files\\WindowsApps\\Claude_19.39161.4.0_arm64__pzs8sxrjxfjjc';
  for (const [before, after, appxAvailable] of [[location, family, false], [family, location, true]]) {
    const installed = [{ ...app, source: 'MSIX Store', installPath: after }];
    const result = await applyUninstall({ ...msixPlan, app: { ...msixPlan.app, _installPath: before } }, {
      ...opts, scanDesktop: async () => ({ installed, appxAvailable }),
      snapshot: async () => null, runCommand: async () => ({ ok: true, code: 0 }),
    });
    assert.equal(result.package.status, 'error');
    assert.match(result.package.reason, appxAvailable ? /still there/ : /MSIX package query was unavailable/);
  }
  const fromRegistry = await planUninstall(item, appPlanOpts(home, [
    { ...app, source: 'MSIX Store', installPath: family, appxFamilyName: family },
  ]));
  assert.equal(fromRegistry.app._appxFamilyName, family);
  assert.equal('_appxFamilyName' in publicUninstallPlan(fromRegistry).app, false);
  for (const [appxFamilyName, ok] of [[family.toUpperCase(), false], ['Other_aaaaaaaaaaaaa', true]]) {
    const remaining = { ...app, source: 'MSIX Store', installPath: location, appxFamilyName };
    const result = await applyUninstall({ ...msixPlan, app: fromRegistry.app }, {
      ...opts, scanDesktop: async () => ({ installed: [remaining], appxAvailable: true }),
      snapshot: async () => null, runCommand: async () => ({ ok: true, code: 0 }),
    });
    assert.equal(result.ok, ok);
    if (ok) assert.match(result.package.note, /another copy remains/);
  }
  // #1445: AppModel reports a family, PowerShell reports the same package's installation directory.
  const familyPlan = { ...msixPlan, app: { ...msixPlan.app, _installPath: 'Claude_pzs8sxrjxfjjc' } };
  const unchanged = await applyUninstall(familyPlan, {
    ...opts, snapshot: async () => null, runCommand: async () => ({ ok: true, code: 0 }),
    scanDesktop: async () => ({ appxAvailable: true, installed: [{
      ...app, source: 'MSIX Store', installPath: 'D:\\Program Files\\WindowsApps\\Claude_19.39161.4.0_arm64__pzs8sxrjxfjjc',
    }] }),
  });
  assert.equal(unchanged.package.status, 'error');
  assert.match(unchanged.package.reason, /still there/);
  assert.equal(JSON.stringify(publicUninstallPlan(plan)).includes('_installPath'), false);

  const missing = await planUninstall(item, appPlanOpts(home, []));
  assert.equal(missing.hasWork, false);
  assert.equal(missing.package.status, 'not-found');
});

// ── 5. Uninstall: harnesses ──────────────────────────────────────────────────

test('harness uninstall: npm package that owns the active command, after a harness backup', async (t) => {
  const home = tmpDir(t);
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'settings.json'), '{}');
  const item = { id: 'gemini', name: 'Gemini CLI', _kind: 'cli' };
  assert.equal(uninstallKindOf(item), 'harness');
  assert.equal(uninstallRefusal(item), null);
  let gone = false;
  const opts = {
    homeDir: home,
    resolveCommand: (cmd) => (cmd === 'gemini' && !gone ? '/prefix/bin/gemini' : null),
    classify: () => 'npm',
    realpathSync: () => '/prefix/lib/node_modules/@google/gemini-cli/dist/index.js',
  };
  const plan = await planUninstall(item, opts);
  assert.equal(plan.hasWork, true);
  assert.equal(plan.package.action.label, 'npm uninstall -g --prefix /prefix @google/gemini-cli');
  assert.deepEqual(plan.package.action.args, ['uninstall', '-g', '--prefix', '/prefix', '@google/gemini-cli']);
  assert.deepEqual(publicUninstallPlan(plan).backup, { harnesses: ['gemini'] });
  const snaps = [];
  const res = await applyUninstall(plan, {
    ...opts,
    snapshot: async (paths) => (snaps.push([...paths]), 'snap-h'),
    resolveCommandOutsideCheckout: (cmd) => ({ ok: true, path: `/safe/${cmd}`, cwd: '/safe' }),
    runCommand: async () => ((gone = true), { ok: true, code: 0 }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.backupId, 'snap-h');
  assert.ok(snaps[0].some((p) => p.includes(`${path.sep}.gemini${path.sep}`)));
});

test('harness uninstall: the active npm package of several, Homebrew casks, winget, and vendor installers', async () => {
  const npmOpts = (real) => ({ resolveCommand: (cmd) => (cmd === 'opencode' ? '/p/bin/opencode' : null), classify: () => 'npm', realpathSync: () => real });
  const narrowed = await planUninstall({ id: 'opencode', _kind: 'cli' }, npmOpts('/p/lib/node_modules/opencode-ai/bin/opencode'));
  assert.equal(narrowed.package.action.label, 'npm uninstall -g --prefix /p opencode-ai');
  // A project's `node_modules/.bin` on PATH is not a global install: no `--prefix <project>` guess.
  const local = await planUninstall(
    { id: 'gemini', _kind: 'cli' },
    { platform: 'linux', homeDir: '/home/demo', resolveCommand: () => '/home/demo/project/node_modules/.bin/gemini', classify: () => 'npm', realpathSync: () => '/home/demo/project/node_modules/@google/gemini-cli/dist/index.js' },
  );
  assert.equal(local.package.status, 'manual');
  assert.equal(local.package.action, null);
  assert.equal(local.package.reason, '~/project/node_modules/.bin/gemini comes from the project in ~/project, not a global install; remove it there with `npm uninstall @google/gemini-cli`');
  // A project directory named `lib` is still a project, not the global prefix above it.
  const libProject = await planUninstall(
    { id: 'gemini', _kind: 'cli' },
    { platform: 'linux', homeDir: '/home/demo', resolveCommand: () => '/work/lib/node_modules/.bin/gemini', classify: () => 'npm', realpathSync: () => '/work/lib/node_modules/@google/gemini-cli/dist/index.js' },
  );
  assert.equal(libProject.package.action, null);
  assert.match(libProject.package.reason, /comes from the project in \/work\/lib,/);
  // One catalog package, but another package owns the active command: manual, never a guess.
  const foreign = await planUninstall({ id: 'gemini', _kind: 'cli' }, { resolveCommand: () => '/p/bin/gemini', classify: () => 'npm', realpathSync: () => '/p/lib/node_modules/other-gemini/cli.js' });
  assert.equal(foreign.hasWork, false);
  // A catalog uv installer (Aider) is reversed through uv.
  const aider = await planUninstall({ id: 'aider', _kind: 'cli' }, { resolveCommand: () => '/home/u/.local/bin/aider', classify: () => 'uv', realpathSync: (p) => p });
  assert.equal(aider.package.action?.label, 'uv tool uninstall aider-chat');
  // Several packages could own the command and nothing names one: manual, never both.
  const unknown = await planUninstall({ id: 'opencode', _kind: 'cli' }, npmOpts('/p/bin/opencode'));
  assert.equal(unknown.hasWork, false);
  assert.match(unknown.package.reason, /cannot tell which of @opencode\/cli, opencode-ai owns/);
  // A Windows npm shim resolves to itself; its text names the package.
  const shim = await planUninstall(
    { id: 'pi', _kind: 'cli' },
    {
      platform: 'win32',
      homeDir: 'C:/Users/u',
      resolveCommand: () => 'C:/Users/u/AppData/Roaming/npm/pi.cmd',
      classify: () => 'npm',
      realpathSync: (p) => p,
      readShim: () => '@IF EXIST "%~dp0\\node.exe" ( "%~dp0\\node.exe" "%~dp0\\node_modules\\@mariozechner\\pi-coding-agent\\dist\\cli.js" %* )',
    }
  );
  assert.equal(shim.package.action.label, 'npm uninstall -g --prefix ~/AppData/Roaming/npm @mariozechner/pi-coding-agent');
  assert.equal(shim.package.action.args[3], 'C:/Users/u/AppData/Roaming/npm');

  const cask = await planUninstall({ id: 'claude', _kind: 'cli' }, { resolveCommand: () => '/opt/homebrew/bin/claude', classify: () => 'brew', realpathSync: () => '/opt/homebrew/Caskroom/claude-code/2.0.0/claude' });
  assert.deepEqual(cask.package.action, { cmd: '/opt/homebrew/bin/brew', args: ['uninstall', '--cask', 'claude-code'], label: 'brew uninstall --cask claude-code' });
  // Another cask's directory is never taken as this harness's cask.
  const other = await planUninstall({ id: 'claude', _kind: 'cli' }, { resolveCommand: () => '/opt/homebrew/bin/claude', classify: () => 'brew', realpathSync: () => '/opt/homebrew/Caskroom/other/1/claude' });
  assert.equal(other.package.status, 'manual');

  const winget = await planUninstall({ id: 'codex', _kind: 'cli' }, { platform: 'win32', resolveCommand: () => 'C:/Users/u/AppData/Local/Microsoft/WinGet/Links/codex.exe', classify: () => 'winget', realpathSync: (p) => p });
  assert.equal(winget.package.action.label, 'winget uninstall --id OpenAI.Codex -e');

  const vendor = await planUninstall({ id: 'claude', _kind: 'cli' }, { homeDir: '/home/u', resolveCommand: () => '/home/u/.local/bin/claude', classify: () => 'user-bin', realpathSync: (p) => p });
  assert.equal(vendor.hasWork, false);
  assert.match(vendor.package.reason, /~\/\.local\/bin\/claude comes from the vendor installer; see https:\/\/claude\.ai\/code/);

  const absent = await planUninstall({ id: 'gemini', _kind: 'cli' }, { resolveCommand: () => null });
  assert.equal(absent.package.status, 'not-found');
  assert.equal(findHarnessEntry({ id: 'nope' }), null);
  // A distinct custom harness id is never planned as a built-in one.
  assert.equal(findHarnessEntry({ id: 'cli-gemini' }), null);
  assert.equal((await planUninstall({ id: 'cli-gemini', _kind: 'cli' }, { resolveCommand: () => '/p/bin/gemini' })).package.status, 'manual');
  assert.deepEqual(harnessPackageItem({ id: 'x', name: 'X', commands: ['x'], npmPackages: ['@a/x'], wingetId: 'A.X' }).installWin.args, ['install', '--id', 'A.X', '-e']);
  assert.match(uninstallRefusal({ id: 'hm', _kind: 'cli' }), /does not uninstall itself/);
});

// ── 6. CLI and TUI surfaces ──────────────────────────────────────────────────

test('hm uninstall resolves desktop ids and harness ids', async () => {
  const registry = { getActiveRegistry: () => ({ apps: REGISTRY.apps, utilities: [], mcps: [], skills: [], lsps: [], harnesses: [] }) };
  const discover = { buildDiscoverCatalog: () => [], isEntrySupportedInEnvironment: () => true };
  const zed = await resolveUninstallTarget('zed-editor', { registry, discover, homeDir: '/nonexistent-637' });
  assert.equal(zed.item.id, 'app-zed');
  assert.equal(uninstallKindOf(zed.item), 'app');
  const gem = await resolveUninstallTarget('gemini', { registry, discover, homeDir: '/nonexistent-637' });
  assert.deepEqual(gem.item.npmPackages, ['@google/gemini-cli']);
  assert.equal(uninstallKindOf(gem.item), 'harness');
  assert.match(findCommandSpec('uninstall').summary, /desktop app, or harness/);
  // `cursor` is the harness id; the IDE is `app-cursor`.
  const discoverAlias = { buildDiscoverCatalog: () => [{ ...regApp('app-cursor'), aliases: ['cursor'] }], isEntrySupportedInEnvironment: () => true };
  const cursor = await resolveUninstallTarget('cursor', { registry, discover: discoverAlias, homeDir: '/nonexistent-637' });
  assert.equal(uninstallKindOf(cursor.item), 'harness');
  assert.equal(cursor.item.id, 'cursor');
});

test('hm uninstall <app> --dry-run --json previews the owning manager and the backup', async (t) => {
  const home = tmpDir(t);
  const prev = process.env.HM_CONFIG_DIR;
  process.env.HM_CONFIG_DIR = path.join(home, 'hm-config');
  t.after(() => (prev === undefined ? delete process.env.HM_CONFIG_DIR : (process.env.HM_CONFIG_DIR = prev)));
  const app = { id: 'claude-desktop', harnessId: 'claude', installed: true, installPath: '/Applications/Claude.app', source: '/Applications' };
  const deps = {
    homeDir: home,
    resolveTarget: async () => ({ item: regApp('app-claude-desktop') }),
    planOpts: appPlanOpts(home, [app]),
    snapshot: async () => assert.fail('dry run'),
    canPromptInteractively: () => false,
  };
  const r = await capture(() => cmdUninstall(createCliContext(parseCliArgs(['uninstall', 'app-claude-desktop', '--dry-run', '--json'])), deps));
  assert.equal(r.thrown, null, r.thrown?.message);
  const json = JSON.parse(r.out);
  assert.equal(json.kind, 'app');
  assert.equal(json.package.command, 'brew uninstall --cask claude');
  assert.deepEqual(json.backup, { harnesses: ['claude'] });

  const text = await capture(() => cmdUninstall(createCliContext(parseCliArgs(['uninstall', 'app-claude-desktop', '--dry-run'])), deps));
  assert.match(text.out, /App: {5}\/Applications\/Claude\.app/);
  assert.match(text.out, /Backup: {2}taken first \(claude config\)/);

  // A manual uninstall explains why and exits 1.
  const manual = await capture(() => cmdUninstall(createCliContext(parseCliArgs(['uninstall', 'app-claude-desktop', '--dry-run'])), { ...deps, planOpts: { ...appPlanOpts(home, [app]), fs: fakeFs() } }));
  assert.equal(manual.thrown?.code, 'MANUAL_UNINSTALL');
  assert.match(manual.thrown.message, /move it to the Trash/);
});

test('TUI: app and harness rows get the uninstall entry and map to targets', async () => {
  const catalog = [regApp('app-zed')];
  assert.equal(resolveTuiUninstallTarget({ itemKind: 'app', id: 'zed-editor', name: 'Zed' }, catalog).item.id, 'app-zed');
  const adhoc = resolveTuiUninstallTarget({ itemKind: 'app', id: 'acme', name: 'Acme', registryId: 'app-acme' }, catalog).item;
  assert.deepEqual([adhoc.id, adhoc.desktopId, adhoc.discoverKind], ['app-acme', 'acme', 'app']);
  const claude = resolveTuiUninstallTarget({ itemKind: 'cli', id: 'claude', name: 'Claude Code' }, catalog).item;
  assert.equal(uninstallKindOf(claude), 'harness');
  assert.deepEqual(claude.commands, ['claude']);
  assert.match(resolveTuiUninstallTarget({ itemKind: 'wsl-harness', id: 'claude' }, catalog).error, /cannot be uninstalled/);
  assert.equal(canOfferUninstall({ itemKind: 'app' }), true);
  assert.equal(canOfferUninstall({ itemKind: 'cli' }), true);
  assert.equal(canOfferUninstall({ discoverKind: 'app', alreadyInstalled: true }), true);
  assert.equal(canOfferUninstall({ discoverKind: 'tui', alreadyInstalled: false }), false);
  assert.equal(canOfferUninstall({ itemKind: 'wsl-harness' }), false);

  // The TUI service refuses an app with no automated uninstall and says why.
  const lines = [];
  const res = await runUninstall(regApp('app-claude-desktop'), (l) => lines.push(l), { ...appPlanOpts('/nonexistent-637', [{ id: 'claude-desktop', installed: true, installPath: '/Applications/Claude.app' }]), fs: fakeFs() });
  assert.equal(res.ok, false);
  assert.match(lines.join('\n'), /move it to the Trash/);
});
});

describe('desktop-catalog-214', () => {
const MOCK_PWSH = path.resolve('mock-pwsh');
const REGISTRY_JSON_PATH = fileURLToPath(new URL('../../catalog/registry.json', import.meta.url));

function makeTempDir(prefix = 'hm-214-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeScopedFs(rootDir, virtualExecutables = new Set()) {
  const absRoot = path.resolve(rootDir);
  const inside = (p) => {
    if (typeof p !== 'string') return false;
    const rel = path.relative(absRoot, path.resolve(p));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  const isVirtualExec = (p) => typeof p === 'string' && virtualExecutables.has(p.replace(/\\/g, '/'));
  return {
    constants: fs.constants,
    existsSync: (p) => (isVirtualExec(p) ? true : inside(p) ? fs.existsSync(p) : false),
    statSync: (p) => {
      if (isVirtualExec(p)) return { isFile: () => true, isDirectory: () => false, size: 16 };
      if (!inside(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return fs.statSync(p);
    },
    readdirSync: (p, o) => (inside(p) ? fs.readdirSync(p, o) : []),
    readFileSync: (p, o) => {
      if (!inside(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return fs.readFileSync(p, o);
    },
    openSync: (p, flags) => {
      if (!inside(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return fs.openSync(p, flags);
    },
    fstatSync: (fd) => fs.fstatSync(fd),
    readSync: (fd, buf, off, len, pos) => fs.readSync(fd, buf, off, len, pos),
    closeSync: (fd) => fs.closeSync(fd),
    accessSync: (p, mode) => {
      if (isVirtualExec(p)) return;
      if (!inside(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return fs.accessSync(p, mode);
    },
    realpathSync: (p) => {
      if (!inside(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return fs.realpathSync(p);
    },
  };
}

function makeThinMachO(cpuType) {
  const buf = Buffer.alloc(32);
  buf.writeUInt32BE(0xcffaedfe, 0); // MH_CIGAM_64
  buf.writeUInt32LE(cpuType, 4);
  return buf;
}

const CPU_TYPE_ARM64 = 0x0100000c;
const CPU_TYPE_X64 = 0x01000007;
const CPU_TYPE_PPC = 0x00000012;

function createFakeMacApp(dir, appName, { plistXml, executableName, binaryBuf } = {}) {
  const appPath = path.join(dir, appName);
  const contentsDir = path.join(appPath, 'Contents');
  fs.mkdirSync(contentsDir, { recursive: true });
  if (plistXml !== undefined) {
    fs.writeFileSync(path.join(contentsDir, 'Info.plist'), plistXml, 'utf8');
  }
  if (executableName) {
    const macOsDir = path.join(contentsDir, 'MacOS');
    fs.mkdirSync(macOsDir, { recursive: true });
    fs.writeFileSync(path.join(macOsDir, executableName), binaryBuf || makeThinMachO(CPU_TYPE_ARM64));
  }
  return appPath;
}

function makeEmptyWinExecCapture(appx = [], exeVersions = {}) {
  return async () => ({
    code: 0,
    stdout: JSON.stringify({ appxOk: true, appx, exeVersions }),
    stderr: '',
    timedOut: false,
    aborted: false,
    error: null,
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. Linux/WSL .desktop false positive fix for Claude Desktop & XDG semantics
// ═════════════════════════════════════════════════════════════════════════════

test('#214: Linux/WSL scanDesktopApps excludes claude-code-url-handler.desktop, CLI-only, and shell-wrapped claude entries', async () => {
  const tmp = makeTempDir('hm-214-linux-claude-');
  try {
    const appsDir = path.join(tmp, 'applications');
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(appsDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const claudeCliBin = path.join(binDir, 'claude');
    fs.writeFileSync(claudeCliBin, '#!/bin/sh\necho claude\n', { mode: 0o755 });

    // 1. Real-world Claude Code CLI URL handler created on Linux/WSL
    fs.writeFileSync(
      path.join(appsDir, 'claude-code-url-handler.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude Code URL Handler',
        `Exec="${claudeCliBin}" %u`,
        'NoDisplay=true',
        'MimeType=x-scheme-handler/claude-cli;',
      ].join('\n'),
      'utf8'
    );

    // 2. CLI-only claude.desktop without NoDisplay=true
    fs.writeFileSync(
      path.join(appsDir, 'claude-cli.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude',
        `Exec=${claudeCliBin}`,
      ].join('\n'),
      'utf8'
    );

    // 3. NoDisplay=true desktop entry even with claude-desktop name
    fs.writeFileSync(
      path.join(appsDir, 'claude-desktop-hidden.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude Desktop',
        'Exec=/opt/Claude/claude-desktop %u',
        'NoDisplay=true',
      ].join('\n'),
      'utf8'
    );

    // 4. Hidden=true desktop entry
    fs.writeFileSync(
      path.join(appsDir, 'claude-deleted.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude Desktop',
        'Exec=/opt/Claude/claude-desktop %u',
        'Hidden=true',
      ].join('\n'),
      'utf8'
    );

    // 5. env wrapper launching claude CLI
    fs.writeFileSync(
      path.join(appsDir, 'claude-env.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude',
        `Exec=env NODE_ENV=production ${claudeCliBin} --mcp`,
      ].join('\n'),
      'utf8'
    );

    // 6. Shell wrapper launching claude CLI (`sh -c 'exec claude --resume'`)
    fs.writeFileSync(
      path.join(appsDir, 'claude-sh.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude',
        "Exec=sh -c 'exec claude --resume'",
      ].join('\n'),
      'utf8'
    );

    // 7. env + bash -lc shell wrapper launching claude CLI
    fs.writeFileSync(
      path.join(appsDir, 'claude-env-bash.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude',
        "Exec=env FOO=1 bash -lc 'claude --resume'",
      ].join('\n'),
      'utf8'
    );

    // 8. xdg-open scheme launcher
    fs.writeFileSync(
      path.join(appsDir, 'claude-xdg.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude',
        'Exec=xdg-open claude-cli://open',
      ].join('\n'),
      'utf8'
    );

    // 9. Terminal=true CLI launcher
    fs.writeFileSync(
      path.join(appsDir, 'claude-term.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude',
        'Exec=/opt/Claude/claude-tui',
        'Terminal=true',
      ].join('\n'),
      'utf8'
    );

    const claudeEntry = DESKTOP_CATALOG.find((e) => e.id === 'claude-desktop');
    assert.ok(claudeEntry, 'claude-desktop must exist in DESKTOP_CATALOG');

    const res = await scanDesktopApps({
      platform: 'linux',
      home: tmp,
      desktopDirs: [appsDir],
      catalog: [claudeEntry],
      fs: makeScopedFs(tmp),
      pathEnv: '',
    });

    assert.equal(res.installed.length, 0, 'CLI/URL-handler/shell-wrapped .desktop entries must not match claude-desktop');
    assert.equal(res.apps[0].installed, false);
    assert.equal(res.apps[0].archNote, null);
    assert.equal(res.apps[0].arm64Note, null);
  } finally {
    rmTemp(tmp);
  }
});

test('#214: Linux scanDesktopApps detects genuine claude-desktop .desktop and XDG Hidden=true user overrides mask system entries', async () => {
  const tmp = makeTempDir('hm-214-linux-claude-real-');
  try {
    const userAppsDir = path.join(tmp, 'user-applications');
    const sysAppsDir = path.join(tmp, 'sys-applications');
    const optDir = path.join(tmp, 'opt', 'Claude');
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(userAppsDir, { recursive: true });
    fs.mkdirSync(sysAppsDir, { recursive: true });
    fs.mkdirSync(optDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const claudeCliBin = path.join(binDir, 'claude');
    const claudeDesktopBin = path.join(optDir, 'claude-desktop');
    fs.writeFileSync(claudeCliBin, '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(claudeDesktopBin, '#!/bin/sh\n', { mode: 0o755 });

    // URL handler listed first alphabetically in user dir
    fs.writeFileSync(
      path.join(userAppsDir, 'a-claude-code-url-handler.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude Code URL Handler',
        `Exec="${claudeCliBin}" %u`,
        'NoDisplay=true',
      ].join('\n'),
      'utf8'
    );

    // Genuine Claude Desktop entry in system dir (with a Desktop Action section that must not affect [Desktop Entry])
    fs.writeFileSync(
      path.join(sysAppsDir, 'claude-desktop.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude',
        `Exec="${claudeDesktopBin}" %u`,
        'Terminal=false',
        '',
        '[Desktop Action new-window]',
        'Name=New Window',
        `Exec="${claudeDesktopBin}" --new-window`,
        'NoDisplay=true',
      ].join('\n'),
      'utf8'
    );

    const claudeEntry = DESKTOP_CATALOG.find((e) => e.id === 'claude-desktop');
    const res = await scanDesktopApps({
      platform: 'linux',
      home: tmp,
      desktopDirs: [userAppsDir, sysAppsDir],
      catalog: [claudeEntry],
      fs: makeScopedFs(tmp),
      pathEnv: '',
    });

    assert.equal(res.installed.length, 1);
    assert.equal(res.installed[0].id, 'claude-desktop');
    assert.equal(res.installed[0].installPath, claudeDesktopBin);
    assert.equal(res.installed[0].launchAction?.type, 'exe');
    assert.equal(res.installed[0].launchAction?.exePath, claudeDesktopBin);

    // XDG spec: user-level Hidden=true override with same desktop ID must mask system claude-desktop.desktop
    fs.writeFileSync(
      path.join(userAppsDir, 'claude-desktop.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Claude',
        'Hidden=true',
      ].join('\n'),
      'utf8'
    );

    const maskedRes = await scanDesktopApps({
      platform: 'linux',
      home: tmp,
      desktopDirs: [userAppsDir, sysAppsDir],
      catalog: [claudeEntry],
      fs: makeScopedFs(tmp),
      pathEnv: '',
    });
    assert.equal(maskedRes.installed.length, 0, 'User-level Hidden=true override must mask lower-priority system entry');
  } finally {
    rmTemp(tmp);
  }
});

test('#214: selectLinuxDesktopEntry scopes NoDisplay/CLI checks to claude-desktop and accepts Flatpak & GUI shell wrappers', () => {
  const claudeSpec = { desktopRe: /claude/i };
  const rejected = selectLinuxDesktopEntry(
    'claude-desktop',
    claudeSpec,
    [
      {
        file: 'claude-code-url-handler.desktop',
        name: 'Claude Code URL Handler',
        execBin: '/home/dev/.local/bin/claude',
        path: '/home/dev/.local/share/applications/claude-code-url-handler.desktop',
        noDisplay: true,
        source: 'Desktop (.desktop)',
      },
      {
        file: 'claude-sh.desktop',
        name: 'Claude',
        execBin: 'sh',
        execArgs: ['-c', 'exec claude --resume'],
        execHasArgs: true,
        path: '/usr/share/applications/claude-sh.desktop',
        source: 'Desktop (.desktop)',
      },
    ],
    { fs: { existsSync: () => true } }
  );
  assert.equal(rejected, null);

  const flatpak = selectLinuxDesktopEntry(
    'claude-desktop',
    claudeSpec,
    [
      {
        file: 'com.anthropic.Claude.desktop',
        name: 'Claude',
        execBin: 'flatpak',
        execArgs: ['run', 'com.anthropic.Claude'],
        execHasArgs: true,
        path: '/var/lib/flatpak/exports/share/applications/com.anthropic.Claude.desktop',
        source: 'Flatpak',
      },
    ],
    { fs: { existsSync: () => false } }
  );
  assert.ok(flatpak, 'Flatpak Claude Desktop entry must still be accepted');
  assert.equal(flatpak.source, 'Flatpak');
  assert.equal(flatpak.needsDesktopLauncher, true);

  const guiShell = selectLinuxDesktopEntry(
    'claude-desktop',
    claudeSpec,
    [
      {
        file: 'claude-desktop.desktop',
        name: 'Claude',
        execBin: 'sh',
        execArgs: ['-c', 'exec /opt/Claude/claude-desktop "$@"'],
        execHasArgs: true,
        path: '/usr/share/applications/claude-desktop.desktop',
        source: 'Desktop (.desktop)',
      },
    ],
    { fs: { existsSync: () => false } }
  );
  assert.ok(guiShell, 'Shell wrapper explicitly launching claude-desktop GUI binary must be accepted');

  // Non-claude apps (e.g., Ghostty Flatpak with NoDisplay=true) must NOT be globally skipped
  const ghosttyNoDisplay = selectLinuxDesktopEntry(
    'ghostty',
    { desktopRe: /(?:^|[-.])ghostty(?:\.desktop|$)|^ghostty\b/i },
    [
      {
        file: 'com.mitchellh.ghostty.desktop',
        name: 'Ghostty',
        execBin: 'flatpak',
        execArgs: ['run', 'com.mitchellh.ghostty'],
        execHasArgs: true,
        noDisplay: true,
        path: '/var/lib/flatpak/exports/share/applications/com.mitchellh.ghostty.desktop',
        source: 'Flatpak',
      },
    ],
    { fs: { existsSync: () => false } }
  );
  assert.ok(ghosttyNoDisplay, 'Non-claude desktop apps with NoDisplay=true must not be skipped globally');
  assert.equal(ghosttyNoDisplay.source, 'Flatpak');
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. Ghostty, Superlogical Rex, and broadened ChatGPT Desktop
// ═════════════════════════════════════════════════════════════════════════════

test('#214: DESKTOP_CATALOG includes ghostty, superlogical-rex, and verified MSIX chatgpt-desktop', () => {
  const byId = new Map(DESKTOP_CATALOG.map((e) => [e.id, e]));

  const ghostty = byId.get('ghostty');
  assert.ok(ghostty, 'ghostty must be in DESKTOP_CATALOG');
  assert.equal(ghostty.name, 'Ghostty');
  assert.ok(ghostty.macAppNames.includes('Ghostty.app'));
  assert.ok(Array.isArray(ghostty.macBundleIds) && ghostty.macBundleIds.includes('com.mitchellh.ghostty'));
  assert.ok(Array.isArray(ghostty.processNames) && ghostty.processNames.includes('ghostty'));
  assert.equal(ghostty.homepage, 'https://ghostty.org');

  const rex = byId.get('superlogical-rex');
  assert.ok(rex, 'superlogical-rex must be in DESKTOP_CATALOG');
  assert.equal(rex.name, 'Superlogical Rex');
  assert.equal(rex.vendor, 'Superlogical');
  assert.ok(rex.macAppNames.includes('Rex.app'));
  assert.ok(Array.isArray(rex.macBundleIds) && rex.macBundleIds.includes('com.superlogical.rex'));
  assert.ok(
    rex.exePaths.some((p) => /[\\/]Superlogical[\\/]Rex[\\/]rexapp\.exe$/i.test(p)),
    'superlogical-rex must check Superlogical\\Rex\\rexapp.exe as the Windows GUI client'
  );
  assert.ok(
    rex.exePaths.every((p) => /rexapp\.exe$/i.test(p)),
    'superlogical-rex GUI exePaths must target rexapp.exe (not server rex.exe)'
  );
  assert.equal(rex.homepage, 'https://superlogical.com/rex');
  assert.equal(rex.docsUrl, 'https://www.superlogical.com/rex/docs/installation');

  const chatgpt = byId.get('chatgpt-desktop');
  assert.ok(chatgpt, 'chatgpt-desktop must be in DESKTOP_CATALOG');
  assert.ok(chatgpt.appxNames.includes('OpenAI.ChatGPT-Desktop'));
  assert.ok(chatgpt.appxNames.includes('OpenAI.ChatGPT'));
  assert.ok(chatgpt.appxNames.includes('OpenAI.ChatGPTDesktop'));
  assert.equal(
    chatgpt.appxNames.includes('OpenAI.Codex'),
    false,
    'chatgpt-desktop must not claim OpenAI.Codex (owned by codex-desktop)'
  );
  assert.deepEqual(
    chatgpt.exePaths,
    [],
    'chatgpt-desktop must not match unqualified standalone ChatGPT.exe paths without publisher identity'
  );
});

test('#214: process registry tracks Windows rex.exe for superlogical-rex without colliding with Linux /usr/bin/rex', async () => {
  const winReg = buildDynamicProcessRegistry(null, null, { platform: 'win32' });
  const winRexNames = winReg.desktopNames.get('superlogical-rex') || [];
  assert.ok(winRexNames.includes('rex.exe'), 'Windows rex.exe must be tracked for superlogical-rex');
  assert.ok(winRexNames.includes('superlogical-rex'), 'superlogical-rex must be tracked');
  assert.equal(winRexNames.includes('rex'), false, 'Bare Unix process name "rex" must not collide with Perl /usr/bin/rex');

  const linuxReg = buildDynamicProcessRegistry(null, null, { platform: 'linux' });
  const linuxRexNames = linuxReg.desktopNames.get('superlogical-rex') || [];
  assert.equal(linuxRexNames.includes('rex.exe'), false, 'Linux registry must not include winOnlyProcessNames (rex.exe)');
  assert.equal(linuxRexNames.includes('rex'), false, 'Linux registry must not include bare rex');
  assert.ok(linuxRexNames.includes('superlogical-rex'), 'superlogical-rex must be tracked on Linux');

  const linuxProcRes = await scanRunningProcesses({
    platform: 'linux',
    rawProcesses: [
      { name: 'rex', lower: 'rex', pid: 4444, ramBytes: 8 * 1024 * 1024 },
      { name: 'rex.exe', lower: 'rex.exe', pid: 4445, ramBytes: 8 * 1024 * 1024 },
    ],
    harnesses: [],
    desktopApps: DESKTOP_CATALOG,
  });
  assert.equal(linuxProcRes.byDesktop.has('superlogical-rex'), false, 'Linux processes "rex" / "rex.exe" must not match superlogical-rex');

  const winProcRes = await scanRunningProcesses({
    platform: 'win32',
    rawProcesses: [{ name: 'rex.exe', lower: 'rex.exe', pid: 5555, ramBytes: 32 * 1024 * 1024 }],
    harnesses: [],
    desktopApps: DESKTOP_CATALOG,
  });
  assert.equal(winProcRes.byDesktop.get('superlogical-rex')?.running, true);
  assert.equal(winProcRes.byDesktop.get('superlogical-rex')?.pidCount, 1);
});

test('#214: macOS scanMacDesktopApps detects Ghostty.app and Rex.app with CFBundleIdentifier verification', () => {
  const tmp = makeTempDir('hm-214-mac-');
  try {
    const appsDir = path.join(tmp, 'Applications');
    fs.mkdirSync(appsDir, { recursive: true });

    // Valid Ghostty.app
    createFakeMacApp(appsDir, 'Ghostty.app', {
      plistXml: `<plist><dict>
        <key>CFBundleIdentifier</key><string>com.mitchellh.ghostty</string>
        <key>CFBundleShortVersionString</key><string>1.1.3</string>
        <key>CFBundleExecutable</key><string>ghostty</string>
      </dict></plist>`,
      executableName: 'ghostty',
      binaryBuf: makeThinMachO(CPU_TYPE_ARM64),
    });

    // Valid Rex.app
    createFakeMacApp(appsDir, 'Rex.app', {
      plistXml: `<plist><dict>
        <key>CFBundleIdentifier</key><string>com.superlogical.rex</string>
        <key>CFBundleShortVersionString</key><string>0.4.0</string>
        <key>CFBundleExecutable</key><string>Rex</string>
      </dict></plist>`,
      executableName: 'Rex',
      binaryBuf: makeThinMachO(CPU_TYPE_ARM64),
    });

    const subset = DESKTOP_CATALOG.filter((e) => e.id === 'ghostty' || e.id === 'superlogical-rex');
    const res = scanMacDesktopApps({
      appDirs: [appsDir],
      home: tmp,
      hostArch: 'arm64',
      catalog: subset,
    });

    assert.equal(res.installed.length, 2);
    const byId = new Map(res.installed.map((a) => [a.id, a]));
    assert.equal(byId.get('ghostty').version, '1.1.3');
    assert.equal(byId.get('ghostty').arch, 'arm64');
    assert.equal(byId.get('ghostty').launchAction?.cmd, '/usr/bin/open');
    assert.equal(byId.get('superlogical-rex').version, '0.4.0');
    assert.equal(byId.get('superlogical-rex').bundleId, 'com.superlogical.rex');

    // Impostor Rex.app with wrong bundle ID must be rejected
    const impostorDir = path.join(tmp, 'ImpostorApps');
    fs.mkdirSync(impostorDir, { recursive: true });
    createFakeMacApp(impostorDir, 'Rex.app', {
      plistXml: `<plist><dict>
        <key>CFBundleIdentifier</key><string>com.unrelated.rex</string>
        <key>CFBundleShortVersionString</key><string>9.9.9</string>
        <key>CFBundleExecutable</key><string>Rex</string>
      </dict></plist>`,
      executableName: 'Rex',
      binaryBuf: makeThinMachO(CPU_TYPE_ARM64),
    });

    const impostorRes = scanMacDesktopApps({
      appDirs: [impostorDir],
      home: tmp,
      hostArch: 'arm64',
      catalog: subset,
    });
    assert.equal(impostorRes.installed.length, 0, 'Unrelated Rex.app must be rejected by macBundleIds');
  } finally {
    rmTemp(tmp);
  }
});

test('#214: Linux scanDesktopApps detects Ghostty and Superlogical Rex via .desktop (isolated from host) and avoids /usr/bin/rex collision', async () => {
  const tmp = makeTempDir('hm-214-linux-terminals-');
  try {
    const appsDir = path.join(tmp, 'applications');
    fs.mkdirSync(appsDir, { recursive: true });

    fs.writeFileSync(
      path.join(appsDir, 'com.mitchellh.ghostty.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Ghostty',
        'Exec=ghostty',
        'Terminal=false',
      ].join('\n'),
      'utf8'
    );

    fs.writeFileSync(
      path.join(appsDir, 'com.superlogical.rex.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Superlogical Rex',
        'Exec=/opt/Superlogical/Rex/rex',
        'Terminal=false',
      ].join('\n'),
      'utf8'
    );

    const subset = DESKTOP_CATALOG.filter((e) => e.id === 'ghostty' || e.id === 'superlogical-rex');
    const scopedFs = makeScopedFs(tmp, new Set(['/mock-bin/gio']));
    const res = await scanDesktopApps({
      platform: 'linux',
      home: tmp,
      desktopDirs: [appsDir],
      catalog: subset,
      fs: scopedFs,
      pathEnv: '/mock-bin',
      isWsl: false,
    });

    assert.equal(res.installed.length, 2);
    const byId = new Map(res.installed.map((a) => [a.id, a]));
    assert.equal(byId.get('ghostty').launchAction?.cmd, 'gio');
    assert.equal(byId.get('superlogical-rex').installed, true);

    // Ensure bare /usr/bin/rex (Perl Rex) is NOT treated as Superlogical Rex
    const rexOnly = DESKTOP_CATALOG.filter((e) => e.id === 'superlogical-rex');
    const mockFs = {
      existsSync: (p) => p === '/usr/bin/rex',
      statSync: () => ({ isFile: () => true }),
      readdirSync: () => [],
      accessSync: () => {},
    };
    const collisionRes = await scanDesktopApps({
      platform: 'linux',
      home: tmp,
      desktopDirs: [],
      catalog: rexOnly,
      fs: mockFs,
      pathEnv: '',
    });
    assert.equal(collisionRes.installed.length, 0, 'Bare /usr/bin/rex must not falsely detect Superlogical Rex');
  } finally {
    rmTemp(tmp);
  }
});

test('#214: Windows scanDesktopApps detects Superlogical Rex exe, Ghostty exe, and ChatGPT Desktop via verified alternate MSIX names', async () => {
  const rexEntry = DESKTOP_CATALOG.find((e) => e.id === 'superlogical-rex');
  const ghosttyEntry = DESKTOP_CATALOG.find((e) => e.id === 'ghostty');
  const chatgptEntry = DESKTOP_CATALOG.find((e) => e.id === 'chatgpt-desktop');

  const rexExe = rexEntry.exePaths[0];
  const ghosttyExe = ghosttyEntry.exePaths[0];

  // 1. Standalone exe detection for Rex and Ghostty
  const fakeFs = {
    existsSync: (p) => p === rexExe || p === ghosttyExe,
    statSync: () => ({ isFile: () => true }),
    readFileSync: () => '',
  };

  const exeRes = await scanDesktopApps({
    platform: 'win32',
    hostArch: 'arm64',
    catalog: [rexEntry, ghosttyEntry],
    fs: fakeFs,
    readPeArch: () => 'arm64',
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    execCapture: makeEmptyWinExecCapture([], {
      [rexExe]: '0.5.0',
      [ghosttyExe]: '1.2.0',
    }),
  });

  assert.equal(exeRes.installed.length, 2);
  const byId = new Map(exeRes.installed.map((a) => [a.id, a]));
  assert.equal(byId.get('superlogical-rex').installPath, rexExe);
  assert.equal(byId.get('superlogical-rex').version, '0.5.0');
  assert.equal(byId.get('superlogical-rex').launchAction?.type, 'exe');
  assert.equal(byId.get('ghostty').installPath, ghosttyExe);

  // 2. Alternate MSIX name (`OpenAI.ChatGPT`) for ChatGPT Desktop
  const msixRes = await scanDesktopApps({
    platform: 'win32',
    hostArch: 'arm64',
    catalog: [chatgptEntry],
    fs: { existsSync: () => false, statSync: () => ({ isFile: () => false }), readFileSync: () => '' },
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    execCapture: makeEmptyWinExecCapture([
      {
        Name: 'OpenAI.ChatGPT',
        Version: '1.2026.300.0',
        Architecture: 'Arm64',
        InstallLocation: 'C:\\Program Files\\WindowsApps\\OpenAI.ChatGPT_1.2026.300.0_arm64',
        PackageFamilyName: 'OpenAI.ChatGPT_2p2nqsd0c76g0',
        AppId: 'App',
      },
    ]),
  });

  assert.equal(msixRes.installed.length, 1);
  assert.equal(msixRes.installed[0].id, 'chatgpt-desktop');
  assert.equal(msixRes.installed[0].source, 'MSIX Store');
  assert.equal(msixRes.installed[0].launchAction?.type, 'msix');
  assert.equal(msixRes.installed[0].launchAction?.aumid, 'OpenAI.ChatGPT_2p2nqsd0c76g0!App');
});

test('#214: catalog/registry.json contains validated Discover entries for Ghostty, Superlogical Rex, and ChatGPT Desktop', () => {
  const raw = JSON.parse(fs.readFileSync(REGISTRY_JSON_PATH, 'utf8'));
  const validated = validateRegistryPayload(raw);
  assert.ok(validated, 'catalog/registry.json must pass validateRegistryPayload()');
  assert.equal(raw.apps.length, validated.apps.length, 'Every app entry in catalog/registry.json must validate');

  const bundled = loadBundledRegistry();
  const appsById = new Map(bundled.apps.map((a) => [a.id, a]));

  const ghostty = appsById.get('app-ghostty');
  assert.ok(ghostty, 'app-ghostty must exist in catalog/registry.json');
  assert.equal(ghostty.desktopId, 'ghostty');
  assert.equal(ghostty.githubRepo, 'ghostty-org/ghostty');
  assert.equal(ghostty.homepage, 'https://ghostty.org/');
  assert.deepEqual(ghostty.installMac?.args, ['install', '--cask', 'ghostty']);

  const rex = appsById.get('app-superlogical-rex');
  assert.ok(rex, 'app-superlogical-rex must exist in catalog/registry.json');
  assert.equal(rex.desktopId, 'superlogical-rex');
  assert.equal(rex.githubRepo, null);
  assert.equal(rex.homepage, 'https://superlogical.com/rex');

  const chatgpt = appsById.get('app-chatgpt-desktop');
  assert.ok(chatgpt, 'app-chatgpt-desktop must exist in catalog/registry.json');
  assert.equal(chatgpt.desktopId, 'chatgpt-desktop');
  assert.equal(chatgpt.githubRepo, null);
  assert.equal(chatgpt.homepage, 'https://openai.com/chatgpt/download');
  assert.deepEqual(chatgpt.installWin?.args, ['install', '--id', 'OpenAI.ChatGPT', '-e']);
  assert.deepEqual(chatgpt.installMac?.args, ['install', '--cask', 'chatgpt']);
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. Propagate arm64NativeStatus / arm64Note -> archNote in src/desktop.js (#216)
// ═════════════════════════════════════════════════════════════════════════════

test('#216: Windows scanDesktopApps propagates archNote and normalizes arm64Note when archMismatch is true/false', async () => {
  const herdrEntry = DESKTOP_CATALOG.find((e) => e.id === 'herdr-desktop');
  const traeEntry = DESKTOP_CATALOG.find((e) => e.id === 'trae');
  const vscodeEntry = DESKTOP_CATALOG.find((e) => e.id === 'vscode');

  assert.ok(herdrEntry?.arm64Note, 'herdr-desktop must define arm64Note');
  assert.equal(traeEntry?.arm64NativeStatus, 'x64-only', 'trae must mark Windows arm64NativeStatus as x64-only');
  assert.ok(traeEntry?.arm64Note, 'trae must define arm64Note');

  const herdrExe = herdrEntry.exePaths[0];
  const traeExe = traeEntry.exePaths[0];
  const vscodeExe = vscodeEntry.exePaths[0];

  const fakeFs = {
    existsSync: (p) => p === herdrExe || p === traeExe || p === vscodeExe,
    statSync: () => ({ isFile: () => true }),
    readFileSync: () => '',
  };

  // All 3 installed as x64 on Windows ARM64 -> emulated mismatch
  const res = await scanDesktopApps({
    platform: 'win32',
    hostArch: 'arm64',
    catalog: [herdrEntry, traeEntry, vscodeEntry],
    fs: fakeFs,
    readPeArch: () => 'x64',
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    execCapture: makeEmptyWinExecCapture([], {
      [herdrExe]: '0.3.0',
      [traeExe]: '1.1.0',
      [vscodeExe]: '1.99.0',
    }),
  });

  const byId = new Map(res.apps.map((a) => [a.id, a]));
  assert.equal(byId.get('herdr-desktop').archMismatch, true);
  assert.equal(byId.get('herdr-desktop').archNote, herdrEntry.arm64Note);
  assert.equal(byId.get('herdr-desktop').arm64Note, herdrEntry.arm64Note);

  assert.equal(byId.get('trae').archMismatch, true);
  assert.equal(byId.get('trae').archNote, traeEntry.arm64Note);
  assert.equal(byId.get('trae').arm64Note, traeEntry.arm64Note);

  // VS Code has no arm64Note / archNote -> both must be null
  assert.equal(byId.get('vscode').archMismatch, true);
  assert.equal(byId.get('vscode').archNote, null);
  assert.equal(byId.get('vscode').arm64Note, null);

  // When native arm64 binary is installed -> archMismatch false and archNote/arm64Note null
  const nativeRes = await scanDesktopApps({
    platform: 'win32',
    hostArch: 'arm64',
    catalog: [herdrEntry],
    fs: fakeFs,
    readPeArch: () => 'arm64',
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    execCapture: makeEmptyWinExecCapture([], { [herdrExe]: '0.4.0' }),
  });
  assert.equal(nativeRes.apps[0].archMismatch, false);
  assert.equal(nativeRes.apps[0].archNote, null);
  assert.equal(nativeRes.apps[0].arm64Note, null);

  // Uninstalled entry -> archNote/arm64Note null
  const uninstalledRes = await scanDesktopApps({
    platform: 'win32',
    hostArch: 'arm64',
    catalog: [herdrEntry],
    fs: { existsSync: () => false, statSync: () => ({ isFile: () => false }), readFileSync: () => '' },
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    execCapture: makeEmptyWinExecCapture(),
  });
  assert.equal(uninstalledRes.apps[0].installed, false);
  assert.equal(uninstalledRes.apps[0].archNote, null);
  assert.equal(uninstalledRes.apps[0].arm64Note, null);
});

test('#216: macOS scanMacDesktopApps propagates arm64Note/archNote on Rosetta mismatch and never leaks Windows-only arm64Note', () => {
  const tmp = makeTempDir('hm-214-mac-archnote-');
  try {
    const appsDir = path.join(tmp, 'Applications');
    fs.mkdirSync(appsDir, { recursive: true });

    createFakeMacApp(appsDir, 'IntelOnly.app', {
      plistXml: '<plist><dict><key>CFBundleShortVersionString</key><string>1.0.0</string><key>CFBundleExecutable</key><string>IntelOnly</string></dict></plist>',
      executableName: 'IntelOnly',
      binaryBuf: makeThinMachO(CPU_TYPE_X64),
    });

    createFakeMacApp(appsDir, 'LegacyPpc.app', {
      plistXml: '<plist><dict><key>CFBundleShortVersionString</key><string>0.9.0</string><key>CFBundleExecutable</key><string>LegacyPpc</string></dict></plist>',
      executableName: 'LegacyPpc',
      binaryBuf: makeThinMachO(CPU_TYPE_PPC),
    });

    createFakeMacApp(appsDir, 'Trae.app', {
      plistXml: '<plist><dict><key>CFBundleShortVersionString</key><string>1.0.0</string><key>CFBundleExecutable</key><string>Trae</string></dict></plist>',
      executableName: 'Trae',
      binaryBuf: makeThinMachO(CPU_TYPE_X64),
    });

    const traeEntry = DESKTOP_CATALOG.find((e) => e.id === 'trae');
    const customIntelOnly = {
      id: 'intel-only-app',
      name: 'IntelOnly',
      vendor: 'Example',
      category: 'Desktop App',
      harnessId: null,
      appxNames: [],
      macAppNames: ['IntelOnly.app'],
      exePaths: [],
      arm64NativeStatus: 'x64-only',
      arm64Note: 'IntelOnly currently ships Intel x64 macOS builds only (runs under Rosetta 2).',
      homepage: 'https://example.com',
      description: 'Test app.',
    };
    const customPpc = {
      id: 'legacy-ppc-app',
      name: 'LegacyPpc',
      vendor: 'Example',
      category: 'Desktop App',
      harnessId: null,
      appxNames: [],
      macAppNames: ['LegacyPpc.app'],
      exePaths: [],
      arm64NativeStatus: 'x64-only',
      arm64Note: 'Should not appear for incompatible PPC binaries.',
      homepage: 'https://example.com',
      description: 'Test PPC app.',
    };

    const res = scanMacDesktopApps({
      appDirs: [appsDir],
      home: tmp,
      hostArch: 'arm64',
      catalog: [customIntelOnly, customPpc, traeEntry],
    });

    const byId = new Map(res.apps.map((a) => [a.id, a]));
    assert.equal(byId.get('intel-only-app').archMismatch, true);
    assert.equal(byId.get('intel-only-app').archNote, customIntelOnly.arm64Note);
    assert.equal(byId.get('intel-only-app').arm64Note, customIntelOnly.arm64Note);

    assert.equal(byId.get('legacy-ppc-app').archStatus, 'incompatible');
    assert.equal(byId.get('legacy-ppc-app').archNote, null);
    assert.equal(byId.get('legacy-ppc-app').arm64Note, null);

    // Trae ships native Apple Silicon on macOS; neither archNote nor arm64Note may leak its Windows Prism note on macOS
    assert.equal(byId.get('trae').archMismatch, true);
    assert.equal(byId.get('trae').archNote, null);
    assert.equal(byId.get('trae').arm64Note, null);
  } finally {
    rmTemp(tmp);
  }
});

test('#216: Linux scanDesktopApps propagates archNote when emulated mismatch occurs and clears it when native', async () => {
  const tmp = makeTempDir('hm-214-linux-archnote-');
  try {
    const appsDir = path.join(tmp, 'applications');
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(appsDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const cursorBin = path.join(binDir, 'cursor');
    fs.writeFileSync(cursorBin, '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(
      path.join(appsDir, 'cursor.desktop'),
      `[Desktop Entry]\nType=Application\nName=Cursor\nExec=${cursorBin}\n`,
      'utf8'
    );

    const customCursor = {
      ...DESKTOP_CATALOG.find((e) => e.id === 'cursor-ide'),
      archNote: 'Custom x64 emulation explanation on Linux ARM64.',
    };

    const scopedFs = makeScopedFs(tmp);

    // Native -> archNote must be null even when entry defines archNote
    const nativeRes = await scanDesktopApps({
      platform: 'linux',
      hostArch: 'arm64',
      home: tmp,
      desktopDirs: [appsDir],
      catalog: [customCursor],
      fs: scopedFs,
      readElfArch: () => 'arm64',
      pathEnv: '',
    });
    assert.equal(nativeRes.apps[0].archMismatch, false);
    assert.equal(nativeRes.apps[0].archNote, null);
    assert.equal(nativeRes.apps[0].arm64Note, null);

    const emuRes = await scanDesktopApps({
      platform: 'linux',
      hostArch: 'arm64',
      home: tmp,
      desktopDirs: [appsDir],
      catalog: [customCursor],
      fs: scopedFs,
      readElfArch: () => 'x64',
      linuxX64EmulationSupported: true,
      pathEnv: '',
    });
    assert.equal(emuRes.apps[0].archMismatch, true);
    assert.equal(emuRes.apps[0].archStatus, 'emulated');
    assert.equal(emuRes.apps[0].archNote, customCursor.archNote);
    assert.equal(emuRes.apps[0].arm64Note, customCursor.archNote);
  } finally {
    rmTemp(tmp);
  }
});

test('#216: buildDesktopArchNote handles fallback x64-only note, MSIX mismatch, and non-matching hosts', async () => {
  assert.equal(buildDesktopArchNote({ arm64Note: 'Note' }, null), null);
  assert.equal(buildDesktopArchNote({ arm64Note: 'Note' }, { mismatch: false, hostArch: 'arm64', status: 'native' }), null);
  assert.equal(
    buildDesktopArchNote({ arm64NativeStatus: 'x64-only' }, { mismatch: true, hostArch: 'arm64', status: 'emulated' }),
    'No native ARM64 build is published upstream yet (running under emulation).'
  );
  assert.equal(
    buildDesktopArchNote(
      { arm64NativeStatus: 'x64-only', arm64Note: 'Win only', arm64NotePlatforms: ['win32'], archNote: 'Fallback note' },
      { mismatch: true, hostArch: 'arm64', status: 'emulated' },
      { platform: 'darwin' }
    ),
    'Fallback note'
  );

  // MSIX app with arm64Note on Windows ARM64 running x64 MSIX -> archNote & arm64Note populated
  const customMsixEntry = {
    id: 'custom-msix-x64',
    name: 'Custom MSIX',
    vendor: 'Example',
    category: 'Desktop App',
    harnessId: null,
    appxNames: ['Example.CustomX64'],
    macAppNames: [],
    exePaths: [],
    arm64NativeStatus: 'x64-only',
    arm64Note: 'Custom MSIX currently ships x64 only.',
    homepage: 'https://example.com',
    description: 'Test MSIX app.',
  };
  const msixRes = await scanDesktopApps({
    platform: 'win32',
    hostArch: 'arm64',
    catalog: [customMsixEntry],
    fs: { existsSync: () => false, statSync: () => ({ isFile: () => false }), readFileSync: () => '' },
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    execCapture: makeEmptyWinExecCapture([
      {
        Name: 'Example.CustomX64',
        Version: '1.0.0.0',
        Architecture: 'X64',
        InstallLocation: 'C:\\Program Files\\WindowsApps\\Example.CustomX64_1.0.0.0_x64',
        PackageFamilyName: 'Example.CustomX64_abc',
        AppId: 'App',
      },
    ]),
  });
  assert.equal(msixRes.installed.length, 1);
  assert.equal(msixRes.installed[0].archMismatch, true);
  assert.equal(msixRes.installed[0].archNote, 'Custom MSIX currently ships x64 only.');
  assert.equal(msixRes.installed[0].arm64Note, 'Custom MSIX currently ships x64 only.');
});
});

describe('desktop-discover-456-457', () => {
const INSTALL = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1201.5006.0_arm64__2p2nqsd0c76g0';
const EXE = path.join(INSTALL, 'app', 'ChatGPT.exe');
const MANIFEST = path.join(INSTALL, 'AppxManifest.xml');

const enoent = () => {
  throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
};

async function scanWindows({ files = {}, installLocation = INSTALL, name = 'OpenAI.Codex' } = {}) {
  const fsOps = {
    existsSync: (p) => Object.hasOwn(files, p),
    statSync: (p) => (Object.hasOwn(files, p) ? { isFile: () => true } : enoent()),
    readFileSync: (p) => (Object.hasOwn(files, p) ? Buffer.from(files[p]) : enoent()),
    readdirSync: () => [],
  };
  const result = await scanDesktopApps({
    platform: 'win32',
    hostArch: 'arm64',
    fs: fsOps,
    resolveWindowsCommand: () => null,
    resolveWindowsPowerShellExe: () => path.resolve('/mock/powershell.exe'),
    execCapture: async () => ({
      code: 0,
      stdout: JSON.stringify({
        appxOk: true,
        appx: [
          {
            Name: name,
            Version: '26.1201.5006.0',
            Architecture: 'Arm64',
            InstallLocation: installLocation,
            PackageFamilyName: `${name}_2p2nqsd0c76g0`,
            AppId: 'App',
          },
        ],
        exeVersions: {},
      }),
    }),
  });
  return new Map(result.apps.map((a) => [a.id, a]));
}

const manifest = (displayName, exe) =>
  `<Package><Properties><DisplayName>${displayName}</DisplayName></Properties>` +
  `<Applications><Application Id="App" Executable="${exe}"/></Applications></Package>`;

test('#456: OpenAI.Codex with app/ChatGPT.exe is detected as ChatGPT Desktop', async () => {
  const apps = await scanWindows({ files: { [EXE]: '' } });
  const chatgpt = apps.get('chatgpt-desktop');
  assert.equal(chatgpt.installed, true);
  assert.equal(chatgpt.version, '26.1201.5006.0');
  assert.equal(chatgpt.installPath, INSTALL);
  assert.equal(chatgpt.launchAction.aumid, 'OpenAI.Codex_2p2nqsd0c76g0!App');
  assert.equal(apps.get('codex-desktop').installed, true);
});

for (const [label, xml] of [
  ['DisplayName ChatGPT', manifest('ChatGPT', 'app/Other.exe')],
  ['Executable app/ChatGPT.exe', manifest('ms-resource:AppName', 'app/ChatGPT.exe')],
]) {
  test(`#456: AppxManifest with ${label} is detected as ChatGPT Desktop`, async () => {
    const apps = await scanWindows({ files: { [MANIFEST]: xml } });
    assert.equal(apps.get('chatgpt-desktop').installed, true);
  });
}

test('#456: pure OpenAI Codex is not reported as ChatGPT Desktop', async () => {
  const xml = manifest('Codex', 'app/Codex.exe').replace('<Properties>', '<Properties><Description>Sign in with ChatGPT</Description>');
  const apps = await scanWindows({ files: { [MANIFEST]: xml } });
  assert.equal(apps.get('chatgpt-desktop').installed, false);
  assert.equal(apps.get('codex-desktop').installed, true);
});

test('#456: OpenAI.Codex without InstallLocation is not reported as ChatGPT Desktop', async () => {
  const apps = await scanWindows({ installLocation: null, files: { [path.join('app', 'ChatGPT.exe')]: '' } });
  assert.equal(apps.get('chatgpt-desktop').installed, false);
  assert.equal(apps.get('codex-desktop').installed, true);
});

test('#456: catalog installs ChatGPT Desktop with WinGet ID OpenAI.ChatGPT', () => {
  const entry = loadBundledRegistry().apps.find((a) => a.id === 'app-chatgpt-desktop');
  assert.equal(entry.installWin.label, 'winget install --id OpenAI.ChatGPT -e');
  assert.deepEqual(entry.installWin.args, ['install', '--id', 'OpenAI.ChatGPT', '-e']);
});

const emptyState = { harnesses: [], desktopInfo: { installed: [] }, ecosystem: { mcpServers: [], skills: [] } };

test('#456: detected ChatGPT Desktop is not offered in Discover', async () => {
  const apps = await scanWindows({ files: { [EXE]: '' } });
  const offered = (installed) =>
    buildDiscoverCatalog(
      { ...emptyState, desktopInfo: { installed } },
      { platform: 'win32', registry: loadBundledRegistry() }
    ).some((it) => it.id === 'app-chatgpt-desktop');
  assert.equal(offered([]), true);
  assert.equal(offered([...apps.values()].filter((a) => a.installed)), false);
});

test('#457: Discover excludes archived entries of every kind unless includeArchived is set', () => {
  const entry = (id, archived) => ({ id, name: id, archived, commands: [`hm-missing-${id}`] });
  const registry = {};
  for (const key of ['harnesses', 'apps', 'utilities', 'mcps', 'skills', 'lsps']) {
    registry[key] = [entry(`${key}-live`, false), entry(`${key}-dead`, true)];
  }
  const opts = { registry, includeUnsupportedPlatforms: true };
  const ids = buildDiscoverCatalog(emptyState, opts).map((it) => it.id).sort();
  assert.deepEqual(ids, Object.keys(registry).map((k) => `${k}-live`).sort());
  assert.equal(buildDiscoverCatalog(emptyState, { ...opts, includeArchived: true }).length, 12);
});

test('#457: app-void is gone from the catalog and Discover, but passive detection stays', () => {
  const bundled = loadBundledRegistry();
  assert.equal(bundled.apps.some((a) => a.id === 'app-void'), false);
  const items = buildDiscoverCatalog(emptyState, { registry: bundled, includeUnsupportedPlatforms: true });
  assert.equal(items.some((it) => it.id === 'app-void' || it.desktopId === 'void'), false);
  assert.ok(DESKTOP_CATALOG.some((e) => e.id === 'void'));
});

test('#456: commented-out ChatGPT text in the manifest does not count', async () => {
  const xml = `<!-- <DisplayName>ChatGPT</DisplayName> -->${manifest('Codex', 'app/Codex.exe')}`;
  const apps = await scanWindows({ files: { [MANIFEST]: xml } });
  assert.equal(apps.get('chatgpt-desktop').installed, false);
});

test('#456: ChatGPT Desktop launches the Application that runs ChatGPT.exe, not the first one', async () => {
  const xml =
    '<Package><Applications><Application Id="Codex" Executable="app/Codex.exe"/>' +
    '<Application Id="ChatGPT" Executable="app\\ChatGPT.exe"/></Applications></Package>';
  const apps = await scanWindows({ files: { [EXE]: '', [MANIFEST]: xml } });
  assert.equal(apps.get('chatgpt-desktop').launchAction.aumid, 'OpenAI.Codex_2p2nqsd0c76g0!ChatGPT');
  assert.equal(apps.get('codex-desktop').launchAction.aumid, 'OpenAI.Codex_2p2nqsd0c76g0!App');
});

test('#457: explicit install by ID still resolves an archived entry', () => {
  const registry = {
    harnesses: [],
    apps: [],
    utilities: [],
    skills: [],
    lsps: [],
    mcps: [{ id: 'mcp-old', name: 'Old MCP', archived: true, install: { label: 'npm i -g old', cmd: 'npm', args: ['i', '-g', 'old'] } }],
  };
  const found = resolveInstallCandidate('mcp-old', {
    ...emptyState,
    registry,
    buildDiscoverCatalog,
    isEntrySupportedInEnvironment: () => true,
  });
  assert.equal(found.target?.id, 'mcp-old');
});

for (const [label, noise] of [
  ['CDATA containing a comment opener', '<Description><![CDATA[<!--]]></Description>'],
  ['a comment that contains a second opener', '<!-- Prefix: <!-->'],
]) {
  test(`#456: ${label} does not hide the ChatGPT Application`, async () => {
    const xml = `<Package>${noise}<Applications><Application Id="App" Executable="bin/ChatGPT.exe"/></Applications><!-- end --></Package>`;
    const apps = await scanWindows({ files: { [MANIFEST]: xml } });
    assert.equal(apps.get('chatgpt-desktop').installed, true);
  });
}
});

describe('desktop-placeholder-version-936', () => {
const CPU_TYPE_ARM64 = 0x0100000c;

function makeThinMachO(cpuType) {
  const buf = Buffer.alloc(32);
  buf.writeUInt32BE(0xcffaedfe, 0);
  buf.writeUInt32LE(cpuType >>> 0, 4);
  return buf;
}

function encodeBplist00AsciiDict(entries) {
  const encodeLen = (typeNibble, count) => {
    if (count < 0x0f) return Buffer.from([(typeNibble << 4) | count]);
    return Buffer.from([(typeNibble << 4) | 0x0f, 0x10, count]);
  };
  const keys = Object.keys(entries);
  const objects = [null]; // index 0 = root dict
  const keyRefs = [];
  const valRefs = [];
  for (const k of keys) {
    keyRefs.push(objects.length);
    const kb = Buffer.from(k, 'latin1');
    objects.push(Buffer.concat([encodeLen(0x5, kb.length), kb]));
  }
  for (const k of keys) {
    valRefs.push(objects.length);
    const vb = Buffer.from(String(entries[k]), 'latin1');
    objects.push(Buffer.concat([encodeLen(0x5, vb.length), vb]));
  }
  objects[0] = Buffer.concat([encodeLen(0xd, keys.length), Buffer.from(keyRefs), Buffer.from(valRefs)]);
  const header = Buffer.from('bplist00', 'ascii');
  const offsets = [];
  let cursor = header.length;
  for (const obj of objects) {
    offsets.push(cursor);
    cursor += obj.length;
  }
  const offsetTableOffset = cursor;
  const offsetTable = Buffer.from(offsets);
  const trailer = Buffer.alloc(32, 0);
  trailer[6] = 1; // offsetIntSize
  trailer[7] = 1; // objectRefSize
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(offsetTableOffset), 24);
  return Buffer.concat([header, ...objects, offsetTable, trailer]);
}

function createFakeMacApp(rootDir, appName, { plistXml, plistBuf, executableName, binaryBuf, electronPkgVer } = {}) {
  const appPath = path.join(rootDir, appName);
  const contentsDir = path.join(appPath, 'Contents');
  fs.mkdirSync(contentsDir, { recursive: true });
  if (plistBuf) {
    fs.writeFileSync(path.join(contentsDir, 'Info.plist'), plistBuf);
  } else if (plistXml !== undefined) {
    fs.writeFileSync(path.join(contentsDir, 'Info.plist'), plistXml, 'utf8');
  }
  if (executableName) {
    const macOsDir = path.join(contentsDir, 'MacOS');
    fs.mkdirSync(macOsDir, { recursive: true });
    fs.writeFileSync(path.join(macOsDir, executableName), binaryBuf || makeThinMachO(CPU_TYPE_ARM64));
  }
  if (electronPkgVer !== undefined) {
    const appDir = path.join(contentsDir, 'Resources', 'app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ version: electronPkgVer }), 'utf8');
  }
  return appPath;
}

test('#936: parseInfoPlist treats placeholder 0.0.0 / 0.0.0.0 versions as unknown (null) while preserving real versions', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-plist-936-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  for (const [idx, raw] of ['0.0.0', '0.0.0.0', 'v0.0.0', 'V0.0.0.0', '0.0', '0', ' 0.0.0\x1b[31m '].entries()) {
    const p = path.join(tmp, `placeholder-${idx}.plist`);
    fs.writeFileSync(
      p,
      `<plist version="1.0"><dict>
        <key>CFBundleShortVersionString</key><string>${raw}</string>
        <key>CFBundleExecutable</key><string>Hermes</string>
      </dict></plist>`,
      'utf8'
    );
    const meta = parseInfoPlist(p);
    assert.ok(meta, `expected parsed metadata for ${raw}`);
    assert.equal(meta.shortVersion, null, `shortVersion must be null for placeholder ${raw}`);
    assert.equal(meta.bundleVersion, null);
    assert.equal(meta.version, null, `version must be null for placeholder ${raw}`);
    assert.equal(meta.placeholderVersion, true, `placeholderVersion must be true for ${raw}`);
  }

  // Both CFBundleShortVersionString and CFBundleVersion are placeholders
  const bothZero = path.join(tmp, 'both-zero.plist');
  fs.writeFileSync(
    bothZero,
    `<plist version="1.0"><dict>
      <key>CFBundleShortVersionString</key><string>0.0.0</string>
      <key>CFBundleVersion</key><string>0.0.0.0</string>
    </dict></plist>`,
    'utf8'
  );
  const bothMeta = parseInfoPlist(bothZero);
  assert.equal(bothMeta.version, null);
  assert.equal(bothMeta.placeholderVersion, true);

  // Placeholder shortVersion falls back to non-placeholder CFBundleVersion
  const fallbackBundle = path.join(tmp, 'fallback-bundle.plist');
  fs.writeFileSync(
    fallbackBundle,
    `<plist version="1.0"><dict>
      <key>CFBundleShortVersionString</key><string>0.0.0</string>
      <key>CFBundleVersion</key><string>2026.09.12</string>
    </dict></plist>`,
    'utf8'
  );
  const fbMeta = parseInfoPlist(fallbackBundle);
  assert.equal(fbMeta.shortVersion, null);
  assert.equal(fbMeta.bundleVersion, '2026.09.12');
  assert.equal(fbMeta.version, '2026.09.12');
  assert.equal(fbMeta.placeholderVersion, false);

  // Binary bplist00 with placeholder 0.0.0
  const binPath = path.join(tmp, 'zero-bin.plist');
  fs.writeFileSync(
    binPath,
    encodeBplist00AsciiDict({ CFBundleShortVersionString: '0.0.0', CFBundleVersion: '0.0.0' })
  );
  const binMeta = parseInfoPlist(binPath);
  assert.equal(binMeta.version, null);
  assert.equal(binMeta.placeholderVersion, true);

  // Real versions near zero are preserved
  for (const [idx, valid] of ['0.0.1', '0.1.0', '1.0.0.0', '0.0.0-dev'].entries()) {
    const p = path.join(tmp, `valid-${idx}.plist`);
    fs.writeFileSync(
      p,
      `<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>${valid}</string></dict></plist>`,
      'utf8'
    );
    const meta = parseInfoPlist(p);
    assert.equal(meta.version, valid);
    assert.equal(meta.placeholderVersion, false);
  }

  // Valid plist with no version keys sets placeholderVersion: false
  const noVer = path.join(tmp, 'no-ver.plist');
  fs.writeFileSync(
    noVer,
    `<plist version="1.0"><dict><key>CFBundleExecutable</key><string>App</string></dict></plist>`,
    'utf8'
  );
  const noVerMeta = parseInfoPlist(noVer);
  assert.equal(noVerMeta.version, null);
  assert.equal(noVerMeta.placeholderVersion, false);
});

test('#936: scanMacDesktopApps and async scanDesktopApps treat placeholder 0.0.0 Info.plist as null and prefer build stamp/Electron fallbacks', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mac-936-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const appDir = path.join(tmp, 'Applications');
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  // 1. Hermes.app with placeholder 0.0.0 Info.plist (and placeholder package.json), no build stamp -> version: null
  createFakeMacApp(appDir, 'Hermes.app', {
    plistXml: `<plist><dict>
      <key>CFBundleIdentifier</key><string>com.nousresearch.hermes.desktop</string>
      <key>CFBundleShortVersionString</key><string>0.0.0</string>
      <key>CFBundleVersion</key><string>0.0.0</string>
      <key>CFBundleExecutable</key><string>Hermes</string>
    </dict></plist>`,
    executableName: 'Hermes',
    electronPkgVer: '0.0.0',
  });

  // 2. Claude.app with 4-part placeholder 0.0.0.0 -> version: null
  createFakeMacApp(appDir, 'Claude.app', {
    plistXml: `<plist><dict>
      <key>CFBundleShortVersionString</key><string>0.0.0.0</string>
      <key>CFBundleExecutable</key><string>Claude</string>
    </dict></plist>`,
    executableName: 'Claude',
  });

  // 3. Cursor.app with placeholder 0.0.0 Info.plist but real Electron package.json -> falls back to 0.48.2
  createFakeMacApp(appDir, 'Cursor.app', {
    plistXml: `<plist><dict>
      <key>CFBundleShortVersionString</key><string>0.0.0</string>
      <key>CFBundleExecutable</key><string>Cursor</string>
    </dict></plist>`,
    executableName: 'Cursor',
    electronPkgVer: '0.48.2',
  });

  // 4. OpenCode.app with corrupt Info.plist -> retains 'installed' fallback
  createFakeMacApp(appDir, 'OpenCode.app', {
    plistXml: '<<<CORRUPT>>>',
    executableName: 'OpenCode',
  });

  const syncRes = scanMacDesktopApps({
    appDirs: [appDir],
    home: fakeHome,
    hostArch: 'arm64',
    ollamaBins: [],
  });
  const byId = new Map(syncRes.apps.map((a) => [a.id, a]));

  const hermes = byId.get('hermes-desktop');
  assert.equal(hermes.installed, true);
  assert.equal(hermes.version, null);

  const claude = byId.get('claude-desktop');
  assert.equal(claude.installed, true);
  assert.equal(claude.version, null);

  const cursor = byId.get('cursor-ide');
  assert.equal(cursor.installed, true);
  assert.equal(cursor.version, '0.48.2');

  const opencode = byId.get('opencode-desktop');
  assert.equal(opencode.installed, true);
  assert.equal(opencode.version, 'installed');

  // Async scanDesktopApps on darwin produces the exact same version semantics
  const asyncRes = await scanDesktopApps({
    platform: 'darwin',
    appDirs: [appDir],
    home: fakeHome,
    hostArch: 'arm64',
    ollamaBins: [],
  });
  const asyncById = new Map(asyncRes.apps.map((a) => [a.id, a]));
  assert.equal(asyncById.get('hermes-desktop').version, null);
  assert.equal(asyncById.get('claude-desktop').version, null);
  assert.equal(asyncById.get('cursor-ide').version, '0.48.2');

  // Downstream consumers do not trigger bogus version comparisons when version is null
  const updateTarget = buildAppUpdateTarget(hermes, null, { platform: 'darwin' });
  assert.equal(updateTarget.installedVersion, null);
  const rows = buildUnifiedInstalledRows({
    harnesses: [],
    desktopInfo: { installed: [{ ...hermes, latestVersion: '1.0.0' }] },
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].version, null);
  assert.equal(rows[0].outdated, false);

  // When ~/.hermes/desktop-build-stamp.json exists with placeholder version + builtAt, extract build date consistently
  const stampPath = path.join(fakeHome, '.hermes', 'desktop-build-stamp.json');
  fs.mkdirSync(path.dirname(stampPath), { recursive: true });
  fs.writeFileSync(
    stampPath,
    JSON.stringify({ version: '0.0.0', builtAt: '2026-09-12T15:30:00.000Z' }),
    'utf8'
  );
  const stampedRes = scanMacDesktopApps({
    appDirs: [appDir],
    home: fakeHome,
    hostArch: 'arm64',
    ollamaBins: [],
  });
  assert.equal(stampedRes.apps.find((a) => a.id === 'hermes-desktop').version, 'built 2026-09-12');

  // When stamp only has commit metadata, extract commit consistently
  fs.writeFileSync(stampPath, JSON.stringify({ version: '0.0.0', commit: 'a1b2c3d4e5f6' }), 'utf8');
  const commitRes = scanMacDesktopApps({
    appDirs: [appDir],
    home: fakeHome,
    hostArch: 'arm64',
    ollamaBins: [],
  });
  assert.equal(commitRes.apps.find((a) => a.id === 'hermes-desktop').version, 'commit a1b2c3d4');
});

test('#936: cross-platform placeholder versions in Linux/Windows desktop stamps and MSIX/exe probes do not report 0.0.0', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-xplat-936-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Linux build stamp with placeholder version falls back to builtAt date
  const linuxHome = path.join(tmp, 'linux-home');
  const linuxStamp = path.join(linuxHome, '.hermes', 'desktop-build-stamp.json');
  fs.mkdirSync(path.dirname(linuxStamp), { recursive: true });
  fs.writeFileSync(linuxStamp, JSON.stringify({ version: '0.0.0', builtAt: '2026-09-12T00:00:00Z' }), 'utf8');
  const linuxRes = await scanDesktopApps({
    platform: 'linux',
    home: linuxHome,
    hostArch: 'x64',
    desktopDirs: [],
    binDirs: [],
    flatpakDirs: [],
    snapDirs: [],
    catalog: DESKTOP_CATALOG.filter((e) => e.id === 'hermes-desktop'),
  });
  assert.equal(linuxRes.installed.length, 1);
  assert.equal(linuxRes.installed[0].version, 'built 2026-09-12');

  // Windows MSIX with placeholder 0.0.0.0 reports 'unknown' instead of '0.0.0.0'
  const winStamp = path.join(tmp, 'win-stamp', 'desktop-build-stamp.json');
  fs.mkdirSync(path.dirname(winStamp), { recursive: true });
  fs.writeFileSync(winStamp, JSON.stringify({ version: '0.0.0', builtAt: '2026-09-12T00:00:00Z' }), 'utf8');
  const winCatalog = [
    {
      ...DESKTOP_CATALOG.find((e) => e.id === 'claude-desktop'),
      exePaths: [],
    },
    {
      ...DESKTOP_CATALOG.find((e) => e.id === 'hermes-desktop'),
      exePaths: [],
      stampPath: winStamp,
    },
  ];
  const fakePwsh = path.join(tmp, 'pwsh.exe');
  const fakeWinPs = path.join(tmp, 'powershell.exe');
  const winRes = await scanDesktopApps({
    platform: 'win32',
    hostArch: 'arm64',
    catalog: winCatalog,
    resolveWindowsCommand: () => ({ path: fakePwsh, blockedCwdShadow: false, isBatch: false }),
    resolveWindowsPowerShellExe: () => fakeWinPs,
    execCapture: async () => ({
      code: 0,
      stdout: JSON.stringify({
        appxOk: true,
        appx: [{ Name: 'Claude', PackageFamilyName: 'Claude_pzs8sxrjxfjjc', Version: '0.0.0.0', Architecture: 'Arm64', InstallLocation: 'C:\\WindowsApps\\Claude' }],
        exeVersions: {},
      }),
      stderr: '',
    }),
  });
  const winById = new Map(winRes.apps.map((a) => [a.id, a]));
  assert.equal(winById.get('claude-desktop').version, 'unknown');
  assert.equal(winById.get('hermes-desktop').version, 'built 2026-09-12');
});
});

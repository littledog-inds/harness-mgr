// #637: desktop CLI companions, registry-merged desktop detection, Linux/manual app installs with a
// post-manual rescan, and `hm uninstall` for desktop apps and harnesses.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';
import { DESKTOP_CATALOG, detectCompanionBinaries, getPathAnchoredProcessNames, scanDesktopApps } from '../../src/desktop.js';
import { collectDesktopCliItems, detectCliCompanions, DESKTOP_CLI_COMPANIONS, isCliCompanion } from '../../src/desktop-cli-companions.js';
import { buildRegistryDesktopEntry, mergeRegistryDesktopApps, registryAppDesktopId } from '../../src/desktop-registry.js';
import { resolveRegistryInstallAction, validateInstallAction, validateRegistryPayload } from '../../src/registry.js';
import { isEntrySupportedInEnvironment } from '../../src/discover.js';
import { DOCTOR_KIND_META } from '../../src/doctor-kinds.js';
import { IN_MEMORY_DOCTOR_KINDS } from '../../src/doctor-worker.js';
import { runDoctorDiagnostics } from '../../src/doctor/diagnostics.js';
import { applyUninstall, planUninstall, publicUninstallPlan, runUninstall, uninstallKindOf, uninstallRefusal } from '../../src/uninstall.js';
import { findHarnessEntry, harnessPackageItem, resolveAppUninstallAction } from '../../src/uninstall-targets.js';
import { cmdUninstall, resolveUninstallTarget } from '../../src/cli/uninstall.js';
import { createCliContext, parseCliArgs, findCommandSpec } from '../../src/cli/shared.js';
import { canOfferUninstall, resolveTuiUninstallTarget } from '../../src/tui/actions/uninstall.js';
import { findInstalledDesktopApp, runManualAppInstall, verifyDesktopAppInstall } from '../../src/cli/app-install.js';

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

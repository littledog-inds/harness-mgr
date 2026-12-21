// Independent OS observations for #1447. Share product metadata, never hm scan results.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRegularFileNoFollowSafe } from '../../src/fs-safe.js';
import { IS_WSL, resolveAuthoritativeWindowsSystemRoot } from '../../src/platform.js';
import { getPosixCommandPathDirs } from '../../src/inventory-cache.js';
import { resolveHomebrewExecutable } from '../../src/registry.js';
import { LINUX_DESKTOP_SPECS } from '../../src/desktop/catalog.js';
import { hasNativeBinaryMagic, LEGACY_LINUX_REX_GUI_PATHS } from '../../src/rex-sandbox.js';

const lower = value => value.toLowerCase();
const lines = text => text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
const safeCommand = name => typeof name === 'string' && /^[a-z0-9][a-z0-9._+-]{0,63}$/i.test(name);

// Only expose known probe names and process status, never paths or captured output.
export class ProbeError extends Error {
  constructor(file, result) {
    const name = path.basename(file);
    const known = ['discover', 'status', 'sh', 'brew', 'lsregister', 'plutil', 'powershell.exe', 'reg.exe', 'where.exe'];
    const code = result.error?.code || result.signal;
    const reason = /^[A-Z0-9_]+$/.test(code) ? code : 'exit ' + result.status;
    super((known.includes(name) ? name : 'native probe') + ' failed (' + reason + ')');
  }
}

function run(file, args, { env = process.env, absent = [], input } = {}) {
  const result = spawnSync(file, args, {
    env, input, encoding: 'utf8', shell: false, windowsHide: true,
    timeout: 30000, maxBuffer: 64 * 1024 * 1024,
  });
  if (!result.error && result.status === 0) return result.stdout;
  if (!result.error && absent.includes(result.status)) return '';
  throw new ProbeError(file, result);
}

function entries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return [];
    throw error;
  }
}

function fileAt(file, executable = false) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && (!executable || Boolean(stat.mode & 0o111));
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) return false;
    throw error;
  }
}

function windowsInventory(system, exec, file) {
  // Only query the current user's packages. Never treat another publisher as a pinned family.
  const key = 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
  const registry = exec(path.win32.join(system, 'reg.exe'), ['query', key], { absent: [1] });
  const powershell = path.win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const appx = exec(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-AppxPackage -ErrorAction Stop | ForEach-Object { $_.PackageFamilyName + "|" + $_.InstallLocation }']);
  const packages = lines(appx).map(line => line.split('|'));
  const registered = new Set();
  for (const line of lines(registry)) {
    const parts = path.win32.basename(line).split('_');
    if (parts.length === 5 && parts[0] && parts[4]) registered.add(lower(parts[0] + '_' + parts[4]));
  }
  return app => {
    const matches = family => app.appxFamilyName
      ? family === lower(app.appxFamilyName)
      : app.appxNames?.some(name => lower(name) === family.split('_')[0]);
    for (const [family, root] of packages) {
      if (matches(lower(family))) return 'Get-AppxPackage';
      // A shared package alone is insufficient. Check the product executable.
      const shared = app.sharedAppx;
      if (shared && lower(shared.name) === lower(family.split('_')[0]) &&
          /^[a-z]:[\\/]/i.test(root) && !root.includes('..') && /^[\w. +()-]+\.exe$/i.test(shared.exeName) &&
          file(path.win32.join(root, 'app', shared.exeName))) return 'Get-AppxPackage';
    }
    if ([...registered].some(matches)) return 'HKCU AppModel';
    return null;
  };
}

function windowsExe(app, env, file) {
  const roots = [env.ProgramFiles, env.LOCALAPPDATA];
  if (env.LOCALAPPDATA) roots.push(path.win32.join(env.LOCALAPPDATA, 'Programs'));
  for (const exe of app.exePaths || []) {
    if (!/^[a-z]:[\\/]/i.test(exe) || exe.includes('..')) continue;
    if (file(exe)) return true;
    // Check other install scopes even when hm only knows one.
    const name = path.win32.basename(exe);
    const folder = path.win32.basename(path.win32.dirname(exe));
    for (const root of roots) {
      if (root && /^[a-z]:[\\/]/i.test(root) && folder && folder !== '..' &&
          file(path.win32.join(root, folder, name))) return true;
    }
  }
  return false;
}

function macInventory(home, exec, brew, file, appDirs = ['/Applications', path.join(home, 'Applications')]) {
  const packages = kind => new Set(brew ? lines(exec(brew, ['list', kind, '-1'])) : []);
  const casks = packages('--cask');
  const formulas = packages('--formula');
  const prefix = formulas.size ? exec(brew, ['--prefix']).trim() : '';
  const locations = new Set();
  for (const dir of appDirs) {
    for (const entry of entries(dir)) {
      if (entry.isDirectory() && entry.name.endsWith('.app')) locations.add(path.join(dir, entry.name));
    }
  }
  const lsregister = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
  for (const line of lines(exec(lsregister, ['-dump']))) {
    if (!line.startsWith('path:')) continue;
    const location = line.slice(5).trim().replace(/ \(0x[\da-f]+\)$/i, '');
    const posix = location.replaceAll('\\', '/');
    if (posix.includes('/.Trash/') || posix.startsWith('/Volumes/')) continue;
    if (path.isAbsolute(location) && location.endsWith('.app') && path.normalize(location) === location) locations.add(location);
  }
  const bundles = [];
  for (const location of locations) {
    const { bytes } = readRegularFileNoFollowSafe(path.join(location, 'Contents', 'Info.plist'), {
      maxBytes: 1024 * 1024, skipTruncated: true,
    });
    if (!bytes?.length) continue; // Ignore stale LaunchServices records.
    const id = exec('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', '-'],
      { input: bytes, absent: [1] }).trim();
    if (id) bundles.push({ name: lower(path.basename(location)), id: lower(id) });
  }
  return (item, app) => {
    const installedFormula = name => {
      if (!formulas.has(name)) return false;
      const commands = [item.checkCmd, ...(item.altCmds || []), ...(item.commands || [])].filter(safeCommand);
      if (!commands.length) return true;
      // A library can share its formula name with a separately packaged CLI.
      return path.posix.isAbsolute(prefix) && safeCommand(name) && commands.some(cmd =>
        file(path.posix.join(prefix, 'opt', name, 'bin', cmd), true));
    };
    const install = item.installMac || item.defaultInstall;
    if (install?.cmd && path.posix.basename(install.cmd) === 'brew' && install.args?.[0] === 'install') {
      const cask = install.args.includes('--cask');
      const name = install.args.at(-1);
      if (cask ? casks.has(name) : installedFormula(name)) return cask ? 'brew cask' : 'brew formula';
    }
    if (casks.has(item.brewCask)) return 'brew cask';
    if (installedFormula(item.brewFormula)) return 'brew formula';
    if (!app) return null;
    for (const { name, id } of bundles) {
      if (app.macBundleIds?.length) {
        if (app.macBundleIds.some(p => p.endsWith('*') ? id.startsWith(lower(p.slice(0, -1))) : id === lower(p))) {
          return 'CFBundleIdentifier';
        }
      } else if (app.macAppNames?.some(n => lower(n) === name)) return 'app bundle';
    }
    return null;
  };
}

function linuxLaunchers(home, file, appDirs = ['/usr/share/applications', path.join(home, '.local/share/applications')]) {
  const launchers = new Set();
  for (const dir of appDirs) {
    for (const entry of entries(dir)) {
      if (!entry.isFile() || !entry.name.endsWith('.desktop')) continue;
      const { raw } = readRegularFileNoFollowSafe(path.join(dir, entry.name), { maxBytes: 128 * 1024 });
      if (!raw) continue;
      const section = String(raw).split(/^\[/m).find(s => s.startsWith('Desktop Entry]'));
      if (!section || /^Hidden=true\s*$/mi.test(section)) continue;
      const command = section.match(/^Exec=(?:"([^"\r\n]+)"|([^\s"]+))/m);
      const target = command?.[1] || command?.[2];
      if (!target || (target.startsWith('/') && !file(target, true))) continue;
      launchers.add(lower(entry.name.slice(0, -8)));
      const name = section.match(/^Name=(.+)$/m)?.[1].trim();
      if (name) launchers.add(lower(name));
    }
  }
  return launchers;
}

function npmInstalled(pkg, env, home, win, file) {
  if (typeof pkg !== 'string' || !/^(?:@[\w-]+\/)?[\w-][\w.-]*$/.test(pkg)) return false;
  const p = win ? path.win32 : path.posix;
  const prefixes = win ? [env.APPDATA && p.join(env.APPDATA, 'npm'), p.dirname(process.execPath)]
    : ['/usr', '/usr/local', p.dirname(p.dirname(process.execPath)), p.join(home, '.npm-global')];
  return [...prefixes, env.npm_config_prefix].some(prefix => prefix && p.isAbsolute(prefix) &&
    file(p.join(prefix, win ? '' : 'lib', 'node_modules', pkg, 'package.json')));
}

export function createProbe({
  platform = process.platform, home = os.homedir(), env = process.env, isWsl = IS_WSL,
  system, exec = run, file = fileAt, brew, appDirs,
} = {}) {
  const win = platform === 'win32';
  const linux = platform === 'linux';
  if (win) system ??= path.win32.join(resolveAuthoritativeWindowsSystemRoot() || 'C:\\Windows', 'System32');
  const msix = win && windowsInventory(system, exec, file);
  const mac = platform === 'darwin' && macInventory(home, exec, brew ?? resolveHomebrewExecutable(), file, appDirs);
  const launchers = linux && linuxLaunchers(home, file, appDirs);
  const searchEnv = linux && isWsl ? {
    ...env, PATH: getPosixCommandPathDirs(env.PATH, { isWsl }).join(':'),
  } : env;
  const found = new Map();
  function commandFile(p, cmd) {
    if (!file(p, !win) || /[\\/](?:copilot-shim|remote-cli)[\\/]/i.test(p)) return false;
    if (win || cmd !== 'rex') return true;
    // Perl's unrelated rex script is also common on POSIX.
    let target;
    try {
      target = fs.realpathSync(p);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) return false;
      throw error;
    }
    if (linux && LEGACY_LINUX_REX_GUI_PATHS.has(target)) return false;
    const head = readRegularFileNoFollowSafe(target, { maxBytes: 8 });
    return head.status === 'ok' && hasNativeBinaryMagic(head.bytes, platform);
  }
  function onPath(cmd) {
    if (!safeCommand(cmd)) return false;
    if (!found.has(cmd)) {
      // Positional argument only. Ignore shell builtins, aliases and relative paths.
      const output = win
        ? exec(path.win32.join(system, 'where.exe'), ['$PATH:' + cmd], { absent: [1] })
        : exec('/bin/sh', ['-c', 'command -v "$1"', 'qa', cmd], { env: searchEnv, absent: [1, 127] });
      found.set(cmd, lines(output).some(p => (win ? /^[a-z]:[\\/]/i : /^\//).test(p) && commandFile(p, cmd)));
    }
    return found.get(cmd);
  }

  return (item, app) => {
    let commands = [item.checkCmd, ...(item.commands || []), ...(item.altCmds || [])].filter(safeCommand);
    if (app) {
      for (const companion of app.companionBinaries || []) {
        if (companion.kind !== 'cli') continue;
        commands.push(companion.command, ...(companion.altCommands || []));
        for (const edition of companion.editions || []) commands.push(edition.command);
      }
      if (win) {
        const source = msix(app);
        if (source) return source;
        if (windowsExe(app, env, file)) return 'Windows exe';
      }
      if (linux) {
        const spec = app.linuxSpec || LINUX_DESKTOP_SPECS[app.id];
        const bins = [...(spec?.bins || []), ...(spec?.edition?.bins || [])];
        // A bare zed can be the ZFS daemon. Require editor-specific evidence there.
        const ambiguous = app.id === 'zed-editor' && !launchers.has('zed');
        if (ambiguous) commands = commands.filter(c => c !== 'zed');
        if (bins.some(bin => !(ambiguous && bin === '/usr/bin/zed') && file(bin, true))) return 'Linux binary';
        const names = [app.id, app.name, item.id.replace(/^app-/, ''), ...commands,
          ...bins.map(bin => path.posix.basename(bin))];
        if (item.installLinux?.cmd === 'flatpak') names.push(item.installLinux.args.at(-1));
        if (names.some(n => n && launchers.has(lower(n)))) return '.desktop';
      }
    }
    if (mac) {
      const source = mac(item, app);
      if (source) return source;
    }
    if (commands.some(onPath)) return win ? 'where.exe' : 'command -v';
    if (linux) {
      for (const cmd of commands.filter(safeCommand)) {
        if (commandFile('/usr/bin/' + cmd, cmd)) return '/usr/bin';
        if (commandFile('/opt/' + cmd + '/bin/' + cmd, cmd) || commandFile('/opt/' + cmd + '/' + cmd, cmd)) return '/opt';
      }
    }
    if ([item.npmPkg, ...(item.npmPackages || [])].some(pkg => npmInstalled(pkg, env, home, win, file))) {
      return 'global npm package';
    }
    return null;
  };
}

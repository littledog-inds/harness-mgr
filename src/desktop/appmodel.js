import { resolveWindowsRegExe } from '../win-system-root.js';
import { runExecCapture } from './shared.js';

export const APPMODEL_TIMEOUT_MS = 2000;
const KEY = 'Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
const PREFIX = `HKEY_CURRENT_USER\\${KEY}\\`.toLowerCase();
// Only main packages have an empty resource ID. Ignore bundles and language/resource packs.
const FULL_NAME = /^([a-z0-9.-]{3,50})_(\d{1,5}(?:\.\d{1,5}){3})_(arm64|arm|x64|x86|neutral)__([a-z0-9]{13})$/i;

/**
 * Read direct package subkeys only. Keep the latest version per family and architecture.
 * @param {string} output
 * @param {string[]} [names]
 */
export function parseAppModelPackages(output, names) {
  const wanted = names && new Set(names.map(name => name.toLowerCase()));
  const all = [];
  const packages = new Map();
  for (const line of output.split(/\r?\n/)) {
    if (line.slice(0, PREFIX.length).toLowerCase() !== PREFIX) continue;
    const fullName = line.slice(PREFIX.length);
    const match = FULL_NAME.exec(fullName);
    if (!match || (wanted && !wanted.has(match[1].toLowerCase()))) continue;
    const [, Name, Version, Architecture, publisher] = match;
    const parts = Version.split('.').map(Number);
    if (parts.some(n => n > 65535)) continue;
    const PackageFamilyName = `${Name}_${publisher}`;
    if (!wanted) {
      all.push({ Name, Version, Architecture, PackageFamilyName });
      continue;
    }
    const key = `${PackageFamilyName}_${Architecture}`.toLowerCase();
    const rank = parts.map(n => String(n).padStart(5, '0')).join('');
    const prev = packages.get(key);
    if (!prev || rank > prev.rank) {
      packages.set(key, { rank, pkg: { Name, Version, Architecture, PackageFamilyName, PackageFullName: fullName } });
    }
  }
  if (!wanted) return all;
  return [...packages.values()].sort((a, b) => a.rank.localeCompare(b.rank) ||
    a.pkg.PackageFullName.localeCompare(b.pkg.PackageFullName, 'en')).map(entry => entry.pkg);
}

/**
 * @feature subprocess
 * @boundary Queries current-user AppModel package names via kernel-resolved System32 reg.exe with shell: false.
 * @param {Record<string, any>} [opts]
 */
export async function queryAppModelPackages(opts = {}) {
  const exe = (opts.resolveWindowsRegExe || resolveWindowsRegExe)({ fs: opts.systemRootFs });
  if (!exe || opts.signal?.aborted) return null;
  try {
    const res = await runExecCapture(opts.execCapture, exe, ['query', `HKCU\\${KEY}`], {
      timeoutMs: opts.timeoutMs ?? APPMODEL_TIMEOUT_MS, platform: 'win32', signal: opts.signal,
      spawn: opts.spawn, resolveWindowsTaskkillExe: opts.resolveWindowsTaskkillExe,
    });
    if (res.error || res.signal || res.aborted || res.timedOut || res.truncated || res.code !== 0) return null;
    return parseAppModelPackages(res.stdout, opts.names);
  } catch {
    return null; // Registry access is optional. Never expose subprocess diagnostics.
  }
}

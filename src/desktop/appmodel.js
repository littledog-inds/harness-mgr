import { resolveWindowsRegExe } from '../win-system-root.js';
import { runExecCapture } from './shared.js';

const PACKAGES = 'Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
const PREFIX = `HKEY_CURRENT_USER\\${PACKAGES}\\`.toLowerCase();
export const APPMODEL_TIMEOUT_MS = 2000;

/**
 * Only accept direct main-package subkeys. Resource packs have a nonempty
 * resource ID between the last two underscores. Never infer launch targets.
 * @param {string} stdout
 */
export function parseAppModelPackages(stdout) {
  const packages = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.toLowerCase().startsWith(PREFIX)) continue;
    const match = /^([a-z0-9.-]{3,50})_(\d{1,5}(?:\.\d{1,5}){3})_(x64|x86|arm64|arm|neutral)__([a-z0-9]{13})$/i.exec(line.slice(PREFIX.length));
    if (!match) continue;
    const [, Name, Version, Architecture, publisher] = match;
    if (Version.split('.').some(part => Number(part) > 65535)) continue;
    packages.push({ Name, Version, Architecture, PackageFamilyName: `${Name}_${publisher}` });
  }
  return packages;
}

/**
 * @param {Record<string, any>} [opts]
 * @feature subprocess
 * @boundary Queries current-user AppModel package subkeys with the kernel-resolved System32 reg.exe and shell: false.
 */
export async function queryAppModelPackages(opts = {}) {
  const reg = (opts.resolveWindowsRegExe || resolveWindowsRegExe)();
  if (!reg || opts.signal?.aborted) return null;
  const res = await runExecCapture(opts.execCapture, reg, ['query', `HKCU\\${PACKAGES}`], {
    timeoutMs: APPMODEL_TIMEOUT_MS,
    platform: 'win32',
    signal: opts.signal,
    spawn: opts.spawn,
    resolveWindowsTaskkillExe: opts.resolveWindowsTaskkillExe,
  });
  if (res.code !== 0 || res.aborted || res.timedOut || res.truncated) return null;
  return parseAppModelPackages(res.stdout);
}

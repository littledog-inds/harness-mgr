/**
 * Single install-spec resolver for catalog harnesses (#632), shared by the scanner (`defaultInstall`
 * on scanned rows) and Discover (install rows), so both pick the same installer for one platform.
 */
import { resolveHomebrewExecutable } from './registry.js';

import { installActionRunsOn } from './install-action-platform.js';
export { classifyInstallActionPlatform } from './install-action-platform.js';

/**
 * Resolve the install action for a catalog harness on one platform.
 *
 * Order: use explicit Windows/Linux installers first. Elsewhere: macOS `installMac` (a Homebrew action only when
 * Homebrew is available), then a `defaultInstall` that runs on the platform, then `wslInstall`, then the
 * first npm package. Returns null when nothing applies (a manual install).
 *
 * @param {Record<string, any>} harness
 * @param {{ platform?: string, brewCmd?: string|null, env?: Record<string,string|undefined> }} [opts]
 *   `brewCmd`: a string uses that Homebrew binary, null means Homebrew is absent, and undefined probes
 *   the host (or assumes `brew` when `platform` is given explicitly, for reproducible captures).
 * @returns {{ label: string, cmd: string, args: string[] } | null}
 */
export function resolveHarnessInstallSpec(harness, opts = {}) {
  if (!harness || typeof harness !== 'object') return null;
  const explicitPlatform = typeof opts.platform === 'string';
  const platform = explicitPlatform ? opts.platform : process.platform;
  const specific = platform === 'win32' ? harness.installWin : platform === 'darwin' ? harness.installMac :
    platform === 'linux' || platform === 'wsl' ? harness.installLinux : null;
  const target = platform === 'wsl' ? 'linux' : platform;
  const usable = action => {
    if (!action?.cmd || !installActionRunsOn(action, target)) return null;
    if (action.cmd !== 'brew') return action;
    const brewCmd = opts.brewCmd !== undefined ? opts.brewCmd : explicitPlatform ? 'brew'
      : resolveHomebrewExecutable(opts.env ? { env: opts.env } : {});
    if (typeof brewCmd !== 'string' || !brewCmd.trim()) return null;
    return brewCmd === action.cmd ? action : { ...action, cmd: brewCmd };
  };
  const unix = platform !== 'win32' && harness.knowledgeInstallUnix;
  const custom = harness.custom && harness.knowledgeCustomFields?.includes('defaultInstall');
  const installer = usable(specific) || (custom && usable(harness.defaultInstall)) || usable(unix) || usable(harness.defaultInstall);
  if (installer || platform === 'win32') return installer;
  if (typeof harness.wslInstall === 'string' && harness.wslInstall.trim()) {
    const cmdStr = harness.wslInstall.trim();
    return { label: cmdStr, cmd: 'bash', args: ['-lc', cmdStr] };
  }
  const pkg = Array.isArray(harness.npmPackages) && typeof harness.npmPackages[0] === 'string' ? harness.npmPackages[0].trim() : '';
  if (pkg) {
    return { label: `npm install -g ${pkg}@latest`, cmd: 'npm', args: ['install', '-g', `${pkg}@latest`] };
  }
  return null;
}

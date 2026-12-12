/**
 * Single install-spec resolver for catalog harnesses (#632), shared by the scanner (`defaultInstall`
 * on scanned rows) and Discover (install rows), so both pick the same installer for one platform.
 */
import { resolveHomebrewExecutable } from './registry.js';

/**
 * Classify the platform an install action can run on: `win32`, `darwin` (Homebrew cask), `unix`
 * (bash/sh/brew formula), `generic` (npm, uv, cargo, ...), or null when the action has no command.
 */
export function classifyInstallActionPlatform(spec) {
  const cmd = typeof spec === 'string' ? spec : spec?.cmd;
  if (typeof cmd !== 'string' || !cmd.trim()) return null;
  const base = (cmd.trim().split(/[\\/]/).pop() || '').toLowerCase().replace(/\.exe$/, '');
  if (base === 'winget' || base === 'pwsh' || base === 'powershell' || base === 'cmd') return 'win32';
  if (base === 'brew') {
    const args = Array.isArray(spec?.args) ? spec.args : [];
    return args.includes('--cask') ? 'darwin' : 'unix';
  }
  if (base === 'bash' || base === 'sh') return 'unix';
  if (base === 'flatpak') return 'linux';
  return 'generic';
}

function actionRunsOn(spec, platform) {
  const kind = classifyInstallActionPlatform(spec);
  if (!kind) return false;
  if (kind === 'win32') return platform === 'win32';
  if (kind === 'darwin') return platform === 'darwin';
  if (kind === 'unix') return platform !== 'win32';
  if (kind === 'linux') return platform === 'linux';
  return true;
}

/**
 * Resolve the install action for a catalog harness on one platform.
 *
 * Order: Windows uses `defaultInstall`. Elsewhere: macOS `installMac` (a Homebrew action only when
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
  if (platform === 'win32') return harness.defaultInstall?.cmd ? harness.defaultInstall : null;

  const mac = harness.installMac;
  if (platform === 'darwin' && mac?.cmd) {
    if ((String(mac.cmd).trim().split(/[\\/]/).pop() || '').toLowerCase() !== 'brew') return mac;
    const brewCmd =
      opts.brewCmd !== undefined
        ? opts.brewCmd
        : explicitPlatform
          ? 'brew'
          : resolveHomebrewExecutable(opts.env ? { env: opts.env } : {});
    if (typeof brewCmd === 'string' && brewCmd.trim()) {
      return brewCmd === mac.cmd ? mac : { ...mac, cmd: brewCmd };
    }
    // No Homebrew: fall through to the script installer rather than a command that cannot run.
  }
  // A cross-platform `defaultInstall` (npm, uv, a POSIX script) is the declared installer: use it as is.
  if (harness.defaultInstall?.cmd && actionRunsOn(harness.defaultInstall, platform)) return harness.defaultInstall;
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

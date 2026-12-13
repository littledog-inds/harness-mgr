/**
 * Classify the platform an install action can run on: `win32`, `darwin` (Homebrew cask), `unix`
 * (bash/sh/brew formula), `generic` (npm, uv, cargo, ...), or null when the action has no command.
 */
export function classifyInstallActionPlatform(spec) {
  const cmd = typeof spec === 'string' ? spec : spec?.cmd;
  if (typeof cmd !== 'string' || !cmd.trim()) return null;
  const executable = cmd.trim();
  if (/^[a-z]:[\\/]|^\\\\|\.(?:bat|cmd|exe)$/i.test(executable)) return 'win32';
  const base = (executable.split(/[\\/]/).pop() || '').toLowerCase();
  if (base === 'winget' || base === 'pwsh' || base === 'powershell' || base === 'cmd') return 'win32';
  if (base === 'brew') {
    const args = Array.isArray(spec?.args) ? spec.args : [];
    return args.includes('--cask') ? 'darwin' : 'unix';
  }
  if (base === 'bash' || base === 'sh') return 'unix';
  if (base === 'flatpak') return 'linux';
  return 'generic';
}

export function installActionRunsOn(spec, platform) {
  const kind = classifyInstallActionPlatform(spec);
  if (!kind) return false;
  if (kind === 'win32') return platform === 'win32';
  if (kind === 'darwin') return platform === 'darwin';
  if (kind === 'unix') return platform !== 'win32';
  if (kind === 'linux') return platform === 'linux';
  return true;
}

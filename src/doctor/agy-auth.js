// Antigravity OAuth presence. Query only entry metadata, never a password or token.
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { lstatSafe } from '../fs-safe.js';
import { resolveLocalPathSafe } from '../ecosystem/shared.js';
import { resolveAuthoritativeWindowsSystemRoot } from '../platform.js';
import { getEnvCaseInsensitive } from '../win-system-exe.js';

export function hasAgyTokenFile(homeDir) {
  const home = resolveLocalPathSafe(homeDir, { rejectProtectedAuth: false });
  if (!home.isDirectory) return false;
  const dir = resolveLocalPathSafe(path.join(home.path, '.gemini', 'antigravity-cli'), { maxHops: 0 });
  if (!dir.isDirectory) return false;
  const stat = lstatSafe(path.join(dir.path, 'antigravity-oauth-token'));
  return Boolean(stat?.isFile() && stat.size > 0);
}

/**
 * Return null when the native store cannot answer. Never use a host keyring for a
 * sandbox or a different home. WSL uses its own Linux session bus.
 * @param {string | null} homeDir
 * @param {{ platform?: string, account?: typeof os.userInfo, env?: Record<string, string | undefined>, run?: typeof spawnSync,
 *   systemRoot?: typeof resolveAuthoritativeWindowsSystemRoot }} [opts]
 * @returns {boolean | null}
 * @feature subprocess
 * @boundary Checks Antigravity OAuth entry metadata through a bounded system tool. Discards credential store output after the presence check.
 */
export function agyKeyringPresence(homeDir, {
  platform = process.platform, account = os.userInfo, env = process.env, run = spawnSync,
  systemRoot = resolveAuthoritativeWindowsSystemRoot,
} = {}) {
  if (
    !homeDir ||
    String(getEnvCaseInsensitive(env, 'HM_SANDBOX_ROOT')).trim() ||
    /^(?:1|true|yes)$/i.test(String(getEnvCaseInsensitive(env, 'HM_DISABLE_HOST_DISCOVERY')).trim())
  ) {
    return null;
  }
  try {
    const paths = platform === 'win32' ? path.win32 : path.posix;
    const { homedir, uid } = account();
    if (!paths.isAbsolute(homeDir) || !homedir || paths.relative(homedir, homeDir) !== '') return null;
    const options = {
      encoding: 'utf8', shell: false, windowsHide: true, timeout: 1500, killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024, stdio: ['ignore', 'pipe', 'ignore'], env: {},
    };
    if (platform === 'darwin') {
      const res = run('/usr/bin/security', ['find-generic-password', '-s', 'gemini', '-a', 'antigravity'],
        { ...options, cwd: '/', stdio: 'ignore' });
      if (res.error || res.signal) return null;
      return res.status === 0 ? true : res.status === 44 ? false : null; // errSecItemNotFound
    }
    if (platform === 'win32') {
      const root = systemRoot();
      if (!root) return null;
      const cwd = paths.join(root, 'System32');
      const res = run(paths.join(cwd, 'cmdkey.exe'), ['/list:gemini:antigravity'],
        { ...options, cwd, env: { SystemRoot: root } });
      if (res.error || res.status !== 0) return null;
      // cmdkey localizes its field labels. Match the complete generic target value.
      const lines = String(res.stdout).split(/\r?\n/);
      if (lines.some(line => line.slice(line.indexOf(':') + 1).trim() === 'LegacyGeneric:target=gemini:antigravity')) {
        return true;
      }
      // An unrecognized/localized empty response cannot establish absence.
      return lines.some(line => line.trim() === '* NONE *') ? false : null;
    }
    if (platform === 'linux' && Number.isSafeInteger(uid) && uid >= 0) {
      const address = `unix:path=/run/user/${uid}/bus`;
      // Restrict the probe to the local account bus. D-Bus also supports remote
      // addresses and executable transports, which must never come from the environment.
      if (env.DBUS_SESSION_BUS_ADDRESS && env.DBUS_SESSION_BUS_ADDRESS.split(',guid=')[0] !== address) return null;
      const res = run('/usr/bin/busctl', [
        `--address=${address}`, '--auto-start=no', '--json=short', 'call', 'org.freedesktop.secrets',
        '/org/freedesktop/secrets', 'org.freedesktop.Secret.Service', 'SearchItems',
        'a{ss}', '2', 'service', 'gemini', 'username', 'antigravity',
      ], { ...options, cwd: '/' });
      if (res.error || res.status !== 0) return null;
      const { type, data } = JSON.parse(res.stdout);
      if (type !== 'aoao' || !Array.isArray(data) || data.length !== 2 || !data.every(Array.isArray)) return null;
      return data.some(items => items.length > 0); // unlocked and locked matches, respectively
    }
  } catch {
    // Account lookup, missing tools and unreadable stores carry no auth signal.
  }
  return null;
}

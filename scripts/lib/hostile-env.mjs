// Hostile-environment builder for the CI leg in #652. Pure helpers, no I/O beyond mkdir.
// Zero runtime dependencies; Node >=20 ESM; shell: false.

import fs from 'node:fs';
import path from 'node:path';

export const HOSTILE_LANG = 'tr_TR.UTF-8';
// UTC+12:45 (+13:45 in summer): a non-whole-hour offset.
export const HOSTILE_TZ = 'Pacific/Chatham';
// Windows rejects `"<>|:*?` and trailing dots or spaces, so this set is legal on every platform.
export const HOSTILE_DIR_NAME = "hm hostile Ünïcödé 日本語 $HOME & ; ( ) ' ! #";
// Matches the classic MAX_PATH limit that long-path support lifts.
export const WINDOWS_MAX_PATH = 260;

/**
 * Nested directory segments that push `root` past `minLength` characters.
 *
 * @param {string} root
 * @param {number} [minLength]
 * @returns {string[]}
 */
export function longPathSegments(root, minLength = WINDOWS_MAX_PATH + 20) {
  const segments = [];
  let length = root.length;
  while (length < minLength) {
    const segment = `long-segment-${String(segments.length).padStart(2, '0')}-${'x'.repeat(40)}`;
    segments.push(segment);
    length += segment.length + 1;
  }
  return segments;
}

/**
 * Create the hostile home under `root` and return the environment overrides for a child process.
 *
 * @param {string} root Existing directory that holds the hostile home.
 * @param {{ platform?: NodeJS.Platform, longPath?: boolean, hostileTmp?: boolean }} [options]
 * @returns {{ home: string, base: string, env: Record<string, string> }}
 */
export function createHostileHome(root, { platform = process.platform, longPath = false, hostileTmp = true } = {}) {
  const home = path.join(root, HOSTILE_DIR_NAME);
  // The home itself stays short: `os.homedir()` throws ENOBUFS on Windows when the profile path is long.
  // The long segments sit below it, where the config, data, cache, and temp directories live.
  const base = longPath ? path.join(home, ...longPathSegments(home)) : home;
  const dirs = {
    config: path.join(base, '.config'),
    data: path.join(base, '.local', 'share'),
    cache: path.join(base, '.cache'),
    tmp: path.join(base, 'tmp'),
    appData: path.join(base, 'AppData', 'Roaming'),
    localAppData: path.join(base, 'AppData', 'Local'),
  };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const env = {
    HOME: home,
    XDG_CONFIG_HOME: dirs.config,
    XDG_DATA_HOME: dirs.data,
    XDG_CACHE_HOME: dirs.cache,
    LANG: HOSTILE_LANG,
    LC_ALL: HOSTILE_LANG,
    TZ: HOSTILE_TZ,
    NO_COLOR: '1',
  };
  if (platform === 'win32') {
    Object.assign(env, { USERPROFILE: home, APPDATA: dirs.appData, LOCALAPPDATA: dirs.localAppData });
    if (hostileTmp) Object.assign(env, { TEMP: dirs.tmp, TMP: dirs.tmp });
  } else if (hostileTmp) {
    env.TMPDIR = dirs.tmp;
  }
  return { home, base, env };
}

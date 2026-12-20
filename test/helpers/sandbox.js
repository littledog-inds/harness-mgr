// Reusable isolated sandbox, temp-dir, and process.env fixtures for tests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from './rm-temp.js';

const DEFAULT_ISOLATED_ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'HM_CONFIG_DIR',
  'HM_CACHE_DIR',
  'HM_BACKUP_DIR',
  'HM_OFFLINE',
  'NO_COLOR',
  'FORCE_COLOR',
  'COLORTERM',
  'HM_NO_COLOR',
];

/**
 * Create parent directories recursively and write a file.
 *
 * @param {string} filePath
 * @param {string | Buffer} content
 * @param {BufferEncoding} [encoding='utf8']
 * @returns {string}
 */
export function writeFileEnsure(filePath, content, encoding = 'utf8') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (Buffer.isBuffer(content)) {
    fs.writeFileSync(filePath, content);
  } else {
    fs.writeFileSync(filePath, content, encoding);
  }
  return filePath;
}

/**
 * Create a realpath-resolved temporary directory.
 * Accepts `(t, prefix)` to auto-register `t.after(() => rmTemp(dir))`, or `(prefix)`.
 *
 * @param {import('node:test').TestContext | string} [tOrPrefix]
 * @param {string} [maybePrefix='hm-test-']
 * @returns {string}
 */
export function makeTempDir(tOrPrefix = 'hm-test-', maybePrefix = 'hm-test-') {
  const hasTestCtx = Boolean(tOrPrefix && typeof tOrPrefix === 'object' && typeof tOrPrefix.after === 'function');
  const prefix = hasTestCtx ? maybePrefix : typeof tOrPrefix === 'string' ? tOrPrefix : 'hm-test-';
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  if (hasTestCtx) {
    /** @type {import('node:test').TestContext} */ (tOrPrefix).after(() => rmTemp(dir));
  }
  return dir;
}

// Keep the override and the platform fallback pointed at the same cache.
function sandboxCachePaths(root, localAppData) {
  const xdgCacheHome = path.join(root, 'cache');
  const cacheDir = path.join(process.platform === 'win32' ? localAppData : xdgCacheHome, 'harness-mgr');
  return { xdgCacheHome, cacheDir };
}

/**
 * Create an isolated test sandbox with home, config, cache, backup, work, bin, and outside directories,
 * plus pre-populated `env` and `opts` objects ready for `src/backup.js`, `src/dotfiles.js`, and `runHm`.
 *
 * Accepts `(t, opts)`, `(t, prefix)`, or `(opts)`.
 *
 * @param {import('node:test').TestContext | Record<string, any>} [tOrOpts]
 * @param {Record<string, any> | string} [maybeOpts]
 */
export function createSandbox(tOrOpts = {}, maybeOpts = {}) {
  const hasTestCtx = Boolean(tOrOpts && typeof tOrOpts === 'object' && typeof tOrOpts.after === 'function');
  const t = hasTestCtx ? /** @type {import('node:test').TestContext} */ (tOrOpts) : null;
  const rawOpts = hasTestCtx ? maybeOpts : tOrOpts;
  const options = typeof rawOpts === 'string' ? { prefix: rawOpts } : rawOpts && typeof rawOpts === 'object' ? rawOpts : {};

  const {
    prefix = 'hm-sb-',
    extraEnv = {},
    deleteEnv = [],
    deleteCi = false,
    extraPathDirs = [],
    baseEnv = process.env,
    config = null,
    initDirs = true,
  } = options;

  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const homeDir = path.join(root, 'home');
  const xdgConfigHome = path.join(homeDir, '.config');
  const appData = path.join(homeDir, 'AppData', 'Roaming');
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  const configDir = path.join(root, 'config', 'harness-mgr');
  const { xdgCacheHome, cacheDir } = sandboxCachePaths(root, localAppData);
  const backupDir = path.join(configDir, 'backups');
  const codexHome = path.join(homeDir, '.codex');
  const work = path.join(root, 'work');
  const binDir = path.join(root, 'bin');
  const outsideDir = path.join(root, 'outside');

  if (initDirs) {
    for (const d of [homeDir, xdgConfigHome, xdgCacheHome, cacheDir, appData, localAppData, configDir, backupDir, work, binDir, outsideDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
  }

  if (config !== null) {
    writeFileEnsure(path.join(configDir, 'config.json'), JSON.stringify(config, null, 2));
  }

  const basePath = baseEnv.PATH ?? process.env.PATH ?? '';
  const pathParts = [...extraPathDirs, ...(basePath ? [basePath] : [])];
  const env = {
    ...baseEnv,
    PATH: pathParts.join(path.delimiter),
    ...(process.platform === 'win32' && (baseEnv.SystemRoot || process.env.SystemRoot)
      ? { SystemRoot: baseEnv.SystemRoot || process.env.SystemRoot }
      : {}),
    HOME: homeDir,
    USERPROFILE: homeDir,
    CODEX_HOME: codexHome,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    XDG_CONFIG_HOME: xdgConfigHome,
    XDG_CACHE_HOME: xdgCacheHome,
    HM_CONFIG_DIR: configDir,
    HM_CACHE_DIR: cacheDir,
    HM_BACKUP_DIR: backupDir,
    HM_NO_WELCOME: '1',
    HM_NO_AUTO_BACKUP: '1',
    NO_COLOR: '1',
    COLUMNS: '120',
    ...extraEnv,
  };

  if (deleteCi) delete env.CI;
  for (const key of deleteEnv) delete env[key];

  const opts = {
    homeDir,
    configDir,
    backupDir,
    xdgConfigHome,
    appData,
    localAppData,
  };

  const cleanup = () => rmTemp(root);
  if (t) t.after(cleanup);

  return {
    root,
    homeDir,
    home: homeDir,
    configDir,
    cacheDir,
    backupDir,
    work,
    cwd: work,
    codexHome,
    binDir,
    outsideDir,
    xdgConfigHome,
    xdgCacheHome,
    appData,
    localAppData,
    opts,
    env,
    writeFile(relOrAbs, content, encoding = 'utf8') {
      const target = path.isAbsolute(relOrAbs) ? relOrAbs : path.join(homeDir, relOrAbs);
      return writeFileEnsure(target, content, encoding);
    },
    cleanup,
  };
}

/**
 * Isolate `process.env` to a fresh temp directory for tests that import modules reading
 * home/config/cache paths from `process.env`, and restore the prior env on teardown.
 *
 * @param {(fn: () => void) => void} [afterHook]
 * @param {{ prefix?: string, extraEnv?: Record<string, string | undefined>, deleteKeys?: string[] }} [options]
 */
export function isolateProcessEnv(afterHook, options = {}) {
  const { prefix = 'hm-env-', extraEnv = {}, deleteKeys = [] } = options;
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'config');
  const xdgConfigHome = path.join(homeDir, '.config');
  const appData = path.join(homeDir, 'AppData', 'Roaming');
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  const { xdgCacheHome, cacheDir } = sandboxCachePaths(root, localAppData);

  for (const d of [homeDir, configDir, xdgCacheHome, cacheDir, xdgConfigHome, appData, localAppData]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const keys = new Set([...DEFAULT_ISOLATED_ENV_KEYS, ...Object.keys(extraEnv), ...deleteKeys]);
  /** @type {Record<string, string | undefined>} */
  const saved = {};
  for (const k of keys) {
    saved[k] = Object.hasOwn(process.env, k) ? process.env[k] : undefined;
  }

  Object.assign(process.env, {
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    XDG_CONFIG_HOME: xdgConfigHome,
    XDG_CACHE_HOME: xdgCacheHome,
    HM_CONFIG_DIR: configDir,
    HM_CACHE_DIR: cacheDir,
    HM_BACKUP_DIR: path.join(configDir, 'backups'),
  });

  for (const k of deleteKeys) delete process.env[k];
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmTemp(root);
  };

  if (typeof afterHook === 'function') {
    afterHook(restore);
  }

  return { root, homeDir, configDir, cacheDir, restore };
}

// Isolated sandbox environment helper for cross-platform tests (#264).
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, rmTemp } from './tmp.js';

/**
 * Create an isolated filesystem + environment sandbox under `os.tmpdir()`.
 * Sets `HOME`, `USERPROFILE`, `LOCALAPPDATA`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`,
 * `HM_CONFIG_DIR`, `HM_CACHE_DIR`, `HM_BACKUP_DIR`, and `CODEX_HOME` inside the
 * temp root so tests never read or modify real user files.
 *
 * @param {string} [prefix='hm-sandbox-']
 * @param {{ baseEnv?: NodeJS.ProcessEnv, color?: boolean, createCwd?: boolean }} [opts={}]
 */
export function createSandbox(prefix = 'hm-sandbox-', opts = {}) {
  const root = makeTempDir(prefix);
  const home = path.join(root, 'home');
  const localAppData = path.join(home, 'AppData', 'Local');
  const configDir = path.join(localAppData, 'harness-mgr');
  const cacheDir = path.join(root, 'cache');
  const backupDir = path.join(root, 'backups');
  const codexHome = path.join(home, '.codex');
  const cwd = opts.createCwd === false ? root : path.join(root, 'cwd');

  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  if (cwd !== root) {
    fs.mkdirSync(cwd, { recursive: true });
  }

  const baseEnv = opts.baseEnv ?? process.env;
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...baseEnv,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
    XDG_CONFIG_HOME: localAppData,
    XDG_CACHE_HOME: cacheDir,
    HM_CONFIG_DIR: configDir,
    HM_CACHE_DIR: cacheDir,
    HM_BACKUP_DIR: backupDir,
    CODEX_HOME: codexHome,
  };
  if (opts.color === true) {
    delete env.NO_COLOR;
  } else {
    env.NO_COLOR = '1';
  }

  function cleanup() {
    rmTemp(root);
  }

  return { root, home, localAppData, configDir, cacheDir, backupDir, codexHome, cwd, env, cleanup };
}

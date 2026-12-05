import fs from 'node:fs';
import path from 'node:path';
import { getConfigDir } from './platform.js';

export const DEFAULT_CONFIG = {
  detectDesktopApps: true,
  icons: 'auto', // 'auto' | 'nerd' | 'unicode'
  theme: 'copper-slate', // e.g. 'catppuccin-mocha', 'tokyo-night', 'gruvbox-dark', 'nord', 'dracula', 'system'
  registryUrl: null, // optional custom https:// URL for catalog/registry.json
  discoverLimitPerCategory: 10, // max items shown per category in Discover (0 = unlimited)
  mouse: true,
  keepLatestOldBackup: true,
  pinnedVersions: {}, // e.g. { "opencode": "2.4.5" }
  ignoredHarnesses: [], // e.g. ["copilot"]
  updateOverrides: {}, // e.g. { "claude": "npm install -g @anthropic-ai/claude-code@latest" }
  customHarnesses: [], // array of catalog-shaped custom harness definitions
};

function createDefaultConfig() {
  return {
    ...DEFAULT_CONFIG,
    pinnedVersions: {},
    ignoredHarnesses: [],
    updateOverrides: {},
    customHarnesses: [],
  };
}

function resolveConfigDir(opts = {}) {
  if (opts && typeof opts.configDir === 'string' && opts.configDir.trim()) {
    return path.resolve(opts.configDir.trim());
  }
  if (process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim()) {
    return path.resolve(process.env.HM_CONFIG_DIR.trim());
  }
  return getConfigDir();
}

export function getConfigPath(opts = {}) {
  return path.join(resolveConfigDir(opts), 'config.json');
}

export function loadConfig(opts = {}) {
  const configFile = getConfigPath(opts);
  try {
    if (!fs.existsSync(configFile)) return createDefaultConfig();
    const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return createDefaultConfig();
    return {
      ...createDefaultConfig(),
      ...raw,
      pinnedVersions:
        raw.pinnedVersions && typeof raw.pinnedVersions === 'object' && !Array.isArray(raw.pinnedVersions)
          ? { ...raw.pinnedVersions }
          : {},
      ignoredHarnesses: Array.isArray(raw.ignoredHarnesses) ? [...raw.ignoredHarnesses] : [],
      updateOverrides:
        raw.updateOverrides && typeof raw.updateOverrides === 'object' && !Array.isArray(raw.updateOverrides)
          ? { ...raw.updateOverrides }
          : {},
      customHarnesses: Array.isArray(raw.customHarnesses) ? [...raw.customHarnesses] : [],
    };
  } catch {
    return createDefaultConfig();
  }
}

/**
 * Atomically persist a config patch to disk (temp file + rename) and return
 * a structured result so callers can surface write errors cleanly.
 *
 * @param {Record<string, unknown>} patch
 * @param {{ configDir?: string }} [opts]
 * @returns {{ ok: true, config: Record<string, unknown>, path: string } | { ok: false, error: string, code: string | null, config: Record<string, unknown>, path: string }}
 */
export function saveConfigSafe(patch, opts = {}) {
  const configDir = resolveConfigDir(opts);
  const configFile = path.join(configDir, 'config.json');
  const next = {
    ...loadConfig(opts),
    ...(patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}),
  };

  let tmpFile = null;
  let renamed = false;
  try {
    const payload = JSON.stringify(next, null, 2) + '\n';
    let targetPath = configFile;
    let targetDir = configDir;
    let existingStat = null;
    try {
      existingStat = fs.lstatSync(configFile);
    } catch (statErr) {
      if (statErr?.code !== 'ENOENT') throw statErr;
    }
    if (existingStat) {
      if (existingStat.isSymbolicLink()) {
        const resolvedTarget = fs.realpathSync(configFile);
        const targetStat = fs.statSync(resolvedTarget);
        if (targetStat.isDirectory()) {
          const dirErr = new Error(`Config symlink target is a directory: ${resolvedTarget}`);
          dirErr.code = 'EISDIR';
          throw dirErr;
        }
        targetPath = resolvedTarget;
        targetDir = path.dirname(resolvedTarget);
      } else if (existingStat.isDirectory()) {
        const dirErr = new Error(`Config path is a directory: ${configFile}`);
        dirErr.code = 'EISDIR';
        throw dirErr;
      }
    }

    fs.mkdirSync(targetDir, { recursive: true });
    tmpFile = path.join(
      targetDir,
      `.config.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`
    );
    fs.writeFileSync(tmpFile, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpFile, targetPath);
    renamed = true;
    return { ok: true, config: next, path: configFile };
  } catch (err) {
    if (tmpFile && !renamed) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // Best-effort temp file cleanup (including partial writes on ENOSPC)
      }
    }
    return {
      ok: false,
      error: err?.message || String(err),
      code: err?.code || null,
      config: next,
      path: configFile,
    };
  }
}

export function saveConfig(patch, opts = {}) {
  return saveConfigSafe(patch, opts);
}

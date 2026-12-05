import fs from 'node:fs';
import path from 'node:path';
import { getConfigDir } from './platform.js';

const CONFIG_DIR = getConfigDir();
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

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

export function getConfigPath() {
  return CONFIG_FILE;
}

export function loadConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return { ...DEFAULT_CONFIG };
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_CONFIG };
    return {
      ...DEFAULT_CONFIG,
      ...raw,
      pinnedVersions:
        raw.pinnedVersions && typeof raw.pinnedVersions === 'object' ? raw.pinnedVersions : {},
      ignoredHarnesses: Array.isArray(raw.ignoredHarnesses) ? raw.ignoredHarnesses : [],
      updateOverrides:
        raw.updateOverrides && typeof raw.updateOverrides === 'object' ? raw.updateOverrides : {},
      customHarnesses: Array.isArray(raw.customHarnesses) ? raw.customHarnesses : [],
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(patch) {
  const next = { ...loadConfig(), ...(patch || {}) };
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');
  } catch {
    // Ignore read-only filesystem errors
  }
  return next;
}

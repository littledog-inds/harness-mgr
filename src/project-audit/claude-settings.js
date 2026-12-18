// Repository `.claude/settings*.json` readers for AGENTS.md opt-in and disabled `.mcp.json` servers.

import path from 'node:path';
import { MAX_PROJECT_FILE_BYTES, readRepoFileSafe } from './shared.js';
import { validateProjectJson } from './syntax.js';

export const CLAUDE_PROJECT_SETTINGS_FILES = Object.freeze([
  '.claude/settings.json',
  '.claude/settings.local.json',
]);

/**
 * Inspect whether repository `.claude/settings*.json` opts Claude Code into reading `AGENTS.md`.
 *
 * @param {string} absCwd
 * @param {string[]} containmentRoots
 * @returns {boolean}
 */
export function repoClaudeSettingsReadAgents(absCwd, containmentRoots) {
  const settingsEnableAgentsMd = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    for (const [k, v] of Object.entries(obj)) {
      const lowK = k.toLowerCase();
      if (lowK === 'claude-md-and-agents-md' && v === true) return true;
      if ((lowK === 'readagentsmd' || lowK === 'respectagentsmd' || lowK === 'includeagentsmd') && v === true) return true;
      if (
        (lowK === 'instructionsmode' || lowK === 'instructionmode' || lowK === 'claudemdmode' || lowK === 'projectinstructions') &&
        typeof v === 'string' &&
        v.toLowerCase() === 'claude-md-and-agents-md'
      ) {
        return true;
      }
      if ((lowK === 'additionalinstructionfiles' || lowK === 'instructionfiles') && Array.isArray(v)) {
        if (v.some((entry) => typeof entry === 'string' && /(?:^|[\\/])agents\.md$/i.test(entry.trim()))) {
          return true;
        }
      }
    }
    return false;
  };
  return CLAUDE_PROJECT_SETTINGS_FILES.some((rel) => {
    const read = readRepoFileSafe(path.join(absCwd, rel), containmentRoots);
    return read.status === 'ok' && settingsEnableAgentsMd(validateProjectJson(read.text, false).parsed);
  });
}

/**
 * Read the lowercased `.mcp.json` server names that the Claude project settings of `absDir` disable
 * (`disabledMcpjsonServers` in `.claude/settings.json` and `.claude/settings.local.json`).
 *
 * @param {string} absDir
 * @param {string[]} roots
 * @returns {Set<string>}
 */
export function readDisabledMcpjsonServers(absDir, roots) {
  /** @type {Set<string>} */
  const disabled = new Set();
  for (const rel of CLAUDE_PROJECT_SETTINGS_FILES) {
    const readRes = readRepoFileSafe(path.join(absDir, rel), roots, MAX_PROJECT_FILE_BYTES);
    if (readRes.status !== 'ok') continue;
    const val = validateProjectJson(readRes.text, false);
    const list = val.valid ? /** @type {any} */ (val.parsed)?.disabledMcpjsonServers : null;
    if (!Array.isArray(list)) continue;
    for (const name of list) {
      if (typeof name === 'string' && name.trim()) disabled.add(name.trim().toLowerCase());
    }
  }
  return disabled;
}

/**
 * True when `cfg` is the Claude `.mcp.json` and the project settings disable server `name`.
 *
 * @param {{ relPath: string, harness: string }} cfg
 * @param {unknown} name
 * @param {Set<string>} disabledMcpjson
 * @returns {boolean}
 */
export function isDisabledMcpjsonServer(cfg, name, disabledMcpjson) {
  return cfg.harness === 'claude' && cfg.relPath === '.mcp.json' && disabledMcpjson.has(String(name ?? '').trim().toLowerCase());
}

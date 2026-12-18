// JSON MCP entry extraction and Claude/Gemini harness approval & trust policy resolvers.

import { openCodeServers } from '../opencode-mcp.js';
import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { isPathInsideDir, realpathSafe } from '../fs-safe.js';
import { extractUrlString, normalizeTransport } from '../ecosystem/mcp.js';
import { expandHomePath, isRemoteOrWslUncPath, resolveLocalPathSafe } from '../ecosystem/shared.js';
import { MAX_CONFIG_READ_BYTES } from './constants.js';
import {
  extractStringRecord,
  normalizeCommandAndArgs,
  normalizeToolFilterList,
  readJsonObjectBoundedSafe,
} from './shared.js';

/**
 * Extract Gemini CLI MCP allow/deny policy from a parsed `settings.json` object,
 * supporting both modern (`mcp.excluded`, `mcp.allowed`) and legacy
 * (`excludeMCPServers`, `allowMCPServers`) fields.
 *
 * @param {any} obj
 * @returns {{ excluded: Set<string>, hasAllowed: boolean, allowed: Set<string>, folderTrustEnabled: boolean }}
 */
export function extractGeminiMcpPolicy(obj) {
  const excluded = new Set();
  const allowed = new Set();
  let hasAllowed = false;
  let folderTrustEnabled = false;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { excluded, hasAllowed, allowed, folderTrustEnabled };
  }
  const addStrings = (arr, target) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (typeof item === 'string' && item.trim()) {
        target.add(item.trim().toLowerCase());
      }
    }
  };
  addStrings(obj.mcp?.excluded, excluded);
  addStrings(obj.excludeMCPServers, excluded);
  if (Array.isArray(obj.mcp?.allowed)) {
    hasAllowed = true;
    addStrings(obj.mcp.allowed, allowed);
  }
  if (Array.isArray(obj.allowMCPServers)) {
    hasAllowed = true;
    addStrings(obj.allowMCPServers, allowed);
  }
  if (obj.security?.folderTrust?.enabled === true) {
    folderTrustEnabled = true;
  }
  return { excluded, hasAllowed, allowed, folderTrustEnabled };
}

/**
 * Evaluate whether `projectDir` is trusted according to `~/.gemini/trustedFolders.json`
 * when Gemini folder trust is explicitly enabled.
 *
 * @param {string} projectDir
 * @param {string | null} homeDir
 * @returns {boolean}
 */
export function isGeminiFolderTrusted(projectDir, homeDir) {
  if (!homeDir || !projectDir) return false;
  const trustPath = path.join(homeDir, '.gemini', 'trustedFolders.json');
  const res = readJsonObjectBoundedSafe(trustPath, true, MAX_CONFIG_READ_BYTES);
  if (!res.ok || !res.value) return false;
  const resolvedProj = path.resolve(projectDir);
  const realProj = realpathSafe(resolvedProj) || resolvedProj;
  let trusted = false;
  for (const [rawDir, rawLevel] of Object.entries(res.value)) {
    if (typeof rawDir !== 'string' || !rawDir.trim() || typeof rawLevel !== 'string') continue;
    const level = rawLevel.trim().toUpperCase();
    const expanded = expandHomePath(rawDir.trim(), homeDir);
    const resolvedEntry = path.resolve(expanded);
    const realEntry = realpathSafe(resolvedEntry) || resolvedEntry;
    const isExact =
      normalizeFsPath(resolvedProj) === normalizeFsPath(resolvedEntry) ||
      normalizeFsPath(realProj) === normalizeFsPath(realEntry);
    const isUnder =
      isPathInsideDir(resolvedProj, resolvedEntry) || isPathInsideDir(realProj, realEntry);
    if (level === 'DO_NOT_TRUST' && isExact) {
      return false;
    }
    if (level === 'TRUST_FOLDER' && isExact) {
      trusted = true;
    } else if (level === 'TRUST_PARENT' && isUnder) {
      trusted = true;
    }
  }
  return trusted;
}

/**
 * Extract full MCP server launch descriptors from a parsed JSON/JSONC config object.
 *
 * @param {Record<string, any>} obj
 * @param {{
 *   source: string,
 *   harnessId: string,
 *   configPath: string,
 *   resolvedConfigPath?: string | null,
 *   scope?: string | null,
 *   projectPath?: string | null,
 *   homeDir?: string | null,
 *   disabledNames?: Set<string> | null,
 *   allowedNames?: Set<string> | null,
 *   requireApproval?: boolean,
 *   approvedNames?: Set<string> | null,
 *   enableAllApproved?: boolean,
 *   allowProjectsMap?: boolean,
 * }} meta
 * @returns {Array<Record<string, any>>}
 */
export function extractFullJsonMcpEntries(obj, meta) {
  const out = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;

  const extractMap = (rootObj, entryMeta, disabledNames = null, allowedNames = null) => {
    if (!rootObj || typeof rootObj !== 'object' || Array.isArray(rootObj)) return;
    for (const [rawName, cfg] of Object.entries(rootObj)) {
      const name = typeof rawName === 'string' ? rawName.trim() : '';
      if (!name || !cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      const lowerName = name.toLowerCase();
      const rawUrl = extractUrlString(cfg);
      const rawTransport = cfg.type ?? cfg.transport ?? (rawUrl ? 'http' : 'stdio');
      const transport = normalizeTransport(rawTransport);
      const { command, args } = normalizeCommandAndArgs(cfg.command, cfg.args);
      const excludedByPolicy =
        Boolean(disabledNames && disabledNames.has(lowerName)) ||
        Boolean(allowedNames && !allowedNames.has(lowerName));
      const disabled = cfg.disabled === true || cfg.enabled === false || excludedByPolicy;
      let notApproved = false;
      if (entryMeta.requireApproval && !disabled) {
        const isApproved =
          Boolean(entryMeta.enableAllApproved) ||
          Boolean(entryMeta.approvedNames && entryMeta.approvedNames.has(lowerName));
        notApproved = !isApproved;
      }
      const env = extractStringRecord(cfg.env ?? cfg.environment);
      const headers = extractStringRecord(cfg.headers);
      const cwdVal = typeof cfg.cwd === 'string' && cfg.cwd.trim() ? cfg.cwd.trim() : null;
      const includeTools =
        normalizeToolFilterList(cfg.includeTools) ??
        normalizeToolFilterList(cfg.enabledTools) ??
        normalizeToolFilterList(cfg.enabled_tools);
      const excludeTools =
        normalizeToolFilterList(cfg.excludeTools) ??
        normalizeToolFilterList(cfg.disabledTools) ??
        normalizeToolFilterList(cfg.disabled_tools);
      const scope = entryMeta.scope || 'global';
      out.push({
        name,
        source: entryMeta.source,
        harnessId: entryMeta.harnessId,
        configPath: entryMeta.configPath,
        resolvedConfigPath: entryMeta.resolvedConfigPath || null,
        scope,
        projectPath: entryMeta.projectPath || null,
        workspaceScoped: scope === 'workspace' || scope === 'project' || Boolean(entryMeta.projectPath),
        transport,
        command,
        args,
        env,
        envVars: [],
        bearerTokenEnvVar: null,
        headers,
        envHttpHeaders: null,
        cwd: cwdVal,
        url: rawUrl,
        includeTools,
        excludeTools,
        enabled: !disabled,
        disabled,
        disabledReason: excludedByPolicy ? 'excluded' : disabled ? 'disabled' : null,
        notApproved,
      });
    }
  };

  // In Gemini settings.json, `obj.mcp` is the policy block (`{ allowed, excluded }`), not a server map.
  const topServerMap =
    meta.harnessId === 'gemini'
      ? obj.mcpServers || obj.mcp_servers || null
      : obj.mcpServers || obj.mcp_servers || openCodeServers(obj.mcp) || null;
  extractMap(topServerMap, meta, meta.disabledNames || null, meta.allowedNames || null);

  if (meta.allowProjectsMap === true && obj.projects && typeof obj.projects === 'object' && !Array.isArray(obj.projects)) {
    for (const [rawProjDir, projCfg] of Object.entries(obj.projects)) {
      if (typeof rawProjDir !== 'string' || !rawProjDir.trim()) continue;
      if (!projCfg || typeof projCfg !== 'object' || Array.isArray(projCfg)) continue;
      const projRoot = projCfg.mcpServers || projCfg.mcp_servers || null;
      if (!projRoot || typeof projRoot !== 'object' || Array.isArray(projRoot)) continue;
      const projPath = meta.homeDir ? expandHomePath(rawProjDir, meta.homeDir) : rawProjDir;
      if (isRemoteOrWslUncPath(projPath)) continue;
      const projRes = resolveLocalPathSafe(projPath, { rejectProtectedAuth: false });
      if (!projRes.ok || !projRes.isDirectory) continue;
      const disabledNames = new Set(
        Array.isArray(projCfg.disabledMcpjsonServers)
          ? projCfg.disabledMcpjsonServers
              .filter((n) => typeof n === 'string' && n.trim())
              .map((n) => n.trim().toLowerCase())
          : []
      );
      if (meta.disabledNames) {
        for (const n of meta.disabledNames) disabledNames.add(n);
      }
      const projBase = path.basename(projPath) || projPath;
      extractMap(
        projRoot,
        {
          ...meta,
          source: `${meta.source} (project: ${projBase})`,
          scope: 'project',
          projectPath: projPath,
          requireApproval: false,
        },
        disabledNames,
        meta.allowedNames || null
      );
    }
  }

  return out;
}

/**
 * Collect Claude `.mcp.json` project preferences (`disabledMcpjsonServers`, `enabledMcpjsonServers`,
 * `enableAllProjectMcpServers`, `hasTrustDialogAccepted`) across ALL project entries in `~/.claude.json`.
 *
 * @param {any} claudeJsonObj
 * @param {string | null} homeDir
 * @returns {Map<string, { disabled: Set<string>, enabled: Set<string>, enableAll: boolean | null, trusted: boolean }>}
 */
export function collectClaudeMcpjsonPrefsByProject(claudeJsonObj, homeDir) {
  /** @type {Map<string, { disabled: Set<string>, enabled: Set<string>, enableAll: boolean | null, trusted: boolean }>} */
  const map = new Map();
  if (!claudeJsonObj || typeof claudeJsonObj !== 'object' || !claudeJsonObj.projects || typeof claudeJsonObj.projects !== 'object') {
    return map;
  }
  const addToSet = (arr, target) => {
    if (!Array.isArray(arr)) return;
    for (const n of arr) {
      if (typeof n === 'string' && n.trim()) target.add(n.trim().toLowerCase());
    }
  };
  for (const [rawProjDir, projCfg] of Object.entries(claudeJsonObj.projects)) {
    if (typeof rawProjDir !== 'string' || !rawProjDir.trim()) continue;
    if (!projCfg || typeof projCfg !== 'object' || Array.isArray(projCfg)) continue;
    const expanded = homeDir ? expandHomePath(rawProjDir, homeDir) : rawProjDir;
    const resolved = path.resolve(expanded);
    const keys = [normalizeFsPath(resolved)];
    const real = realpathSafe(resolved);
    if (real) keys.push(normalizeFsPath(path.resolve(real)));
    for (const k of keys) {
      if (!map.has(k)) {
        map.set(k, { disabled: new Set(), enabled: new Set(), enableAll: null, trusted: false });
      }
      const entry = map.get(k);
      addToSet(projCfg.disabledMcpjsonServers, entry.disabled);
      addToSet(projCfg.enabledMcpjsonServers, entry.enabled);
      if (typeof projCfg.enableAllProjectMcpServers === 'boolean') {
        entry.enableAll = projCfg.enableAllProjectMcpServers;
      }
      if (projCfg.hasTrustDialogAccepted === true) {
        entry.trusted = true;
      }
    }
  }
  return map;
}

/**
 * Resolve effective Claude `.mcp.json` approval/disable state for a project directory
 * by combining `~/.claude.json` project state, user `~/.claude/settings(.local).json`,
 * project `.claude/settings.local.json`, and (when trusted) `.claude/settings.json`.
 *
 * @param {string} projDir
 * @param {string | null} homeDir
 * @param {Map<string, { disabled: Set<string>, enabled: Set<string>, enableAll: boolean | null, trusted: boolean }>} claudeProjPrefs
 * @param {{ disabled: Set<string>, enabled: Set<string>, enableAll: boolean | null }} userSettingsPrefs
 * @returns {{ disabledNames: Set<string>, approvedNames: Set<string>, enableAllApproved: boolean }}
 */
export function resolveClaudeMcpjsonPolicy(projDir, homeDir, claudeProjPrefs, userSettingsPrefs) {
  const disabledNames = new Set(userSettingsPrefs.disabled);
  const approvedNames = new Set(userSettingsPrefs.enabled);
  let enableAllApproved = userSettingsPrefs.enableAll === true;

  const resolvedProj = path.resolve(projDir);
  const realProj = realpathSafe(resolvedProj);
  const projPref =
    claudeProjPrefs.get(normalizeFsPath(resolvedProj)) ||
    (realProj ? claudeProjPrefs.get(normalizeFsPath(path.resolve(realProj))) : null) ||
    null;

  const isTrusted = Boolean(projPref?.trusted);
  const applySettingsObj = (obj, allowApprovals) => {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj.disabledMcpjsonServers)) {
      for (const n of obj.disabledMcpjsonServers) {
        if (typeof n === 'string' && n.trim()) disabledNames.add(n.trim().toLowerCase());
      }
    }
    if (!allowApprovals) return;
    if (Array.isArray(obj.enabledMcpjsonServers)) {
      for (const n of obj.enabledMcpjsonServers) {
        if (typeof n === 'string' && n.trim()) approvedNames.add(n.trim().toLowerCase());
      }
    }
    if (typeof obj.enableAllProjectMcpServers === 'boolean') {
      enableAllApproved = obj.enableAllProjectMcpServers;
    }
  };

  // Committed `.claude/settings.json`: always honor denies; honor approvals only if Claude trusts the folder.
  const projSettingsRes = readJsonObjectBoundedSafe(
    path.join(resolvedProj, '.claude', 'settings.json'),
    true,
    MAX_CONFIG_READ_BYTES
  );
  if (projSettingsRes.ok && projSettingsRes.value) {
    applySettingsObj(projSettingsRes.value, isTrusted);
  }

  // Project-local overrides: always honor denies; honor grants only when Claude trusts the project
  // (git does not guarantee .claude/settings.local.json is untracked in an untrusted checkout).
  const projLocalRes = readJsonObjectBoundedSafe(
    path.join(resolvedProj, '.claude', 'settings.local.json'),
    true,
    MAX_CONFIG_READ_BYTES
  );
  if (projLocalRes.ok && projLocalRes.value) {
    applySettingsObj(projLocalRes.value, isTrusted);
  }

  // Per-project preferences recorded in ~/.claude.json take highest precedence
  if (projPref) {
    for (const n of projPref.disabled) disabledNames.add(n);
    for (const n of projPref.enabled) approvedNames.add(n);
    if (typeof projPref.enableAll === 'boolean') {
      enableAllApproved = projPref.enableAll;
    }
  }

  return { disabledNames, approvedNames, enableAllApproved };
}

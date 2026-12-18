// Discovery and policy normalization of live MCP server targets across global and workspace configs.

import { antigravityMcpPaths, resolveHarnessMcpPaths } from '../ecosystem/mcp-paths.js';
import { jsoncAstToPlain, parseUniqueJsoncWithSpans } from '../jsonc.js';
import { openCodeServers } from '../opencode-mcp.js';
import os from 'node:os';
import path from 'node:path';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { realpathSafe } from '../fs-safe.js';
import { extractUrlString, normalizeTransport } from '../ecosystem/mcp.js';
import { MAX_CLAUDE_JSON_READ_BYTES, MAX_CONFIG_READ_BYTES } from './constants.js';
import {
  extractStringRecord,
  isNonWorkspaceCwd,
  isWorkspaceScopedMcp,
  normalizeCommandAndArgs,
  normalizeToolFilterList,
  readJsonObjectBoundedSafe,
  readTextBoundedSafe,
  resolveCodexHomeDir,
} from './shared.js';
import {
  parseCodexUntrustedProjects,
  parseTomlMcpServersFull,
  parseYamlMcpServersFull,
} from './mcp-parsers.js';
import {
  collectClaudeMcpjsonPrefsByProject,
  extractFullJsonMcpEntries,
  extractGeminiMcpPolicy,
  isGeminiFolderTrusted,
  resolveClaudeMcpjsonPolicy,
} from './mcp-policies.js';

// Duplicate keys can mask a disabled override. Reject the whole layer before probing.
function readOpenCodeProbe(file, limit) {
  const read = readTextBoundedSafe(file, limit);
  if (!read.ok) return { ...read, value: null };
  try {
    const value = jsoncAstToPlain(parseUniqueJsoncWithSpans(read.text));
    if (value && typeof value === 'object' && !Array.isArray(value)) return { ...read, value };
  } catch { /* Report an invalid layer below. */ }
  return { ...read, ok: false, reason: 'invalid-json', value: null };
}

/**
 * Normalize caller-supplied MCP server descriptors without reading disk configs.
 *
 * @param {Array<Record<string, any>>} servers
 * @param {string | null} cwd
 * @param {string | null} homeDir
 * @returns {Array<Record<string, any>>}
 */
function normalizeSuppliedMcpServers(servers, cwd, homeDir) {
  return servers
    .filter((s) => s && typeof s === 'object')
    .map((s) => {
      const rawUrl = typeof s.url === 'string' && s.url.trim() ? s.url.trim() : extractUrlString(s);
      const { command, args } = normalizeCommandAndArgs(s.command, s.args);
      const transport = normalizeTransport(s.transport || (rawUrl ? 'http' : 'stdio'));
      const disabled = s.disabled === true || s.enabled === false || s.status === 'disabled';
      const workspaceScoped = isWorkspaceScopedMcp(s, cwd, homeDir);
      return {
        name: String(s.name || 'unnamed'),
        source: String(s.source || s.harnessId || 'MCP'),
        harnessId: String(s.harnessId || 'unknown'),
        configPath: typeof s.configPath === 'string' ? s.configPath : null,
        resolvedConfigPath: typeof s.resolvedConfigPath === 'string' ? s.resolvedConfigPath : null,
        scope: s.scope || (workspaceScoped ? 'workspace' : 'global'),
        projectPath: typeof s.projectPath === 'string' ? s.projectPath : null,
        workspaceScoped,
        transport,
        command,
        args,
        env: extractStringRecord(s.env ?? s.environment),
        envVars: Array.isArray(s.envVars) ? s.envVars.filter((x) => typeof x === 'string') : [],
        bearerTokenEnvVar: typeof s.bearerTokenEnvVar === 'string' ? s.bearerTokenEnvVar : null,
        headers: extractStringRecord(s.headers),
        envHttpHeaders: extractStringRecord(s.envHttpHeaders),
        cwd: typeof s.cwd === 'string' && s.cwd.trim() ? s.cwd.trim() : null,
        url: rawUrl,
        includeTools:
          normalizeToolFilterList(s.includeTools) ??
          normalizeToolFilterList(s.enabledTools) ??
          normalizeToolFilterList(s.enabled_tools),
        excludeTools:
          normalizeToolFilterList(s.excludeTools) ??
          normalizeToolFilterList(s.disabledTools) ??
          normalizeToolFilterList(s.disabled_tools),
        enabled: !disabled,
        disabled,
        disabledReason: disabled ? (typeof s.disabledReason === 'string' ? s.disabledReason : 'disabled') : null,
        notApproved: Boolean(s.notApproved),
        unsupportedConfig: Boolean(s.unsupportedConfig),
        configUnreadableReason: null,
        ...(s._envExpanded === true ? { _envExpanded: true } : {}),
      };
    });
}

/**
 * Collect deduplicated JSON, TOML, and YAML config file target maps from ecosystem hints,
 * standard global harness config paths, and (when valid) workspace config paths.
 *
 * @param {Record<string, any>} opts
 * @param {{
 *   homeDir: string | null,
 *   cwd: string | null,
 *   appDataDir: string | null,
 *   localAppDataDir: string | null,
 *   codexHome: string | null,
 *   hasCustomCodexHome: boolean,
 *   defaultCodexTomlNorm: string,
 * }} ctx
 */
function collectConfigTargetMaps(opts, ctx) {
  const { homeDir, cwd, appDataDir, localAppDataDir, codexHome, hasCustomCodexHome, defaultCodexTomlNorm } = ctx;
  const openCode = homeDir ? resolveHarnessMcpPaths({ ...opts, homeDir }) : null;
  const defaultOpenCode = homeDir && openCode?.opencodeOverride ? normalizeFsPath(path.join(homeDir, '.config', 'opencode')) : null;
  const jsonTargets = new Map();
  const tomlTargets = new Map();
  const yamlTargets = new Map();
  /** @type {Map<string, Array<Record<string, any>>>} */
  const ecosystemHintsByConfig = new Map();

  const addJsonTarget = (filePath, source, harnessId, scope = 'global', projectPath = null) => {
    if (!filePath) return;
    const norm = normalizeFsPath(path.resolve(filePath));
    if (!jsonTargets.has(norm)) {
      jsonTargets.set(norm, { filePath, source, harnessId, scope, isJsonc: true, projectPath });
    }
  };
  const addTomlTarget = (filePath, source, harnessId, scope = 'global', projectPath = null) => {
    if (!filePath) return;
    const norm = normalizeFsPath(path.resolve(filePath));
    if (!tomlTargets.has(norm)) {
      tomlTargets.set(norm, { filePath, source, harnessId, scope, projectPath });
    }
  };
  const addYamlTarget = (filePath) => {
    if (!filePath) return;
    const norm = normalizeFsPath(path.resolve(filePath));
    if (!yamlTargets.has(norm)) yamlTargets.set(norm, filePath);
  };

  // Use ecosystem.mcpServers ONLY to discover extra config file paths (and report unreadable skips)
  for (const s of opts.ecosystem?.mcpServers || []) {
    if (!s || typeof s !== 'object' || typeof s.configPath !== 'string' || !s.configPath.trim()) continue;
    const normCfg = normalizeFsPath(path.resolve(s.configPath));
    if (hasCustomCodexHome && normCfg === defaultCodexTomlNorm) continue;
    // Inventory hints may omit the harness. Classify the path before deduplication
    // so hints cannot displace strict OpenCode parsing or the XDG override.
    const harnessId = /^opencode\.jsonc?$/i.test(path.basename(s.configPath)) ? 'opencode' : s.harnessId;
    if (defaultOpenCode && harnessId === 'opencode' && normalizeFsPath(path.dirname(s.configPath)) === defaultOpenCode) continue;
    if (!ecosystemHintsByConfig.has(normCfg)) ecosystemHintsByConfig.set(normCfg, []);
    ecosystemHintsByConfig.get(normCfg).push({ ...s, harnessId });

    const lower = s.configPath.toLowerCase();
    const workspaceScoped = isWorkspaceScopedMcp(s, cwd, homeDir);
    if (lower.endsWith('.json') || lower.endsWith('.jsonc')) {
      addJsonTarget(s.configPath, s.source || harnessId || 'MCP', harnessId || 'unknown', workspaceScoped ? 'workspace' : 'global', s.projectPath || null);
    } else if (lower.endsWith('.toml')) {
      addTomlTarget(s.configPath, s.source || 'Codex CLI', s.harnessId || 'codex', workspaceScoped ? 'workspace' : 'global', s.projectPath || null);
    } else if (lower.endsWith('.yaml') || lower.endsWith('.yml')) {
      addYamlTarget(s.configPath);
    }
  }

  const claudeJsonPath = homeDir ? path.join(homeDir, '.claude.json') : null;
  const globalGeminiSettingsPath = homeDir ? path.join(homeDir, '.gemini', 'settings.json') : null;
  const globalCodexTomlPath = codexHome ? path.join(codexHome, 'config.toml') : null;

  if (homeDir) {
    addJsonTarget(claudeJsonPath, 'Claude Code', 'claude', 'global');
    addJsonTarget(path.join(homeDir, '.claude', 'settings.json'), 'Claude Code', 'claude', 'global');
    addJsonTarget(path.join(homeDir, '.cursor', 'mcp.json'), 'Cursor', 'cursor', 'global');
    addJsonTarget(globalGeminiSettingsPath, 'Gemini CLI', 'gemini', 'global');
    for (const file of antigravityMcpPaths(homeDir)) addJsonTarget(file, 'Antigravity', 'agy', 'global');
    for (const file of openCode.opencodeFiles) addJsonTarget(file, 'OpenCode', 'opencode', 'global');
    if (IS_WIN && appDataDir) {
      addJsonTarget(path.join(appDataDir, 'Claude', 'claude_desktop_config.json'), 'Claude Desktop', 'claude-desktop', 'global');
    } else if (process.platform === 'darwin') {
      addJsonTarget(path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'), 'Claude Desktop', 'claude-desktop', 'global');
      addJsonTarget(path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json'), 'Claude Desktop', 'claude-desktop', 'global');
    } else {
      addJsonTarget(path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json'), 'Claude Desktop', 'claude-desktop', 'global');
    }
    if (globalCodexTomlPath) addTomlTarget(globalCodexTomlPath, 'Codex CLI', 'codex', 'global');
    const hermesHome = IS_WIN && localAppDataDir ? path.join(localAppDataDir, 'hermes') : path.join(homeDir, '.hermes');
    addYamlTarget(path.join(hermesHome, 'config.yaml'));
  }

  // Workspace / repository-scoped MCP configs (strictly guarded unless --allow-workspace-mcp).
  // Never treat a filesystem root, home directory, or ancestor of home as a workspace root.
  const hasWorkspaceCwd = Boolean(cwd && !isNonWorkspaceCwd(cwd, homeDir));
  const wsGeminiSettingsPath = hasWorkspaceCwd && cwd ? path.join(cwd, '.gemini', 'settings.json') : null;
  if (hasWorkspaceCwd && cwd) {
    addJsonTarget(path.join(cwd, '.mcp.json'), 'Workspace (.mcp.json)', 'claude', 'workspace', cwd);
    addJsonTarget(path.join(cwd, '.cursor', 'mcp.json'), 'Workspace (.cursor/mcp.json)', 'cursor', 'workspace', cwd);
    addTomlTarget(path.join(cwd, '.codex', 'config.toml'), 'Workspace (.codex/config.toml)', 'codex', 'workspace', cwd);
    addJsonTarget(wsGeminiSettingsPath, 'Workspace (.gemini/settings.json)', 'gemini', 'workspace', cwd);
    addJsonTarget(path.join(cwd, 'opencode.json'), 'Workspace (opencode.json)', 'opencode', 'workspace', cwd);
    addJsonTarget(path.join(cwd, 'opencode.jsonc'), 'Workspace (opencode.jsonc)', 'opencode', 'workspace', cwd);
  }

  // Extra inventory paths may be outside the home and workspace scans.
  // Read their higher layer only to suppress overrides, never to add launches.
  for (const target of jsonTargets.values()) {
    if (target.harnessId !== 'opencode' || path.basename(target.filePath).toLowerCase() !== 'opencode.json') continue;
    const filePath = path.join(path.dirname(target.filePath), 'opencode.jsonc');
    const norm = normalizeFsPath(filePath);
    if (!jsonTargets.has(norm)) jsonTargets.set(norm, { ...target, filePath, overridesOnly: true });
  }

  return {
    jsonTargets,
    tomlTargets,
    yamlTargets,
    ecosystemHintsByConfig,
    claudeJsonPath,
    claudeJsonNorm: claudeJsonPath ? normalizeFsPath(path.resolve(claudeJsonPath)) : '',
    globalGeminiSettingsPath,
    globalGeminiNorm: globalGeminiSettingsPath ? normalizeFsPath(path.resolve(globalGeminiSettingsPath)) : '',
    globalCodexTomlPath,
    globalCodexTomlNorm: globalCodexTomlPath ? normalizeFsPath(path.resolve(globalCodexTomlPath)) : '',
    hasWorkspaceCwd,
    wsGeminiSettingsPath,
    wsGeminiNorm: wsGeminiSettingsPath ? normalizeFsPath(path.resolve(wsGeminiSettingsPath)) : '',
  };
}

/**
 * Intersect non-null allowlist sets.
 *
 * @param {Array<Set<string> | null>} sets
 * @returns {Set<string> | null}
 */
function intersectAllowedSets(sets) {
  const active = sets.filter(Boolean);
  if (active.length === 0) return null;
  if (active.length === 1) return active[0];
  const out = new Set();
  for (const item of active[0]) {
    if (active.every((s) => s.has(item))) out.add(item);
  }
  return out;
}

/**
 * Pre-read Claude and Gemini policy files so project `.mcp.json` and Gemini configs enforce
 * allow/deny/approval policies without re-reading the same JSON files twice.
 *
 * @param {Record<string, any>} maps
 * @param {string | null} homeDir
 * @param {number} maxClaudeJsonBytes
 */
function preloadClaudeAndGeminiPolicies(maps, homeDir, maxClaudeJsonBytes) {
  /** @type {Map<string, { ok: boolean, reason: string | null, value: any, resolvedPath: string | null }>} */
  const preReadJsonCache = new Map();
  let claudeMcpjsonPrefsByProject = new Map();
  let claudeDisablePrefsReadError = null;
  const globalClaudeDisabledServers = new Set();

  if (maps.claudeJsonPath) {
    const claudeJsonRes = readJsonObjectBoundedSafe(maps.claudeJsonPath, true, maxClaudeJsonBytes);
    if (maps.claudeJsonNorm) preReadJsonCache.set(maps.claudeJsonNorm, claudeJsonRes);
    if (claudeJsonRes.ok && claudeJsonRes.value) {
      claudeMcpjsonPrefsByProject = collectClaudeMcpjsonPrefsByProject(claudeJsonRes.value, homeDir);
      if (Array.isArray(claudeJsonRes.value.disabledMcpServers)) {
        for (const n of claudeJsonRes.value.disabledMcpServers) {
          if (typeof n === 'string' && n.trim()) globalClaudeDisabledServers.add(n.trim().toLowerCase());
        }
      }
    } else if (claudeJsonRes.reason && claudeJsonRes.reason !== 'not-found' && claudeJsonRes.reason !== 'too-large') {
      claudeDisablePrefsReadError = claudeJsonRes.reason;
    }
  }

  const claudeUserSettingsPrefs = { disabled: new Set(), enabled: new Set(), enableAll: null };
  if (homeDir) {
    for (const rel of ['settings.json', 'settings.local.json']) {
      const sp = path.join(homeDir, '.claude', rel);
      const sRes = readJsonObjectBoundedSafe(sp, true, MAX_CONFIG_READ_BYTES);
      preReadJsonCache.set(normalizeFsPath(path.resolve(sp)), sRes);
      if (sRes.ok && sRes.value) {
        if (Array.isArray(sRes.value.disabledMcpServers)) {
          for (const n of sRes.value.disabledMcpServers) {
            if (typeof n === 'string' && n.trim()) globalClaudeDisabledServers.add(n.trim().toLowerCase());
          }
        }
        if (Array.isArray(sRes.value.disabledMcpjsonServers)) {
          for (const n of sRes.value.disabledMcpjsonServers) {
            if (typeof n === 'string' && n.trim()) claudeUserSettingsPrefs.disabled.add(n.trim().toLowerCase());
          }
        }
        if (Array.isArray(sRes.value.enabledMcpjsonServers)) {
          for (const n of sRes.value.enabledMcpjsonServers) {
            if (typeof n === 'string' && n.trim()) claudeUserSettingsPrefs.enabled.add(n.trim().toLowerCase());
          }
        }
        if (typeof sRes.value.enableAllProjectMcpServers === 'boolean') {
          claudeUserSettingsPrefs.enableAll = sRes.value.enableAllProjectMcpServers;
        }
      }
    }
  }

  let globalGeminiPolicy = extractGeminiMcpPolicy(null);
  if (maps.globalGeminiSettingsPath) {
    const gRes = readJsonObjectBoundedSafe(maps.globalGeminiSettingsPath, true, MAX_CONFIG_READ_BYTES);
    preReadJsonCache.set(maps.globalGeminiNorm, gRes);
    if (gRes.ok && gRes.value) globalGeminiPolicy = extractGeminiMcpPolicy(gRes.value);
  }
  let wsGeminiPolicy = extractGeminiMcpPolicy(null);
  if (maps.wsGeminiSettingsPath) {
    const wgRes = readJsonObjectBoundedSafe(maps.wsGeminiSettingsPath, true, MAX_CONFIG_READ_BYTES);
    preReadJsonCache.set(maps.wsGeminiNorm, wgRes);
    if (wgRes.ok && wgRes.value) wsGeminiPolicy = extractGeminiMcpPolicy(wgRes.value);
  }

  return {
    preReadJsonCache,
    claudeMcpjsonPrefsByProject,
    claudeDisablePrefsReadError,
    globalClaudeDisabledServers,
    claudeUserSettingsPrefs,
    globalGeminiPolicy,
    wsGeminiPolicy,
  };
}

/**
 * Resolve per-file Claude or Gemini MCP policy flags for a parsed JSON config target.
 *
 * @param {Record<string, any>} target
 * @param {Record<string, any>} parsedValue
 * @param {Record<string, any>} policies
 * @param {string | null} homeDir
 * @param {boolean} hasWorkspaceCwd
 */
function resolveJsonTargetPolicy(target, parsedValue, policies, homeDir, hasWorkspaceCwd) {
  const isMcpJsonFile = path.basename(target.filePath).toLowerCase() === '.mcp.json';
  let disabledNames = null;
  let allowedNames = null;
  let requireApproval = false;
  let approvedNames = null;
  let enableAllApproved = false;
  let forceNotApproved = false;

  if (isMcpJsonFile) {
    const projDir = path.resolve(target.projectPath || path.dirname(target.filePath));
    const policy = resolveClaudeMcpjsonPolicy(
      projDir,
      homeDir,
      policies.claudeMcpjsonPrefsByProject,
      policies.claudeUserSettingsPrefs
    );
    disabledNames = new Set([...policy.disabledNames, ...policies.globalClaudeDisabledServers]);
    approvedNames = policy.approvedNames;
    enableAllApproved = policy.enableAllApproved;
    requireApproval = true;
  } else if (target.harnessId === 'claude' && policies.globalClaudeDisabledServers.size > 0) {
    disabledNames = new Set(policies.globalClaudeDisabledServers);
  } else if (target.harnessId === 'gemini') {
    const filePolicy = extractGeminiMcpPolicy(parsedValue);
    const mergedExcluded = new Set([...policies.globalGeminiPolicy.excluded, ...filePolicy.excluded]);
    if (hasWorkspaceCwd) {
      for (const n of policies.wsGeminiPolicy.excluded) mergedExcluded.add(n);
    }
    if (mergedExcluded.size > 0) disabledNames = mergedExcluded;
    const allowedSets = [];
    if (policies.globalGeminiPolicy.hasAllowed) allowedSets.push(policies.globalGeminiPolicy.allowed);
    if (filePolicy.hasAllowed) allowedSets.push(filePolicy.allowed);
    if (target.scope === 'workspace' && policies.wsGeminiPolicy.hasAllowed) allowedSets.push(policies.wsGeminiPolicy.allowed);
    allowedNames = intersectAllowedSets(allowedSets);

    if (target.scope === 'workspace' && policies.globalGeminiPolicy.folderTrustEnabled) {
      const projDir = path.resolve(target.projectPath || path.dirname(path.dirname(target.filePath)));
      if (!isGeminiFolderTrusted(projDir, homeDir)) forceNotApproved = true;
    }
  }

  return { isMcpJsonFile, disabledNames, allowedNames, requireApproval, approvedNames, enableAllApproved, forceNotApproved };
}

/**
 * Emit unreadable-config skip entries for any ecosystem hints tied to a config that failed to read.
 *
 * @param {string} normCfg
 * @param {string} reason
 * @param {Map<string, Array<Record<string, any>>>} ecosystemHintsByConfig
 * @param {(entry: Record<string, any>) => void} addEntry
 * @param {string | null} cwd
 * @param {string | null} homeDir
 */
function addUnreadableSkipsForConfig(normCfg, reason, ecosystemHintsByConfig, addEntry, cwd, homeDir) {
  const hints = ecosystemHintsByConfig.get(normCfg);
  if (!hints || hints.length === 0) return;
  for (const s of hints) {
    const workspaceScoped = isWorkspaceScopedMcp(s, cwd, homeDir);
    const isDisabled = Boolean(s.disabled === true || s.enabled === false || s.status === 'disabled');
    addEntry({
      name: String(s.name || 'unnamed'),
      source: String(s.source || s.harnessId || 'MCP'),
      harnessId: String(s.harnessId || 'unknown'),
      configPath: s.configPath || null,
      resolvedConfigPath: null,
      scope: s.scope || (workspaceScoped ? 'workspace' : 'global'),
      projectPath: s.projectPath || null,
      workspaceScoped,
      transport: normalizeTransport(s.transport || (s.url ? 'http' : 'stdio')),
      command: null,
      args: [],
      env: null,
      envVars: [],
      bearerTokenEnvVar: null,
      headers: null,
      envHttpHeaders: null,
      cwd: null,
      url: null,
      includeTools: null,
      excludeTools: null,
      enabled: !isDisabled,
      disabled: isDisabled,
      notApproved: false,
      configUnreadableReason: reason || 'unreadable',
    });
  }
}

/**
 * Discover all MCP servers (global + workspace/project-scoped) strictly from complete
 * config file descriptors (never executing partial display seeds from `ecosystem.mcpServers`).
 * Parses all harness JSON configs with JSONC, reads `~/.claude.json` with `MAX_CLAUDE_JSON_READ_BYTES`,
 * ignores non-workspace roots (`/` / `C:\` / ancestors of home), and applies harness allow/deny/approval policies.
 *
 * @param {{
 *   servers?: Array<Record<string, any>> | null,
 *   ecosystem?: Record<string, any> | null,
 *   homeDir?: string | null,
 *   cwd?: string | null,
 *   appDataDir?: string | null,
 *   localAppDataDir?: string | null,
 *   env?: Record<string, string | undefined>,
 *   maxClaudeJsonBytes?: number,
 * }} [opts]
 * @returns {Array<Record<string, any>>}
 */
export function collectLiveMcpTargets(opts = {}) {
  const env = opts.env || process.env;
  const maxClaudeJsonBytes =
    Number.isFinite(opts.maxClaudeJsonBytes) && Number(opts.maxClaudeJsonBytes) > 0
      ? Math.floor(Number(opts.maxClaudeJsonBytes))
      : MAX_CLAUDE_JSON_READ_BYTES;
  const homeDir =
    typeof opts.homeDir === 'string' && opts.homeDir.trim()
      ? opts.homeDir.trim()
      : opts.homeDir === null
        ? null
        : os.homedir();
  const cwd =
    typeof opts.cwd === 'string' && opts.cwd.trim()
      ? opts.cwd.trim()
      : opts.cwd === null
        ? null
        : process.cwd();

  if (Array.isArray(opts.servers)) {
    return normalizeSuppliedMcpServers(opts.servers, cwd, homeDir);
  }

  const appDataDir =
    typeof opts.appDataDir === 'string' && opts.appDataDir.trim()
      ? opts.appDataDir.trim()
      : homeDir ? path.join(homeDir, 'AppData', 'Roaming') : null;
  const localAppDataDir =
    typeof opts.localAppDataDir === 'string' && opts.localAppDataDir.trim()
      ? opts.localAppDataDir.trim()
      : homeDir ? path.join(homeDir, 'AppData', 'Local') : null;
  const { codexHome, isCustom: hasCustomCodexHome } = resolveCodexHomeDir(homeDir, env);
  const defaultCodexTomlNorm = homeDir ? normalizeFsPath(path.resolve(path.join(homeDir, '.codex', 'config.toml'))) : '';

  const byKey = new Map();
  const addEntry = (entry) => {
    if (!entry || !entry.name) return;
    entry.workspaceScoped = isWorkspaceScopedMcp(entry, cwd, homeDir);
    if (!entry.scope) entry.scope = entry.workspaceScoped ? 'workspace' : 'global';
    const h = String(entry.harnessId || entry.source || 'unknown').toLowerCase();
    const cfg = entry.configPath ? normalizeFsPath(path.resolve(entry.configPath)) : '';
    const proj = entry.projectPath ? normalizeFsPath(path.resolve(entry.projectPath)) : '';
    const key = `${h}\0${cfg}\0${proj}\0${String(entry.name || '').trim()}`;
    if (!byKey.has(key)) byKey.set(key, entry);
  };

  const maps = collectConfigTargetMaps({ ...opts, env: opts.homeDir && !opts.env ? {} : env }, {
    homeDir,
    cwd,
    appDataDir,
    localAppDataDir,
    codexHome,
    hasCustomCodexHome,
    defaultCodexTomlNorm,
  });
  const policies = preloadClaudeAndGeminiPolicies(maps, homeDir, maxClaudeJsonBytes);

  // Read both layers, but never launch an overridden command. Inventory
  // hints may list the lower-precedence file first, so filter after parsing.
  const overrides = new Map();
  for (const [normCfg, target] of maps.jsonTargets.entries()) {
    const capBytes = normCfg === maps.claudeJsonNorm ? maxClaudeJsonBytes : MAX_CONFIG_READ_BYTES;
    const res = target.harnessId === 'opencode'
      ? readOpenCodeProbe(target.filePath, capBytes)
      : policies.preReadJsonCache.get(normCfg) ?? readJsonObjectBoundedSafe(target.filePath, true, capBytes);
    if (target.harnessId === 'opencode' && path.basename(target.filePath).toLowerCase() === 'opencode.jsonc' && res?.reason !== 'not-found') {
      // Pair each JSON hint with its sibling by directory. A hint can use
      // another casing of the basename on a case-insensitive volume.
      const dir = normalizeFsPath(path.dirname(target.filePath));
      const map = res?.value?.mcp;
      const servers = openCodeServers(map);
      // An unreadable or malformed higher layer cannot authorize a fallback launch.
      const valid = res?.ok && (map === undefined || (servers && typeof servers === 'object' && !Array.isArray(servers)));
      if (!valid) overrides.set(dir, null);
      else if (overrides.get(dir) !== null) {
        const names = overrides.get(dir) ?? new Set();
        for (const key of Object.keys(servers || {})) names.add(key.trim());
        overrides.set(dir, names);
      }
    }
    if (target.overridesOnly) continue;
    if (!res || !res.ok || !res.value) {
      if (res?.reason && res.reason !== 'not-found') {
        addUnreadableSkipsForConfig(normCfg, res.reason, maps.ecosystemHintsByConfig, addEntry, cwd, homeDir);
      }
      continue;
    }

    const p = resolveJsonTargetPolicy(target, res.value, policies, homeDir, maps.hasWorkspaceCwd);
    const isTrustedClaudeUserJson = Boolean(
      target.harnessId === 'claude' && target.scope === 'global' && path.basename(target.filePath).toLowerCase() === '.claude.json'
    );
    for (const entry of extractFullJsonMcpEntries(res.value, {
      source: target.source,
      harnessId: target.harnessId,
      configPath: target.filePath,
      resolvedConfigPath: res.resolvedPath,
      scope: target.scope,
      projectPath: target.projectPath,
      homeDir,
      disabledNames: p.disabledNames,
      allowedNames: p.allowedNames,
      requireApproval: p.requireApproval,
      approvedNames: p.approvedNames,
      enableAllApproved: p.enableAllApproved,
      allowProjectsMap: isTrustedClaudeUserJson,
    })) {
      if (p.forceNotApproved && !entry.disabled) entry.notApproved = true;
      if (p.isMcpJsonFile && policies.claudeDisablePrefsReadError && !entry.disabled) {
        entry.configUnreadableReason = `claude-disable-prefs-${policies.claudeDisablePrefsReadError}`;
      }
      addEntry(entry);
    }
  }

  let codexUntrustedProjects = new Set();
  /** @type {Map<string, { ok: boolean, reason: string | null, text: string | null, resolvedPath: string | null }>} */
  const preReadTomlCache = new Map();
  if (maps.globalCodexTomlPath) {
    const cRes = readTextBoundedSafe(maps.globalCodexTomlPath, MAX_CONFIG_READ_BYTES);
    preReadTomlCache.set(maps.globalCodexTomlNorm, cRes);
    if (cRes.ok && cRes.text) codexUntrustedProjects = parseCodexUntrustedProjects(cRes.text, homeDir);
  }

  for (const [normCfg, target] of maps.tomlTargets.entries()) {
    const res = preReadTomlCache.has(normCfg)
      ? preReadTomlCache.get(normCfg)
      : readTextBoundedSafe(target.filePath, MAX_CONFIG_READ_BYTES);
    if (!res || !res.ok || !res.text) {
      if (res?.reason && res.reason !== 'not-found') {
        addUnreadableSkipsForConfig(normCfg, res.reason, maps.ecosystemHintsByConfig, addEntry, cwd, homeDir);
      }
      continue;
    }
    let isUntrustedCodexProj = false;
    if (target.harnessId === 'codex' && target.scope === 'workspace' && codexUntrustedProjects.size > 0) {
      const projDir = path.resolve(target.projectPath || path.dirname(path.dirname(target.filePath)));
      const realProj = realpathSafe(projDir);
      isUntrustedCodexProj =
        codexUntrustedProjects.has(normalizeFsPath(projDir)) ||
        Boolean(realProj && codexUntrustedProjects.has(normalizeFsPath(path.resolve(realProj))));
    }
    for (const entry of parseTomlMcpServersFull(res.text, target.filePath, {
      source: target.source,
      harnessId: target.harnessId,
      scope: target.scope,
      projectPath: target.projectPath,
      resolvedConfigPath: res.resolvedPath,
    })) {
      if (isUntrustedCodexProj && !entry.disabled) entry.notApproved = true;
      addEntry(entry);
    }
  }

  for (const [normCfg, yamlPath] of maps.yamlTargets.entries()) {
    const res = readTextBoundedSafe(yamlPath, MAX_CONFIG_READ_BYTES);
    if (!res.ok || !res.text) {
      if (res.reason && res.reason !== 'not-found') {
        addUnreadableSkipsForConfig(normCfg, res.reason, maps.ecosystemHintsByConfig, addEntry, cwd, homeDir);
      }
      continue;
    }
    for (const entry of parseYamlMcpServersFull(res.text, yamlPath, res.resolvedPath)) {
      addEntry(entry);
    }
  }

  return [...byKey.values()].filter((entry) => {
    if (entry.harnessId !== 'opencode' || !entry.configPath) return true;
    if (path.basename(entry.configPath).toLowerCase() !== 'opencode.json') return true;
    const names = overrides.get(normalizeFsPath(path.dirname(entry.configPath)));
    return names === undefined || (names !== null && !names.has(entry.name));
  });
}

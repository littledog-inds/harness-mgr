import { effectiveMcpRecords, openCodeServers } from '../opencode-mcp.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { IS_WIN } from '../platform.js';
import { inferMcpPackageSpec } from '../repro/cyclonedx.js';
import { antigravityMcpPaths, readLocalMcpConfig, resolveHarnessMcpPaths } from './mcp-paths.js';
import { resolveHermesHome } from './hooks-hermes.js';
import { getOpenCodeAuthPaths } from './opencode-auth.js';
import { getCursorAuthEntries } from './cursor-auth.js';
import {
  APPDATA,
  HOME,
  LOCAL_APPDATA,
  canonicalizeForFingerprint,
  createPathCommandResolver,
  expandHomePath,
  findExecutableInDirs,
  getWinPathExts,
  isAbsolutePathAnyPlatform,
  isRemoteOrWslUncPath,
  isUnparsedCommandString,
  isWorkspaceRelativePath,
  isWslUncPath,
  parsePathEnvDirs,
  parseTomlStringValue,
  readJsonSafe,
  resolveCommandOnPath,
  resolveExplicitFileExecutable,
  resolveLocalPathSafe,
  sanitizeDisplayUrl,
  statSafe,
  stripYamlScalar,
} from './shared.js';
export const MCP_CAPABLE_HARNESS_IDS = [
  'claude',
  'codex',
  'opencode',
  'gemini',
  'agy',
  'hermes',
  'cursor',
  'claude-desktop',
];

const MCP_CAPABLE_HARNESS_SET = new Set(MCP_CAPABLE_HARNESS_IDS);

const SOURCE_TO_HARNESS_ID = {
  'claude code': 'claude',
  claude: 'claude',
  'claude desktop': 'claude-desktop',
  'claude-desktop': 'claude-desktop',
  'codex cli': 'codex',
  'openai codex': 'codex',
  'openai codex cli': 'codex',
  codex: 'codex',
  opencode: 'opencode',
  'gemini cli': 'gemini',
  gemini: 'gemini',
  antigravity: 'agy',
  'antigravity cli': 'agy',
  agy: 'agy',
  'hermes agent': 'hermes',
  hermes: 'hermes',
  cursor: 'cursor',
  'cursor ide': 'cursor',
  'cursor-ide': 'cursor',
};

function extractCommandString(raw) {
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function extractUrlString(cfg) {
  if (!cfg || typeof cfg !== 'object') return null;
  for (const candidate of [cfg.url, cfg.httpUrl, cfg.serverUrl, cfg.endpoint, cfg.baseUrl]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

function extractServerPathEnv(cfg) {
  const envObj =
    cfg?.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)
      ? cfg.env
      : cfg?.environment && typeof cfg.environment === 'object' && !Array.isArray(cfg.environment)
        ? cfg.environment
        : null;
  if (!envObj) return null;
  const rawPath =
    typeof envObj.PATH === 'string'
      ? envObj.PATH
      : typeof envObj.Path === 'string'
        ? envObj.Path
        : null;
  if (!rawPath || !rawPath.trim()) return null;
  return rawPath;
}

function inferHarnessId(source, explicitHarnessId = null) {
  if (typeof explicitHarnessId === 'string' && explicitHarnessId.trim()) {
    const norm = explicitHarnessId.trim().toLowerCase();
    return SOURCE_TO_HARNESS_ID[norm] || norm;
  }
  if (typeof source === 'string' && source.trim()) {
    const norm = source.trim().toLowerCase();
    return SOURCE_TO_HARNESS_ID[norm] || norm.replace(/\s+/g, '-');
  }
  return 'unknown';
}

export function normalizeTransport(transport) {
  if (typeof transport !== 'string' || !transport.trim()) return 'stdio';
  const t = transport.trim().toLowerCase();
  if (t === 'local' || t === 'stdio') return 'stdio';
  if (t === 'remote' || t === 'http' || t === 'streamable-http' || t === 'streamablehttp') return 'http';
  return t;
}

export function isRemoteTransport(transport) {
  const t = normalizeTransport(transport);
  return t === 'http' || t === 'sse' || t === 'ws' || t === 'websocket';
}

function buildMcpEntry({
  name,
  source,
  harnessId = null,
  configPath,
  rawCommand, rawArgs = null,
  rawUrl = null,
  rawTransport = null,
  enabled = true,
  disabled = false,
  scope = null,
  projectPath = null,
  projectIsRemote = false,
  pathResolver,
  homeDir = HOME,
  winExts = null,
}) {
  const isDisabled = disabled === true || enabled === false;
  const isEnabled = !isDisabled;
  const command = extractCommandString(rawCommand);
  const url = typeof rawUrl === 'string' && rawUrl.trim().length > 0 ? rawUrl.trim() : null;
  const transport =
    typeof rawTransport === 'string' && rawTransport.trim().length > 0
      ? rawTransport.trim()
      : url
        ? 'http'
        : 'stdio';
  const remote = isRemoteTransport(transport);
  const hasMalformedCommand = !remote && rawCommand !== undefined && rawCommand !== null && command === null;

  let resolvedPath = null;
  let commandMissing = false;
  let urlMissing = false;

  if (isDisabled) {
    // Intentionally disabled servers are not probed or flagged as broken runtime errors.
    commandMissing = false;
    urlMissing = false;
  } else if (remote) {
    urlMissing = !url;
  } else if (hasMalformedCommand || !command) {
    commandMissing = true;
  } else {
    const isPathLike =
      isAbsolutePathAnyPlatform(command) ||
      /^~[\\/]/.test(command) ||
      command.includes('\\') ||
      command.includes('/');
    if (isPathLike) {
      let unprobedRemote = false;
      if (IS_WIN && isWslUncPath(command)) {
        resolvedPath = null;
      } else if (isRemoteOrWslUncPath(command)) {
        resolvedPath = null;
      } else if (projectPath && isWorkspaceRelativePath(command)) {
        if (projectIsRemote || isRemoteOrWslUncPath(projectPath)) {
          resolvedPath = null;
          unprobedRemote = true;
        } else {
          resolvedPath = resolveExplicitFileExecutable(path.resolve(projectPath, command), homeDir, winExts);
        }
      } else {
        resolvedPath = resolveExplicitFileExecutable(command, homeDir, winExts);
      }
      commandMissing = !unprobedRemote && !resolvedPath;
    } else {
      resolvedPath = pathResolver ? pathResolver(command) : resolveCommandOnPath(command);
      commandMissing = !resolvedPath;
    }
  }

  const broken = !isDisabled && Boolean(commandMissing || urlMissing);
  const status = isDisabled ? 'disabled' : broken ? 'broken' : 'ok';
  const sanitizedUrl = url ? sanitizeDisplayUrl(url) : null;
  const unparsedCommand = !remote && Boolean(command) && !resolvedPath && isUnparsedCommandString(command, Array.isArray(rawCommand));
  const safeCommand = unparsedCommand ? '(redacted command)' : command;
  const target = remote
    ? sanitizedUrl || '(missing url)'
    : safeCommand || (hasMalformedCommand ? '(invalid command)' : '(missing command)');

  const packageSpec = inferMcpPackageSpec(command, Array.isArray(rawArgs) ? rawArgs : Array.isArray(rawCommand) ? rawCommand.slice(1) : null);
  return {
    name,
    source,
    harnessId: inferHarnessId(source, harnessId),
    configPath,
    transport,
    command: safeCommand,
    ...(packageSpec ? { packageSpec } : {}),
    url: sanitizedUrl,
    target,
    resolvedPath,
    enabled: isEnabled,
    disabled: isDisabled,
    commandMissing,
    urlMissing,
    broken,
    status,
    ...(scope ? { scope } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(hasMalformedCommand ? { malformedCommand: true } : {}),
    ...(unparsedCommand ? { unparsedCommand: true } : {}),
  };
}

/**
 * Lightweight parser for TOML `[mcp_servers.<name>]` sections (e.g. ~/.codex/config.toml).
 */
export function parseTomlMcpServers(text) {
  const servers = [];
  if (typeof text !== 'string' || !text) return servers;
  let current = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sec = line.match(/^\[mcp_servers\.([^\].\s"]+)\]$/i) || line.match(/^\[mcp_servers\."([^"]+)"\]$/i);
    if (sec) {
      if (current) servers.push(current);
      current = { name: sec[1], command: null, url: null, transport: null, enabled: true, disabled: false };
      continue;
    }
    if (line.startsWith('[')) {
      if (current) {
        servers.push(current);
        current = null;
      }
      continue;
    }
    if (!current) continue;
    const cmdM = line.match(/^command\s*=\s*(.+)$/);
    if (cmdM) {
      const val = parseTomlStringValue(cmdM[1]);
      if (val !== null) current.command = val.trim() || null;
      continue;
    }
    const urlM = line.match(/^url\s*=\s*(.+)$/);
    if (urlM) {
      const val = parseTomlStringValue(urlM[1]);
      if (val !== null) {
        current.url = val.trim() || null;
        if (current.url && !current.transport) current.transport = 'http';
      }
      continue;
    }
    const typeM = line.match(/^(?:type|transport)\s*=\s*(.+)$/);
    if (typeM) {
      const val = parseTomlStringValue(typeM[1]);
      if (val !== null && val.trim()) current.transport = val.trim();
      continue;
    }
    const enabledM = line.match(/^enabled\s*=\s*(true|false)(?:\s*(?:#.*)?$)/i);
    if (enabledM) {
      current.enabled = enabledM[1].toLowerCase() === 'true';
      current.disabled = !current.enabled;
      continue;
    }
    const disabledM = line.match(/^disabled\s*=\s*(true|false)(?:\s*(?:#.*)?$)/i);
    if (disabledM) {
      current.disabled = disabledM[1].toLowerCase() === 'true';
      current.enabled = !current.disabled;
    }
  }
  if (current) servers.push(current);
  for (const s of servers) {
    if (!s.transport) s.transport = s.url ? 'http' : 'stdio';
  }
  return servers;
}

/**
 * Lightweight parser for YAML `mcp_servers:` blocks (e.g. hermes config.yaml).
 */
export function parseYamlMcpServers(text) {
  const servers = [];
  if (typeof text !== 'string' || !text) return servers;
  const lines = text.split(/\r?\n/);
  let inBlock = false;
  let blockIndent = 0;
  let serverIndent = null;
  let propIndent = null;
  let nestedSkipIndent = null;
  let current = null;

  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.match(/^(\s*)/)[1].length;
    const trimmed = raw.trim();

    if (!inBlock) {
      if (/^mcp_servers\s*:\s*$/.test(trimmed)) {
        inBlock = true;
        blockIndent = indent;
        serverIndent = null;
        propIndent = null;
        nestedSkipIndent = null;
      }
      continue;
    }

    if (indent <= blockIndent) {
      if (current) servers.push(current);
      current = null;
      inBlock = false;
      serverIndent = null;
      propIndent = null;
      nestedSkipIndent = null;
      continue;
    }

    if (serverIndent === null) {
      serverIndent = indent;
    }

    if (indent === serverIndent) {
      const nameMatch = trimmed.match(/^["']?([A-Za-z0-9_.-]+)["']?\s*:\s*$/);
      if (nameMatch) {
        if (current) servers.push(current);
        current = { name: nameMatch[1], command: null, url: null, transport: null, enabled: true, disabled: false };
        propIndent = null;
        nestedSkipIndent = null;
      }
      continue;
    }

    if (!current || indent < serverIndent) continue;

    if (nestedSkipIndent !== null) {
      if (indent > nestedSkipIndent) continue;
      nestedSkipIndent = null;
    }

    if (propIndent === null) {
      propIndent = indent;
    }
    if (indent !== propIndent) continue;

    // Skip nested mapping blocks such as `env:` or `headers:`
    if (/^[A-Za-z0-9_.-]+\s*:\s*$/.test(trimmed)) {
      nestedSkipIndent = indent;
      continue;
    }

    const cmdM = trimmed.match(/^command\s*:\s*(.*)$/);
    if (cmdM) {
      const val = stripYamlScalar(cmdM[1]);
      if (val !== null) current.command = val;
      continue;
    }
    const urlM = trimmed.match(/^url\s*:\s*(.*)$/);
    if (urlM) {
      const val = stripYamlScalar(urlM[1]);
      if (val !== null) {
        current.url = val;
        if (!current.transport) current.transport = 'http';
      }
      continue;
    }
    const typeM = trimmed.match(/^(?:type|transport)\s*:\s*(.*)$/);
    if (typeM) {
      const val = stripYamlScalar(typeM[1]);
      if (val !== null) current.transport = val;
      continue;
    }
    const enabledM = trimmed.match(/^enabled\s*:\s*(.*)$/);
    if (enabledM) {
      const val = stripYamlScalar(enabledM[1]);
      if (val !== null && /^(?:true|false)$/i.test(val)) {
        current.enabled = val.toLowerCase() === 'true';
        current.disabled = !current.enabled;
      }
      continue;
    }
    const disabledM = trimmed.match(/^disabled\s*:\s*(.*)$/);
    if (disabledM) {
      const val = stripYamlScalar(disabledM[1]);
      if (val !== null && /^(?:true|false)$/i.test(val)) {
        current.disabled = val.toLowerCase() === 'true';
        current.enabled = !current.disabled;
      }
    }
  }
  if (current) servers.push(current);
  for (const s of servers) {
    if (!s.transport) s.transport = s.url ? 'http' : 'stdio';
  }
  return servers;
}

function computeMcpConfigFingerprint(name, cfg, entry, projectPath = null) {
  const rawCmd = Array.isArray(cfg?.command)
    ? cfg.command
    : typeof cfg?.command === 'string'
      ? cfg.command.trim()
      : null;
  let effectiveCmd = rawCmd;
  if (typeof rawCmd === 'string' && projectPath && isWorkspaceRelativePath(rawCmd)) {
    effectiveCmd = path.resolve(projectPath, rawCmd);
  } else if (
    Array.isArray(rawCmd) &&
    typeof rawCmd[0] === 'string' &&
    projectPath &&
    isWorkspaceRelativePath(rawCmd[0].trim())
  ) {
    effectiveCmd = [path.resolve(projectPath, rawCmd[0].trim()), ...rawCmd.slice(1)];
  }
  const rawUrl = extractUrlString(cfg);
  const envObj =
    cfg?.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)
      ? cfg.env
      : cfg?.environment && typeof cfg.environment === 'object' && !Array.isArray(cfg.environment)
        ? cfg.environment
        : null;
  const headersObj =
    cfg?.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers) ? cfg.headers : null;
  const payload = {
    name: String(name || '').trim().toLowerCase(),
    transport: normalizeTransport(entry.transport),
    command: effectiveCmd,
    args: Array.isArray(cfg?.args) ? cfg.args : null,
    cwd: typeof cfg?.cwd === 'string' ? cfg.cwd.trim() : null,
    url: rawUrl,
    env: canonicalizeForFingerprint(envObj),
    headers: canonicalizeForFingerprint(headersObj),
    enabled: entry.enabled !== false,
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

/**
 * Extract MCP server entries from a parsed JSON config object safely (resilient to malformed `command`/`command[0]`).
 * Also discovers Claude Code project-scoped MCP servers under `projects[<dir>].mcpServers` without duplicating
 * identical global entries (deduplicated via private pre-redaction config fingerprints).
 */
export function extractJsonMcpServers(obj, sourceLabel, filePath, opts = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  const pathResolver = opts.pathResolver || createPathCommandResolver(opts);
  const homeDir = opts.homeDir || HOME;
  const winExts = IS_WIN ? getWinPathExts(opts.pathExt) : null;
  const resolvedHarnessId = inferHarnessId(sourceLabel, opts.harnessId || null);
  const out = [];

  const buildServerList = (rootObj, entrySource, extra = {}) => {
    if (!rootObj || typeof rootObj !== 'object' || Array.isArray(rootObj)) return [];
    const list = [];
    const disabledNames = extra.disabledNames || null;
    for (const [name, cfg] of Object.entries(rootObj)) {
      if (typeof name !== 'string' || !name.trim()) continue;
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      const trimmedName = name.trim();
      const url = extractUrlString(cfg);
      const serverPathEnv = extractServerPathEnv(cfg);
      const serverPathResolver = serverPathEnv
        ? (cmdName) => {
            if (typeof cmdName !== 'string' || !cmdName.trim()) return null;
            const extraDirs = parsePathEnvDirs(serverPathEnv)
              .map((d) => expandHomePath(d, homeDir))
              .filter((d) => !(IS_WIN && isWslUncPath(d)));
            const hit = findExecutableInDirs(cmdName.trim(), extraDirs, winExts);
            return hit ? hit.path : null;
          }
        : pathResolver;
      const isDisabled =
        cfg.disabled === true ||
        cfg.enabled === false ||
        Boolean(disabledNames && disabledNames.has(trimmedName.toLowerCase()));
      const entry = buildMcpEntry({
        name: trimmedName,
        source: entrySource,
        harnessId: resolvedHarnessId,
        configPath: filePath,
        rawCommand: cfg.command, rawArgs: cfg.args,
        rawUrl: url,
        rawTransport: cfg.type ?? cfg.transport,
        enabled: !isDisabled,
        disabled: isDisabled,
        scope: extra.scope || null,
        projectPath: extra.projectPath || null,
        projectIsRemote: Boolean(extra.projectIsRemote),
        pathResolver: serverPathResolver,
        homeDir,
        winExts,
      });
      const fingerprint = computeMcpConfigFingerprint(trimmedName, cfg, entry, extra.projectPath || null);
      list.push({ entry, fingerprint });
    }
    return list;
  };

  const globalRoot = obj.mcpServers || obj.mcp_servers || openCodeServers(obj.mcp) || null;
  const globalRecords = buildServerList(globalRoot, sourceLabel);
  const globalFingerprints = new Set(globalRecords.map((r) => r.fingerprint));
  for (const r of globalRecords) out.push(r.entry);

  if (opts.includeProjects !== false && obj.projects && typeof obj.projects === 'object' && !Array.isArray(obj.projects)) {
    const seenProjects = new Set();
    for (const [rawProjDir, projCfg] of Object.entries(obj.projects)) {
      if (typeof rawProjDir !== 'string' || !rawProjDir.trim()) continue;
      if (!projCfg || typeof projCfg !== 'object' || Array.isArray(projCfg)) continue;

      const projRoot = projCfg.mcpServers || projCfg.mcp_servers || null;
      if (!projRoot || typeof projRoot !== 'object' || Array.isArray(projRoot)) continue;

      // Use the exact project key for filesystem existence checks (preserving trailing spaces/backslashes on POSIX)
      // and walk symlink components safely so ancestor links to SMB/WSL shares are never probed.
      const exactProjPath = expandHomePath(rawProjDir, homeDir);
      let projectIsRemote = isRemoteOrWslUncPath(rawProjDir) || isRemoteOrWslUncPath(exactProjPath);
      if (!projectIsRemote) {
        const projRes = resolveLocalPathSafe(exactProjPath, { rejectProtectedAuth: false });
        if (projRes.ok) {
          if (!projRes.isDirectory) continue;
        } else if (projRes.reason === 'not-found' || projRes.reason === 'broken-symlink') {
          continue;
        } else if (projRes.reason === 'remote-unc') {
          projectIsRemote = true;
        }
        // Retain projects with remote-unc or indeterminate access errors (e.g. EACCES/EPERM) rather than dropping them.
      }

      const isWinDriveRoot = IS_WIN && /^[A-Za-z]:[\\/]+$/.test(exactProjPath);
      const effectiveProjPath = isWinDriveRoot
        ? `${exactProjPath.slice(0, 2)}\\`
        : IS_WIN
          ? exactProjPath.replace(/[\\/]+$/, '') || exactProjPath
          : exactProjPath.replace(/\/+$/, '') || exactProjPath;
      const projDedupKey = IS_WIN ? effectiveProjPath.toLowerCase() : effectiveProjPath;
      if (seenProjects.has(projDedupKey)) continue;
      seenProjects.add(projDedupKey);

      const projBase = path.basename(effectiveProjPath) || effectiveProjPath;
      const projSource = `${sourceLabel} (project: ${projBase})`;
      const disabledNames = new Set(
        Array.isArray(projCfg.disabledMcpjsonServers)
          ? projCfg.disabledMcpjsonServers
              .filter((n) => typeof n === 'string' && n.trim())
              .map((n) => n.trim().toLowerCase())
          : []
      );
      const projRecords = buildServerList(projRoot, projSource, {
        scope: 'project',
        projectPath: effectiveProjPath,
        projectIsRemote,
        disabledNames,
      });
      for (const rec of projRecords) {
        if (globalFingerprints.has(rec.fingerprint)) continue;
        out.push(rec.entry);
      }
    }
  }

  return out;
}

/**
 * Normalize an MCP server name to a canonical identifier for cross-harness grouping.
 */
export function canonicalizeMcpName(name) {
  if (typeof name !== 'string' || !name.trim()) return 'unknown';
  let s = name.trim().toLowerCase();
  if (s.startsWith('@') && s.includes('/')) {
    const slash = s.indexOf('/');
    const scope = s.slice(1, slash);
    const pkg = s.slice(slash + 1);
    s = /^(?:mcp|mcp-server|server)$/.test(pkg) && scope ? scope : pkg;
  }
  s = s.replace(/[\s_]+/g, '-');
  const stripped = s
    .replace(/^mcp-server-/, '')
    .replace(/^server-/, '')
    .replace(/^mcp-/, '')
    .replace(/-mcp-server$/, '')
    .replace(/-mcp$/, '')
    .replace(/-server$/, '');
  return stripped || s;
}

function normalizeInstalledMcpHarnesses(installedHarnesses) {
  if (!Array.isArray(installedHarnesses)) return [];
  const out = [];
  const seen = new Set();
  for (const item of installedHarnesses) {
    let rawId = null;
    if (typeof item === 'string') {
      rawId = item;
    } else if (item && typeof item === 'object') {
      if (item.installed === false) continue;
      rawId = item.id || item.harnessId || item.name || null;
    }
    if (!rawId) continue;
    const id = inferHarnessId(null, rawId);
    if (!MCP_CAPABLE_HARNESS_SET.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Group MCP servers by canonical normalized name and compute cross-harness sync matrix & issue status.
 */
/**
 * Group discovered MCP server entries across harnesses into a cross-harness sync matrix.
 *
 * @param {import('../types.js').McpServerRecord[]} [mcps]
 * @param {Array<string | { id?: string }>} [installedHarnesses]
 * @returns {import('../types.js').McpGroup[]}
 */
export function groupMcpServers(mcps = [], installedHarnesses = []) {
  const installedIds = normalizeInstalledMcpHarnesses(installedHarnesses);
  const byCanonical = new Map();

  for (const entry of effectiveMcpRecords(Array.isArray(mcps) ? mcps : [])) {
    if (!entry || typeof entry !== 'object') continue;
    const canonicalName = canonicalizeMcpName(entry.name);
    if (!byCanonical.has(canonicalName)) {
      byCanonical.set(canonicalName, []);
    }
    byCanonical.get(canonicalName).push(entry);
  }

  const groups = [];
  for (const [canonicalName, entries] of byCanonical.entries()) {
    const harnesses = [];
    const harnessSet = new Set();
    const transports = [];
    const transportSet = new Set();
    const activeTransports = [];
    const activeTransportSet = new Set();
    const statuses = new Set();
    let brokenCount = 0;
    let activeCount = 0;

    for (const e of entries) {
      const hId = inferHarnessId(e.source, e.harnessId);
      if (hId && hId !== 'unknown' && !harnessSet.has(hId)) {
        harnessSet.add(hId);
        harnesses.push(hId);
      }
      const normT = normalizeTransport(e.transport);
      if (!transportSet.has(normT)) {
        transportSet.add(normT);
        transports.push(normT);
      }
      const isDisabled = e.enabled === false || e.disabled === true || e.status === 'disabled';
      if (isDisabled) continue;
      activeCount++;
      if (!activeTransportSet.has(normT)) {
        activeTransportSet.add(normT);
        activeTransports.push(normT);
      }
      const isBroken = Boolean(e.broken || e.commandMissing || e.urlMissing || e.status === 'broken');
      if (isBroken) brokenCount++;
      statuses.add(isBroken ? 'broken' : e.status || 'ok');
    }

    const allDisabled = entries.length > 0 && activeCount === 0;
    const transportMismatch = !allDisabled && activeTransports.length > 1;
    const statusMismatch = !allDisabled && statuses.size > 1;
    const hasIssues = !allDisabled && (brokenCount > 0 || transportMismatch || statusMismatch);
    const status = allDisabled
      ? 'disabled'
      : brokenCount > 0
        ? 'broken'
        : transportMismatch || statusMismatch
          ? 'mismatch'
          : 'ok';
    const transport = allDisabled
      ? transports.length > 1
        ? 'mixed'
        : transports[0] || 'stdio'
      : transportMismatch
        ? 'mixed'
        : activeTransports[0] || transports[0] || 'stdio';
    const missingHarnesses = installedIds.filter((id) => !harnessSet.has(id));

    // Prefer a clean display name matching the canonical name if present, else shortest entry name.
    const exactMatch = entries.find((e) => typeof e.name === 'string' && e.name.toLowerCase() === canonicalName);
    const displayName =
      exactMatch?.name ||
      entries
        .map((e) => e.name)
        .filter((n) => typeof n === 'string' && n.trim())
        .sort((a, b) => a.length - b.length)[0] ||
      canonicalName;

    groups.push({
      canonicalName,
      displayName,
      transport,
      transports,
      harnesses,
      missingHarnesses,
      entries,
      brokenCount,
      transportMismatch,
      hasIssues,
      status,
    });
  }

  return groups.sort((a, b) => a.canonicalName.localeCompare(b.canonicalName));
}

/**
 * @param {{ home?: string, homeDir?: string, codexHome?: string, appData?: string, appDataDir?: string, localAppData?: string, localAppDataDir?: string, xdgConfigHome?: string, xdgDataHome?: string, hermesHome?: string, presenceOnly?: boolean, env?: Record<string, string | undefined>, platform?: string, isDefaultHomeDir?: boolean, opts?: Record<string, any> }} [params]
 * @returns {{ configs: import('../types.js').HarnessConfigSummary[], mcpServers: import('../types.js').McpServerRecord[], mcpGroups: import('../types.js').McpGroup[], opencodeWarning: string | null }}
 */
export function scanHarnessConfigsAndMcps(params = {}) {
  const opts = params.opts || {};
  const explicitHome = params.home || params.homeDir || opts.homeDir;
  const isDefaultHomeDir = params.isDefaultHomeDir !== undefined ? Boolean(params.isDefaultHomeDir) : !explicitHome;
  const callerEnv = params.env || opts.env;
  const { home, codexConfig, codexAuth, opencodeFiles, opencodeWarning } = resolveHarnessMcpPaths({
    home: explicitHome, env: callerEnv || (isDefaultHomeDir ? process.env : {}), codexHome: params.codexHome || opts.codexHome, xdgConfigHome: params.xdgConfigHome || opts.xdgConfigHome, fallbackHome: HOME,
  });
  const appData = params.appData || params.appDataDir || opts.appDataDir || (explicitHome ? path.join(home, 'AppData', 'Roaming') : APPDATA);
  const localAppData = params.localAppData || params.localAppDataDir || opts.localAppDataDir || (explicitHome ? path.join(home, 'AppData', 'Local') : LOCAL_APPDATA);
  const hermesHome = params.hermesHome || resolveHermesHome({ home, localAppData, env: callerEnv || (!isDefaultHomeDir ? null : process.env) });
  const pathResolver = createPathCommandResolver(opts);
  const winExts = IS_WIN ? getWinPathExts(opts.pathExt) : null;

  // 1. Harness Config & Auth readiness (presence-only stat checks; never reads auth/credential files)
  const configSpecs = [
    {
      id: 'claude',
      name: 'Claude Code',
      entries: [
        { path: path.join(home, '.claude.json'), label: 'Claude Config (.claude.json)', isAuth: false },
        { path: path.join(home, '.claude', 'settings.json'), label: 'Settings (settings.json)', isAuth: false },
        { path: path.join(home, '.claude', '.credentials.json'), label: 'Credentials (.credentials.json)', isAuth: true },
      ],
    },
    {
      id: 'codex',
      name: 'OpenAI Codex',
      entries: [
        { path: codexConfig, label: 'Config (config.toml)', isAuth: false },
        { path: codexAuth, label: 'Auth (auth.json)', isAuth: true },
      ],
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      entries: [
        ...opencodeFiles.map((file) => ({ path: file, label: `Config (${path.basename(file)})`, isAuth: false })),
        ...getOpenCodeAuthPaths(home, { ...opts, ...params, env: callerEnv, isDefaultHomeDir }).authFiles.map(path => ({ path, label: 'Auth (auth.json)', isAuth: true })),
      ],
    },
    {
      id: 'agy',
      name: 'Antigravity',
      entries: [
        { path: path.join(home, '.gemini', 'antigravity-cli'), label: 'Antigravity CLI Dir', isAuth: false },
        { path: path.join(home, '.gemini', 'antigravity'), label: 'Antigravity Dir', isAuth: false },
        ...antigravityMcpPaths(home).map((file) => ({ path: file, label: 'MCP Config (mcp_config.json)', isAuth: false })),
        { path: path.join(home, '.gemini', 'oauth_creds.json'), label: 'OAuth Creds (oauth_creds.json)', isAuth: true, sharedAuth: true },
        { path: path.join(home, '.gemini', 'antigravity-cli', 'auth.json'), label: 'Auth (auth.json)', isAuth: true },
      ],
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      entries: [
        { path: path.join(home, '.gemini', 'settings.json'), label: 'Settings (settings.json)', isAuth: false },
        { path: path.join(home, '.gemini', 'oauth_creds.json'), label: 'OAuth Creds (oauth_creds.json)', isAuth: true },
      ],
    },
    {
      id: 'hermes',
      name: 'Hermes Agent',
      entries: [
        { path: path.join(hermesHome, 'config.yaml'), label: 'Config (config.yaml)', isAuth: false },
        { path: path.join(hermesHome, 'auth.json'), label: 'Auth (auth.json)', isAuth: true },
      ],
    },
    {
      id: 'pi',
      name: 'Pi Coding Agent',
      entries: [
        { path: path.join(home, '.pi', 'agent', 'settings.json'), label: 'Settings (settings.json)', isAuth: false },
        { path: path.join(home, '.pi', 'agent', 'auth.json'), label: 'Auth (auth.json)', isAuth: true },
      ],
    },
    {
      id: 'cursor',
      name: 'Cursor',
      entries: [
        { path: path.join(home, '.cursor', 'mcp.json'), label: 'MCP Config (mcp.json)', isAuth: false },
        { path: path.join(home, '.cursor', 'cli-config.json'), label: 'CLI Config (cli-config.json)', isAuth: false },
        ...getCursorAuthEntries({ home, appData: params.appDataDir || opts.appDataDir || (params.isDefaultHomeDir === undefined ? params.appData : undefined), xdgConfigHome: params.xdgConfigHome || opts.xdgConfigHome, env: callerEnv, platform: params.platform || opts.platform, isDefaultHomeDir }),
      ],
    },
    {
      id: 'grok',
      name: 'Grok Build',
      entries: [
        { path: path.join(home, '.grok', 'config.json'), label: 'Config (config.json)', isAuth: false },
        { path: path.join(home, '.grok', 'auth.json'), label: 'Auth (auth.json)', isAuth: true },
      ],
    },
    {
      id: 'herdr',
      name: 'Herdr',
      entries: [{ path: path.join(home, '.herdr'), label: 'Herdr Dir (.herdr)', isAuth: false }],
    },
  ];

  const configs = configSpecs.map((spec) => {
    const rawFiles = spec.entries.map((entry) => {
      const local = entry.isAuth || spec.id === 'agy' || spec.id === 'opencode'
        ? resolveLocalPathSafe(entry.path, { rejectProtectedAuth: false }).path : entry.path;
      const st = local ? statSafe(local) : null;
      const exists = entry.isAuth ? Boolean(st?.isFile()) : Boolean(st);
      return {
        path: entry.path,
        label: entry.label,
        isAuth: Boolean(entry.isAuth),
        sharedAuth: Boolean(entry.sharedAuth),
        exists,
        sizeBytes: exists && st.isFile() ? st.size : 0,
      };
    });
    // Shared auth files (e.g. ~/.gemini/oauth_creds.json for Antigravity) must NOT mark
    // a harness configured/authenticated unless a harness-specific dir/config/auth exists.
    const hasOwnPresence = rawFiles.some((f) => !f.sharedAuth && f.exists);
    const configFiles = rawFiles.map(({ sharedAuth, ...f }) => ({
      ...f,
      exists: sharedAuth ? hasOwnPresence && f.exists : f.exists,
      sizeBytes: sharedAuth && !hasOwnPresence ? 0 : f.sizeBytes,
    }));
    const hasAuth = configFiles.some((f) => f.isAuth && f.exists);
    const hasConfig = configFiles.some((f) => !f.isAuth && f.exists);
    const found = configFiles.filter((f) => f.exists).map((f) => f.path);
    const primaryNonAuthExisting = configFiles.find((f) => !f.isAuth && f.exists) || null;
    const primaryAuthExisting = configFiles.find((f) => f.isAuth && f.exists) || null;
    const primaryNonAuthDefault = configFiles.find((f) => !f.isAuth) || null;
    const primaryEntry = primaryNonAuthExisting || primaryAuthExisting || primaryNonAuthDefault || configFiles[0] || null;
    return {
      id: spec.id,
      name: spec.name,
      configured: hasAuth || hasConfig,
      hasAuth,
      hasConfig,
      files: found,
      primaryPath: primaryEntry?.path || null,
      primaryIsAuth: Boolean(primaryEntry?.isAuth),
      configFiles,
    };
  });
  if (params.presenceOnly === true) return { configs, mcpServers: [], mcpGroups: [], opencodeWarning };
  // 2. MCP Server Inventory across harnesses & desktop apps
  const mcpServers = [];
  const claudeDesktopFiles = IS_WIN
    ? [path.join(appData, 'Claude', 'claude_desktop_config.json')]
    : process.platform === 'darwin'
      ? [
          path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
          path.join(home, '.config', 'Claude', 'claude_desktop_config.json'),
        ]
      : [path.join(home, '.config', 'Claude', 'claude_desktop_config.json')];

  const jsonMcpSources = [
    { label: 'Claude Code', harnessId: 'claude', file: path.join(home, '.claude.json') },
    { label: 'Claude Code', harnessId: 'claude', file: path.join(home, '.claude', 'settings.json') },
    ...claudeDesktopFiles.map((file) => ({ label: 'Claude Desktop', harnessId: 'claude-desktop', file })),
    ...opencodeFiles.map((file) => ({ label: 'OpenCode', harnessId: 'opencode', file })),
    { label: 'Gemini CLI', harnessId: 'gemini', file: path.join(home, '.gemini', 'settings.json') },
    ...antigravityMcpPaths(home).map((file) => ({ label: 'Antigravity', harnessId: 'agy', file })),
    { label: 'Cursor', harnessId: 'cursor', file: path.join(home, '.cursor', 'mcp.json') },
  ];

  for (const src of jsonMcpSources) {
    const obj = src.harnessId === 'opencode' || src.harnessId === 'agy' ? readLocalMcpConfig(src.file) : readJsonSafe(src.file);
    if (obj) {
      mcpServers.push(
        ...extractJsonMcpServers(obj, src.label, src.file, {
          harnessId: src.harnessId,
          pathResolver,
          homeDir: home,
          pathExt: opts.pathExt,
        })
      );
    }
  }

  // Codex TOML MCP servers
  const codexToml = codexConfig;
  try {
    if (fs.existsSync(codexToml)) {
      const parsed = parseTomlMcpServers(fs.readFileSync(codexToml, 'utf8'));
      for (const s of parsed) {
        mcpServers.push(
          buildMcpEntry({
            name: s.name,
            source: 'Codex CLI',
            harnessId: 'codex',
            configPath: codexToml,
            rawCommand: s.command,
            rawUrl: s.url,
            rawTransport: s.transport,
            enabled: s.enabled,
            disabled: s.disabled,
            pathResolver,
            homeDir: home,
            winExts,
          })
        );
      }
    }
  } catch { /* Ignore missing or unreadable optional MCP config. */ }

  // Hermes YAML MCP servers
  const hermesYaml = path.join(hermesHome, 'config.yaml');
  try {
    if (fs.existsSync(hermesYaml)) {
      const parsed = parseYamlMcpServers(fs.readFileSync(hermesYaml, 'utf8'));
      for (const s of parsed) {
        mcpServers.push(
          buildMcpEntry({
            name: s.name,
            source: 'Hermes Agent',
            harnessId: 'hermes',
            configPath: hermesYaml,
            rawCommand: s.command,
            rawUrl: s.url,
            rawTransport: s.transport,
            enabled: s.enabled,
            disabled: s.disabled,
            pathResolver,
            homeDir: home,
            winExts,
          })
        );
      }
    }
  } catch { /* Ignore missing or unreadable optional MCP config. */ }

  // Flag MCP server names configured across multiple harnesses
  const mcpCountByName = new Map();
  for (const s of mcpServers) {
    const k = s.name.toLowerCase();
    mcpCountByName.set(k, (mcpCountByName.get(k) || 0) + 1);
  }
  for (const s of mcpServers) {
    s.sharedCount = mcpCountByName.get(s.name.toLowerCase()) || 1;
  }

  const detectedMcpHarnessIds = new Set();
  for (const cfg of configs) {
    if (cfg.configured && MCP_CAPABLE_HARNESS_SET.has(cfg.id)) {
      detectedMcpHarnessIds.add(cfg.id);
    }
  }
  for (const src of jsonMcpSources) {
    if (MCP_CAPABLE_HARNESS_SET.has(src.harnessId) && resolveLocalPathSafe(src.file).isFile) {
      detectedMcpHarnessIds.add(src.harnessId);
    }
  }
  for (const s of mcpServers) {
    const hId = inferHarnessId(s.source, s.harnessId);
    if (MCP_CAPABLE_HARNESS_SET.has(hId)) {
      detectedMcpHarnessIds.add(hId);
    }
  }

  const installedForMatrix =
    opts.installedHarnesses !== undefined
      ? opts.installedHarnesses
      : [...detectedMcpHarnessIds];
  const mcpGroups = groupMcpServers(mcpServers, installedForMatrix);

  return { configs, mcpServers, mcpGroups, opencodeWarning };
}

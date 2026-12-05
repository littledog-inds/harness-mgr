import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { IS_WIN, normalizeFsPath } from './platform.js';
import { getActiveRegistry } from './registry.js';

const HOME = os.homedir();
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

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

function stripJsonComments(text) {
  return text
    .replace(/^\uFEFF/, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(stripJsonComments(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return null;
  }
}

function lstatSafe(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch {
    return null;
  }
}

function statSafe(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function isExecutableFile(candidate) {
  try {
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return false;
    if (!IS_WIN) fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getWinPathExts(pathExtEnv) {
  const raw = pathExtEnv ?? process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD;.PS1';
  const exts = [];
  const seen = new Set();
  for (const part of String(raw).split(';')) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) continue;
    const ext = trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
    if (!seen.has(ext)) {
      seen.add(ext);
      exts.push(ext);
    }
  }
  for (const fallback of ['.exe', '.cmd', '.bat', '.ps1']) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      exts.push(fallback);
    }
  }
  return exts;
}

function parsePathEnvDirs(pathEnv) {
  const sep = IS_WIN ? ';' : ':';
  const raw = pathEnv ?? (process.env.PATH || process.env.Path || '');
  const dirs = [];
  const seen = new Set();
  for (const part of String(raw).split(sep)) {
    const cleaned = part.trim().replace(/^"|"$/g, '');
    if (!cleaned) continue;
    const norm = normalizeFsPath(cleaned);
    if (!seen.has(norm)) {
      seen.add(norm);
      dirs.push(cleaned);
    }
  }
  return dirs;
}

function findExecutableInDirs(cmdName, dirs, winExts = null) {
  if (typeof cmdName !== 'string' || !cmdName.trim()) return null;
  const extsList = IS_WIN ? winExts || getWinPathExts() : [''];
  const lowerCmd = cmdName.toLowerCase();
  const hasWinExt = IS_WIN && extsList.some((ext) => lowerCmd.endsWith(ext));
  const exts = IS_WIN ? (hasWinExt ? [''] : [...extsList, '']) : [''];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const cand = path.join(dir, cmdName + ext);
      if (isExecutableFile(cand)) {
        return { path: cand, dir };
      }
    }
  }
  return null;
}

function createPathCommandResolver(opts = {}) {
  const pathDirs = parsePathEnvDirs(opts.pathEnv);
  const winExts = IS_WIN ? getWinPathExts(opts.pathExt) : null;
  const cache = new Map();
  return (cmdName) => {
    if (typeof cmdName !== 'string') return null;
    const trimmed = cmdName.trim();
    if (!trimmed) return null;
    const key = IS_WIN ? trimmed.toLowerCase() : trimmed;
    if (cache.has(key)) return cache.get(key);
    const hit = findExecutableInDirs(trimmed, pathDirs, winExts);
    const resolved = hit ? hit.path : null;
    cache.set(key, resolved);
    return resolved;
  };
}

/**
 * Pure-fs PATH lookup (never spawns commands), supporting Windows PATHEXT.
 */
export function resolveCommandOnPath(cmdName, opts = {}) {
  if (typeof cmdName !== 'string' || !cmdName.trim()) return null;
  const resolver = createPathCommandResolver(opts);
  return resolver(cmdName);
}

function isAbsolutePathAnyPlatform(p) {
  if (typeof p !== 'string' || !p) return false;
  return path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p) || p.startsWith('/');
}

function isWorkspaceRelativePath(cmdBin) {
  if (typeof cmdBin !== 'string' || !cmdBin) return false;
  if (isAbsolutePathAnyPlatform(cmdBin)) return false;
  if (/^~[\\/]/.test(cmdBin)) return false;
  return cmdBin.includes('/') || cmdBin.includes('\\');
}

function expandHomePath(p, homeDir = HOME) {
  if (typeof p !== 'string') return p;
  if (/^~[\\/]/.test(p)) {
    return path.join(homeDir, p.slice(2));
  }
  return p;
}

function isUnparsedCommandString(cmdBin, isArrayCmd) {
  if (typeof cmdBin !== 'string' || !cmdBin) return false;
  if (!isArrayCmd) return /\s/.test(cmdBin);
  // Array element 0 containing inline flags (`--flag=value`, `--flag value`, `-f value`, `-- args`),
  // leading env assignments (`TOKEN=val server`), or whitespace in a bare non-path command (`server secret`).
  // Preserves legitimate file paths containing spaces such as `C:\Program Files\Tools\server.exe`.
  if (
    /\s--?[A-Za-z0-9_?]/.test(cmdBin) ||
    /\s--(?:\s|$)/.test(cmdBin) ||
    /\s--?[^\s=]+=/.test(cmdBin) ||
    /^[A-Za-z_][A-Za-z0-9_]*=\S+\s+/.test(cmdBin)
  ) {
    return true;
  }
  if (!cmdBin.includes('/') && !cmdBin.includes('\\') && /\s/.test(cmdBin)) {
    return true;
  }
  return false;
}

function resolveExplicitFileExecutable(rawPath, homeDir = HOME, winExts = null) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const expanded = expandHomePath(rawPath.trim(), homeDir);
  const extsList = IS_WIN ? winExts || getWinPathExts() : [''];
  const lower = expanded.toLowerCase();
  const hasWinExt = IS_WIN && extsList.some((ext) => lower.endsWith(ext));
  const exts = IS_WIN && !hasWinExt ? [...extsList, ''] : [''];
  for (const ext of exts) {
    const cand = expanded + ext;
    if (isExecutableFile(cand)) {
      return cand;
    }
  }
  return null;
}

function extractCommandString(raw) {
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractUrlString(cfg) {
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

function normalizeTransport(transport) {
  if (typeof transport !== 'string' || !transport.trim()) return 'stdio';
  const t = transport.trim().toLowerCase();
  if (t === 'local' || t === 'stdio') return 'stdio';
  if (t === 'remote' || t === 'http' || t === 'streamable-http' || t === 'streamablehttp') return 'http';
  return t;
}

function isRemoteTransport(transport) {
  const t = normalizeTransport(transport);
  return t === 'http' || t === 'sse' || t === 'ws' || t === 'websocket';
}

function isWslUncPath(p) {
  return typeof p === 'string' && /^(?:\\\\|\/\/)wsl(?:\.localhost|\$)(?:[\\/]|$)/i.test(p.trim());
}

function buildMcpEntry({
  name,
  source,
  harnessId = null,
  configPath,
  rawCommand,
  rawUrl = null,
  rawTransport = null,
  pathResolver,
  homeDir = HOME,
  winExts = null,
}) {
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

  if (remote) {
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
      resolvedPath = IS_WIN && isWslUncPath(command) ? null : resolveExplicitFileExecutable(command, homeDir, winExts);
      commandMissing = !resolvedPath;
    } else {
      resolvedPath = pathResolver ? pathResolver(command) : resolveCommandOnPath(command);
      commandMissing = !resolvedPath;
    }
  }

  const broken = Boolean(commandMissing || urlMissing);
  const status = broken ? 'broken' : 'ok';
  const sanitizedUrl = url ? sanitizeDisplayUrl(url) : null;
  const unparsedCommand = !remote && Boolean(command) && !resolvedPath && isUnparsedCommandString(command, Array.isArray(rawCommand));
  const safeCommand = unparsedCommand ? '(redacted command)' : command;
  const target = remote
    ? sanitizedUrl || '(missing url)'
    : safeCommand || (hasMalformedCommand ? '(invalid command)' : '(missing command)');

  return {
    name,
    source,
    harnessId: inferHarnessId(source, harnessId),
    configPath,
    transport,
    command: safeCommand,
    url: sanitizedUrl,
    target,
    resolvedPath,
    commandMissing,
    urlMissing,
    broken,
    status,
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
      current = { name: sec[1], command: null, url: null, transport: null };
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
    const cmdM = line.match(/^command\s*=\s*["']([^"']*)["']/);
    if (cmdM) current.command = cmdM[1].trim() || null;
    const urlM = line.match(/^url\s*=\s*["']([^"']*)["']/);
    if (urlM) {
      current.url = urlM[1].trim() || null;
      if (current.url && !current.transport) current.transport = 'http';
    }
    const typeM = line.match(/^(?:type|transport)\s*=\s*["']([^"']+)["']/);
    if (typeM) current.transport = typeM[1].trim();
  }
  if (current) servers.push(current);
  for (const s of servers) {
    if (!s.transport) s.transport = s.url ? 'http' : 'stdio';
  }
  return servers;
}

function stripYamlScalar(rawVal) {
  if (typeof rawVal !== 'string') return null;
  const trimmed = rawVal.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;

  if (trimmed.startsWith('"')) {
    let out = '';
    let i = 1;
    let closed = false;
    while (i < trimmed.length) {
      const ch = trimmed[i];
      if (ch === '\\' && i + 1 < trimmed.length) {
        const next = trimmed[i + 1];
        if (next === '"' || next === '\\' || next === '/') {
          out += next;
        } else if (next === 'n') {
          out += '\n';
        } else if (next === 'r') {
          out += '\r';
        } else if (next === 't') {
          out += '\t';
        } else {
          out += `\\${next}`;
        }
        i += 2;
        continue;
      }
      if (ch === '"') {
        closed = true;
        i++;
        break;
      }
      out += ch;
      i++;
    }
    if (closed) {
      const rest = trimmed.slice(i).trim();
      if (!rest || rest.startsWith('#')) {
        const inner = out.trim();
        return inner.length > 0 ? inner : null;
      }
    }
  }

  if (trimmed.startsWith("'")) {
    let out = '';
    let i = 1;
    let closed = false;
    while (i < trimmed.length) {
      const ch = trimmed[i];
      if (ch === "'") {
        if (trimmed[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        closed = true;
        i++;
        break;
      }
      out += ch;
      i++;
    }
    if (closed) {
      const rest = trimmed.slice(i).trim();
      if (!rest || rest.startsWith('#')) {
        const inner = out.trim();
        return inner.length > 0 ? inner : null;
      }
    }
  }

  const noComment = trimmed.replace(/\s+#.*$/, '').trim();
  if (!noComment || noComment === 'null' || noComment === '~') return null;
  return noComment;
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
        current = { name: nameMatch[1], command: null, url: null, transport: null };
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
    }
  }
  if (current) servers.push(current);
  for (const s of servers) {
    if (!s.transport) s.transport = s.url ? 'http' : 'stdio';
  }
  return servers;
}

/**
 * Parse YAML frontmatter (`name`, `description`) from a SKILL.md file.
 */
export function parseSkillFrontmatter(text, fallbackName = 'unknown') {
  const result = { name: fallbackName, description: '' };
  if (typeof text !== 'string' || !text) return result;
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return result;
  const block = fm[1];
  const nameM = block.match(/^name\s*:\s*["']?(.+?)["']?\s*$/m);
  if (nameM) result.name = nameM[1].trim();
  const descM = block.match(/^description\s*:\s*(?:\|\s*\r?\n((?:\s+.+\r?\n?)+)|["']?(.+?)["']?\s*$)/m);
  if (descM) {
    const rawDesc = descM[1] || descM[2] || '';
    result.description = rawDesc.replace(/\s+/g, ' ').trim();
  }
  return result;
}

const ALLOWED_DISPLAY_URL_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);

/**
 * Redact embedded credentials (userinfo, query parameter values, and fragments) from MCP endpoint URLs before display/export.
 * Any malformed or unsupported URL-like string is replaced with `(redacted URL)` rather than returned verbatim.
 */
export function sanitizeDisplayUrl(raw) {
  if (!raw || typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  const looksLikeUrlOrSensitive =
    /:\/\//.test(trimmed) || trimmed.includes('?') || trimmed.includes('@') || trimmed.includes('#');
  if (!looksLikeUrlOrSensitive) return trimmed;
  if (/\s/.test(trimmed)) return '(redacted URL)';
  try {
    const u = new URL(trimmed);
    if (!ALLOWED_DISPLAY_URL_PROTOCOLS.has(u.protocol.toLowerCase())) {
      return '(redacted URL)';
    }
    if (u.username || u.password) {
      u.username = 'REDACTED';
      u.password = '';
    }
    if (u.search) {
      const rawParts = u.search.slice(1).split('&').filter(Boolean);
      const redactedParts = rawParts.map((part) => {
        const eqIdx = part.indexOf('=');
        return eqIdx > 0 ? `${part.slice(0, eqIdx)}=REDACTED` : 'REDACTED';
      });
      u.search = redactedParts.length > 0 ? `?${redactedParts.join('&')}` : '';
    } else {
      u.search = '';
    }
    if (u.hash) {
      u.hash = '';
    }
    return u.toString();
  } catch {
    return '(redacted URL)';
  }
}

/**
 * Extract MCP server entries from a parsed JSON config object safely (resilient to malformed `command`/`command[0]`).
 */
export function extractJsonMcpServers(obj, sourceLabel, filePath, opts = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  const root = obj.mcpServers || obj.mcp_servers || obj.mcp || null;
  if (!root || typeof root !== 'object' || Array.isArray(root)) return [];
  const pathResolver = opts.pathResolver || createPathCommandResolver(opts);
  const homeDir = opts.homeDir || HOME;
  const winExts = IS_WIN ? getWinPathExts(opts.pathExt) : null;
  const out = [];

  for (const [name, cfg] of Object.entries(root)) {
    if (typeof name !== 'string' || !name.trim()) continue;
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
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
    out.push(
      buildMcpEntry({
        name: name.trim(),
        source: sourceLabel,
        harnessId: opts.harnessId || null,
        configPath: filePath,
        rawCommand: cfg.command,
        rawUrl: url,
        rawTransport: cfg.type ?? cfg.transport,
        pathResolver: serverPathResolver,
        homeDir,
        winExts,
      })
    );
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
export function groupMcpServers(mcps = [], installedHarnesses = []) {
  const installedIds = normalizeInstalledMcpHarnesses(installedHarnesses);
  const byCanonical = new Map();

  for (const entry of Array.isArray(mcps) ? mcps : []) {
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
    const statuses = new Set();
    let brokenCount = 0;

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
      const isBroken = Boolean(e.broken || e.commandMissing || e.urlMissing || e.status === 'broken');
      if (isBroken) brokenCount++;
      statuses.add(isBroken ? 'broken' : e.status || 'ok');
    }

    const transportMismatch = transports.length > 1;
    const statusMismatch = statuses.size > 1;
    const hasIssues = brokenCount > 0 || transportMismatch || statusMismatch;
    const status = brokenCount > 0 ? 'broken' : transportMismatch || statusMismatch ? 'mismatch' : 'ok';
    const transport = transportMismatch ? 'mixed' : transports[0] || 'stdio';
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
 * Scan global and workspace-level agent rules/instructions files (read-only metadata; never reads secret/auth files).
 */
export function scanRulesFiles({ homeDir, cwd } = {}) {
  const home = homeDir || HOME;
  const workDir = cwd !== undefined ? cwd : process.cwd();
  const hermesLocalAppData = !homeDir && IS_WIN ? path.join(LOCAL_APPDATA, 'hermes') : null;

  const candidates = [
    {
      id: 'rule-global-claude',
      fileName: 'CLAUDE.md',
      path: path.join(home, '.claude', 'CLAUDE.md'),
      harness: 'Claude Code',
      harnessId: 'claude',
      scope: 'global',
    },
    {
      id: 'rule-global-codex',
      fileName: 'AGENTS.md',
      path: path.join(home, '.codex', 'AGENTS.md'),
      harness: 'Codex',
      harnessId: 'codex',
      scope: 'global',
    },
    {
      id: 'rule-global-agents',
      fileName: 'AGENTS.md',
      path: path.join(home, '.agents', 'AGENTS.md'),
      harness: 'Shared Agents',
      harnessId: 'agents',
      scope: 'global',
    },
    {
      id: 'rule-global-gemini',
      fileName: 'GEMINI.md',
      path: path.join(home, '.gemini', 'GEMINI.md'),
      harness: 'Gemini / Antigravity',
      harnessId: 'gemini',
      scope: 'global',
    },
    {
      id: 'rule-global-opencode',
      fileName: 'AGENTS.md',
      path: path.join(home, '.config', 'opencode', 'AGENTS.md'),
      harness: 'OpenCode',
      harnessId: 'opencode',
      scope: 'global',
    },
  ];

  const hermesRoots = [path.join(home, '.hermes')];
  if (hermesLocalAppData && normalizeFsPath(hermesLocalAppData) !== normalizeFsPath(hermesRoots[0])) {
    hermesRoots.push(hermesLocalAppData);
  }
  for (let idx = 0; idx < hermesRoots.length; idx++) {
    const hRoot = hermesRoots[idx];
    const suffix = idx === 0 ? '' : '-local';
    for (const file of ['SOUL.md', 'MEMORY.md', 'USER.md']) {
      candidates.push({
        id: `rule-global-hermes-${file.replace(/\.md$/i, '').toLowerCase()}${suffix}`,
        fileName: file,
        path: path.join(hRoot, file),
        harness: 'Hermes Agent',
        harnessId: 'hermes',
        scope: 'global',
      });
    }
    const memDir = path.join(hRoot, 'memories');
    for (const file of ['SOUL.md', 'MEMORY.md', 'USER.md']) {
      candidates.push({
        id: `rule-global-hermes-memories-${file.replace(/\.md$/i, '').toLowerCase()}${suffix}`,
        fileName: file,
        path: path.join(memDir, file),
        harness: 'Hermes Agent',
        harnessId: 'hermes',
        scope: 'global',
      });
    }
  }

  if (typeof workDir === 'string' && workDir.trim()) {
    candidates.push(
      {
        id: 'rule-workspace-agents',
        fileName: 'AGENTS.md',
        path: path.join(workDir, 'AGENTS.md'),
        harness: 'Shared Agents',
        harnessId: 'agents',
        scope: 'workspace',
      },
      {
        id: 'rule-workspace-claude',
        fileName: 'CLAUDE.md',
        path: path.join(workDir, 'CLAUDE.md'),
        harness: 'Claude Code',
        harnessId: 'claude',
        scope: 'workspace',
      },
      {
        id: 'rule-workspace-gemini',
        fileName: 'GEMINI.md',
        path: path.join(workDir, 'GEMINI.md'),
        harness: 'Gemini / Antigravity',
        harnessId: 'gemini',
        scope: 'workspace',
      }
    );
  }

  const seenPaths = new Set();
  const rules = [];
  for (const cand of candidates) {
    const norm = normalizeFsPath(cand.path);
    if (seenPaths.has(norm)) continue;
    const st = statSafe(cand.path);
    if (!st || !st.isFile()) continue;
    seenPaths.add(norm);
    rules.push({
      id: cand.id,
      fileName: cand.fileName,
      path: cand.path,
      harness: cand.harness,
      harnessId: cand.harnessId,
      scope: cand.scope,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      modifiedAt: new Date(st.mtimeMs).toISOString(),
    });
  }

  return rules;
}

/**
 * Scan harness configs/auth status (no secrets printed), MCP servers across tools, rules files, LSPs, and installed skills.
 */
export function scanEcosystem(opts = {}) {
  const home = opts.homeDir || HOME;
  const appData = opts.appDataDir || (opts.homeDir ? path.join(home, 'AppData', 'Roaming') : APPDATA);
  const localAppData = opts.localAppDataDir || (opts.homeDir ? path.join(home, 'AppData', 'Local') : LOCAL_APPDATA);
  const hermesHome = IS_WIN ? path.join(localAppData, 'hermes') : path.join(home, '.hermes');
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
        { path: path.join(home, '.codex', 'config.toml'), label: 'Config (config.toml)', isAuth: false },
        { path: path.join(home, '.codex', 'auth.json'), label: 'Auth (auth.json)', isAuth: true },
      ],
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      entries: [
        { path: path.join(home, '.config', 'opencode', 'opencode.json'), label: 'Config (opencode.json)', isAuth: false },
        { path: path.join(home, '.local', 'share', 'opencode', 'auth.json'), label: 'Auth (auth.json)', isAuth: true },
      ],
    },
    {
      id: 'agy',
      name: 'Antigravity',
      entries: [
        { path: path.join(home, '.gemini', 'antigravity-cli'), label: 'Antigravity CLI Dir', isAuth: false },
        { path: path.join(home, '.gemini', 'antigravity'), label: 'Antigravity Dir', isAuth: false },
        { path: path.join(home, '.gemini', 'antigravity', 'mcp_config.json'), label: 'MCP Config (mcp_config.json)', isAuth: false },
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
        { path: path.join(home, '.cursor', 'auth.json'), label: 'Auth (auth.json)', isAuth: true },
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
      const st = statSafe(entry.path);
      const exists = Boolean(st);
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
    ...claudeDesktopFiles.map((file) => ({
      label: 'Claude Desktop',
      harnessId: 'claude-desktop',
      file,
    })),
    { label: 'OpenCode', harnessId: 'opencode', file: path.join(home, '.config', 'opencode', 'opencode.json') },
    { label: 'Gemini CLI', harnessId: 'gemini', file: path.join(home, '.gemini', 'settings.json') },
    { label: 'Antigravity', harnessId: 'agy', file: path.join(home, '.gemini', 'antigravity', 'mcp_config.json') },
    { label: 'Cursor', harnessId: 'cursor', file: path.join(home, '.cursor', 'mcp.json') },
  ];

  for (const src of jsonMcpSources) {
    const obj = readJsonSafe(src.file);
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
  const codexToml = path.join(home, '.codex', 'config.toml');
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
            pathResolver,
            homeDir: home,
            winExts,
          })
        );
      }
    }
  } catch {}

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
            pathResolver,
            homeDir: home,
            winExts,
          })
        );
      }
    }
  } catch {}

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
    if (MCP_CAPABLE_HARNESS_SET.has(src.harnessId) && statSafe(src.file)?.isFile()) {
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

  // 3. Skills Inventory across ~/.agents, ~/.claude, ~/.gemini/antigravity, hermes
  // Merge by skill name (as well as realpath) so duplicate copies across ~/.agents & ~/.claude
  // appear once with all scopes and paths listed cleanly.
  const skillRoots = [
    { scope: 'Universal (~/.agents)', dir: path.join(home, '.agents', 'skills') },
    { scope: 'Claude (~/.claude)', dir: path.join(home, '.claude', 'skills') },
    { scope: 'Antigravity', dir: path.join(home, '.gemini', 'antigravity', 'skills') },
    { scope: 'Hermes', dir: path.join(hermesHome, 'skills') },
  ];

  const skillByKey = new Map();
  for (const root of skillRoots) {
    try {
      if (!fs.existsSync(root.dir)) continue;
      for (const entry of fs.readdirSync(root.dir, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const skillDir = path.join(root.dir, entry.name);
        const skillFile = path.join(skillDir, 'SKILL.md');
        if (!fs.existsSync(skillFile)) continue;

        let meta = { name: entry.name, description: '' };
        try {
          meta = parseSkillFrontmatter(fs.readFileSync(skillFile, 'utf8'), entry.name);
        } catch {}

        const key = (meta.name || entry.name).toLowerCase();
        if (skillByKey.has(key)) {
          const existing = skillByKey.get(key);
          if (!existing.scopes.includes(root.scope)) existing.scopes.push(root.scope);
          if (!existing.paths.includes(skillFile)) existing.paths.push(skillFile);
          if (!existing.description && meta.description) existing.description = meta.description;
          continue;
        }

        skillByKey.set(key, {
          id: entry.name,
          name: meta.name,
          description: meta.description,
          path: skillFile,
          paths: [skillFile],
          dir: skillDir,
          scopes: [root.scope],
        });
      }
    } catch {}
  }

  const skills = [...skillByKey.values()].sort((a, b) => a.name.localeCompare(b.name));

  // 4. Language Servers (LSPs) across PATH, common tool bins (~/.cargo/bin, ~/go/bin, npm, etc.), and harness LSP configs
  const lsps = scanLsps({
    registry: opts.registry,
    pathEnv: opts.pathEnv,
    pathExt: opts.pathExt,
    opencodeConfigPath: opts.opencodeConfigPath || path.join(home, '.config', 'opencode', 'opencode.json'),
    homeDir: home,
  });

  // 5. Global & workspace agent rules/instructions files
  const rules = scanRulesFiles({ homeDir: opts.homeDir, cwd: opts.cwd });

  return { configs, mcpServers, mcpGroups, skills, lsps, rules };
}

function resolveConfiguredLspExecutable(cmdBin, dirs, homeDir = HOME, winExts = null) {
  const expanded = expandHomePath(cmdBin, homeDir);
  if (isAbsolutePathAnyPlatform(expanded) || expanded.includes('/') || expanded.includes('\\')) {
    const extsList = IS_WIN ? winExts || getWinPathExts() : [''];
    const lower = expanded.toLowerCase();
    const hasWinExt = IS_WIN && extsList.some((ext) => lower.endsWith(ext));
    // Match findExecutableInDirs() priority so Windows launchers (.exe/.cmd) beat extensionless POSIX npm shims.
    const exts = IS_WIN && !hasWinExt ? [...extsList, ''] : [''];
    for (const ext of exts) {
      const cand = expanded + ext;
      if (isExecutableFile(cand)) {
        return { path: cand, dir: path.dirname(cand) };
      }
    }
    return null;
  }
  return findExecutableInDirs(expanded, dirs, winExts);
}

function canonicalFilePath(filePath) {
  try {
    const real = fs.realpathSync(filePath);
    return IS_WIN ? real.toLowerCase() : real;
  } catch {
    return normalizeFsPath(filePath);
  }
}

/**
 * Detect installed & harness-configured Language Servers (LSPs) across PATH, tool bins, and agent configs.
 */
export function scanLsps(opts = {}) {
  const home = opts.homeDir || HOME;
  const registry = opts.registry || getActiveRegistry();
  const pathDirs = parsePathEnvDirs(opts.pathEnv);
  const pathDirSet = new Set(pathDirs.map((d) => normalizeFsPath(d)));
  const winExts = IS_WIN ? getWinPathExts(opts.pathExt) : null;

  const extraDirs = IS_WIN
    ? [
        path.join(home, '.local', 'bin'),
        path.join(home, '.cargo', 'bin'),
        path.join(home, 'go', 'bin'),
        path.join(APPDATA, 'npm'),
        path.join(home, '.bun', 'bin'),
        path.join(home, 'scoop', 'shims'),
      ]
    : [
        path.join(home, '.local', 'bin'),
        path.join(home, '.cargo', 'bin'),
        path.join(home, 'go', 'bin'),
        path.join(home, '.bun', 'bin'),
        path.join(home, '.npm-global', 'bin'),
        '/usr/local/bin',
        '/usr/bin',
      ];

  const allDirs = [...pathDirs, ...extraDirs];
  const foundByKey = new Map();
  const foundByRegistryPath = new Map();
  const claimedRegistryRecords = new Set();

  for (const spec of registry.lsps || []) {
    if (!spec.checkCmd) continue;
    const hit = findExecutableInDirs(spec.checkCmd, allDirs, winExts);
    if (!hit) continue;
    const inPath = pathDirSet.has(normalizeFsPath(hit.dir));
    const rec = {
      id: spec.id,
      name: spec.name,
      command: spec.checkCmd,
      language: spec.language || spec.category || 'LSP',
      source: inPath ? 'on PATH' : `off PATH (${path.basename(hit.dir)})`,
      inPath,
      path: hit.path,
      configPath: null,
      configKey: null,
      broken: false,
      workspaceRelative: false,
      status: 'ok',
      configuredIn: [],
    };
    const regCmdBase = path.basename(spec.checkCmd).replace(/\.exe$/i, '').toLowerCase();
    foundByKey.set(spec.checkCmd.toLowerCase(), rec);
    foundByRegistryPath.set(`${canonicalFilePath(hit.path)}\0${regCmdBase}`, rec);
  }

  // Also inspect explicit LSP blocks in OpenCode (opencode.json `"lsp": {...}`)
  const opencodeCfgPath = opts.opencodeConfigPath || path.join(home, '.config', 'opencode', 'opencode.json');
  const opencodeObj = readJsonSafe(opencodeCfgPath);
  if (opencodeObj?.lsp && typeof opencodeObj.lsp === 'object') {
    for (const [lang, cfg] of Object.entries(opencodeObj.lsp)) {
      if (!cfg || typeof cfg !== 'object' || cfg.disabled === true) continue;
      const isArrayCmd = Array.isArray(cfg.command);
      const rawBin = isArrayCmd ? cfg.command[0] : cfg.command;
      if (typeof rawBin !== 'string' || rawBin.trim().length === 0) continue;
      const cmdBin = rawBin.trim();
      const cfgArgs = isArrayCmd ? cfg.command.slice(1).filter((a) => typeof a === 'string') : [];
      const hasCustomSettings = Boolean(
        (cfg.environment && typeof cfg.environment === 'object' && Object.keys(cfg.environment).length > 0) ||
          (cfg.env && typeof cfg.env === 'object' && Object.keys(cfg.env).length > 0) ||
          (cfg.initialization && typeof cfg.initialization === 'object' && Object.keys(cfg.initialization).length > 0)
      );

      // Workspace-relative commands (e.g. `./node_modules/.bin/...`, `../...`, `.venv/bin/...`)
      // must NOT probe process.cwd() or be falsely marked broken; still redact if inline flags are present.
      const unparsedCandidate = isUnparsedCommandString(cmdBin, isArrayCmd);
      if (!unparsedCandidate && isWorkspaceRelativePath(cmdBin)) {
        const safeBaseCmd = path.basename(cmdBin).replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
        foundByKey.set(`cfg:opencode:${lang}`, {
          id: `lsp-cfg-opencode-${lang}`,
          name: safeBaseCmd ? `${lang} LSP (${safeBaseCmd})` : `${lang} LSP`,
          command: cmdBin,
          language: lang,
          source: 'OpenCode (workspace-relative)',
          inPath: false,
          path: null,
          configPath: opencodeCfgPath,
          configKey: lang,
          workspaceRelative: true,
          unparsedCommand: false,
          broken: false,
          status: 'workspace-relative',
          configuredIn: ['OpenCode'],
        });
        continue;
      }

      // Resolve the configured executable first BEFORE merging by resolved path
      // so a broken explicit path (e.g. /bad/gopls) is never masked by another binary on PATH.
      const hit = resolveConfiguredLspExecutable(cmdBin, allDirs, home, winExts);
      // Redact unresolved string-form commands with spaces or array element 0 containing inline flags
      // (both `--flag=value` and space-separated `--flag value`), while preserving valid paths with spaces.
      const unparsedStringCmd = !hit && unparsedCandidate;
      const safeBaseCmd = unparsedStringCmd
        ? null
        : path.basename(cmdBin).replace(/\.exe$/i, '').toLowerCase();

      if (hit) {
        const resolvedBase = canonicalFilePath(hit.path);
        const regLookupKey = `${resolvedBase}\0${safeBaseCmd}`;
        const isStandaloneLspArgs = cfgArgs.every((a) => /^(?:--?(?:stdio|lsp|language-server|server)|server|lsp)$/i.test(a));
        // Only merge into a PATH-discovered registry record when it has standalone LSP args,
        // no custom env/initialization overrides, and has not already been claimed by another OpenCode block.
        const regMatch = !hasCustomSettings && isStandaloneLspArgs ? foundByRegistryPath.get(regLookupKey) : null;
        if (regMatch && !claimedRegistryRecords.has(regMatch)) {
          claimedRegistryRecords.add(regMatch);
          if (!regMatch.configuredIn.includes('OpenCode')) {
            regMatch.configuredIn.push('OpenCode');
          }
          if (!regMatch.configPath) {
            regMatch.configPath = opencodeCfgPath;
          }
          regMatch.configKey = lang;
          continue;
        }
        // Keep each OpenCode server block distinct by its own config key (preserving separate env/init/args configs).
        const rec = {
          id: `lsp-cfg-opencode-${lang}`,
          name: `${lang} LSP (${safeBaseCmd})`,
          command: cmdBin,
          language: lang,
          source: 'OpenCode config',
          inPath: pathDirSet.has(normalizeFsPath(hit.dir)),
          path: hit.path,
          configPath: opencodeCfgPath,
          configKey: lang,
          workspaceRelative: false,
          broken: false,
          status: 'ok',
          configuredIn: ['OpenCode'],
        };
        foundByKey.set(`cfg:opencode:${lang}`, rec);
      } else {
        // For unresolved commands containing inline flags/args, omit the raw string
        // from command & name so inline tokens/credentials can never appear in CLI or TUI output.
        foundByKey.set(`cfg:opencode:${lang}`, {
          id: `lsp-cfg-opencode-${lang}`,
          name: safeBaseCmd ? `${lang} LSP (${safeBaseCmd})` : `${lang} LSP`,
          command: unparsedStringCmd ? '(unparsed command)' : cmdBin,
          language: lang,
          source: 'OpenCode (missing bin)',
          inPath: false,
          path: opencodeCfgPath,
          configPath: opencodeCfgPath,
          configKey: lang,
          workspaceRelative: false,
          unparsedCommand: unparsedStringCmd,
          broken: true,
          status: 'broken',
          configuredIn: ['OpenCode'],
        });
      }
    }
  }

  return [...foundByKey.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function formatPreviewBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Returns true if a file path or explicit metadata marks a protected auth/credential file
 * whose raw contents must never be displayed in previews.
 */
export function isProtectedAuthFile(filePath, explicitIsAuth = false) {
  if (explicitIsAuth === true) return true;
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const base = path.basename(filePath.trim()).toLowerCase();
  if (!base) return false;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (base === '.netrc' || base === '.npmrc' || base === '.pypirc') return true;
  if (/\.(?:pem|key|p12|pfx)$/i.test(base)) return true;
  if (
    /(?:^|[\W_])(?:auth|oauth|cred(?:ential)?s?|tokens?|secrets?|api[-_]?keys?|private[-_]?keys?|passwd|password)(?:$|[\W_])/i.test(
      base
    )
  ) {
    return true;
  }
  if (/(?:^|[\W_])keys?(?:\.(?:json|jsonc|yaml|yml|toml|ini|conf|cfg|txt|env))?$/i.test(base)) {
    return true;
  }
  return false;
}

function isAuthEcosystemItem(item, targetPath) {
  if (item?.isAuth === true || item?.file?.isAuth === true) return true;
  const normTarget = targetPath ? normalizeFsPath(targetPath) : null;
  if (item?.config) {
    if (
      item.config.primaryIsAuth === true &&
      (!normTarget || (item.config.primaryPath && normalizeFsPath(item.config.primaryPath) === normTarget))
    ) {
      return true;
    }
    if (normTarget && Array.isArray(item.config.configFiles)) {
      if (item.config.configFiles.some((f) => f?.isAuth === true && f.path && normalizeFsPath(f.path) === normTarget)) {
        return true;
      }
    }
  }
  return isProtectedAuthFile(targetPath, false);
}

function extractTomlTopSummary(text) {
  const sections = [];
  const topKeys = [];
  const seenSec = new Set();
  const seenKeys = new Set();
  let inSection = false;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const secM = line.match(/^\[\[?\s*([^\]\r\n]+?)\s*\]\]?$/);
    if (secM) {
      inSection = true;
      const body = secM[1].trim();
      const firstSegM = body.match(/^"([^"]+)"/) || body.match(/^'([^']+)'/) || body.match(/^([^.\s]+)/);
      const topSec = firstSegM ? firstSegM[1].trim() : '';
      if (topSec && !seenSec.has(topSec) && sections.length < 30) {
        seenSec.add(topSec);
        sections.push(topSec);
      }
      continue;
    }
    if (!inSection) {
      const keyM = line.match(/^["']?([A-Za-z0-9_-]+)["']?\s*=/);
      if (keyM && !seenKeys.has(keyM[1]) && topKeys.length < 30) {
        seenKeys.add(keyM[1]);
        topKeys.push(keyM[1]);
      }
    }
  }
  return { sections, topKeys };
}

function extractYamlTopSections(text) {
  const sections = [];
  const seen = new Set();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    if (!rawLine || /^\s/.test(rawLine)) continue;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') continue;
    const keyM = trimmed.match(/^["']?([A-Za-z0-9_.-]+)["']?\s*:/);
    if (keyM && !seen.has(keyM[1]) && sections.length < 30) {
      seen.add(keyM[1]);
      sections.push(keyM[1]);
    }
  }
  return sections;
}

function extractJsonAllowlistedSummary(text) {
  const parsed = JSON.parse(stripJsonComments(String(text || '')));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { sections: [], mcps: [] };
  }
  const sections = Object.keys(parsed).slice(0, 30);
  const root = parsed.mcpServers || parsed.mcp_servers || parsed.mcp || null;
  const mcps = [];
  if (root && typeof root === 'object' && !Array.isArray(root)) {
    for (const [name, cfg] of Object.entries(root)) {
      if (typeof name !== 'string' || !name.trim()) continue;
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      const url = extractUrlString(cfg);
      const rawT = cfg.type ?? cfg.transport;
      const transport = normalizeTransport(rawT || (url ? 'http' : 'stdio'));
      mcps.push({ name: name.trim(), transport });
    }
  }
  return { sections, mcps };
}

/**
 * Build a safe preview payload for an ecosystem item (LSP, auth file, TOML/YAML/JSON config, directory, skill, or rule).
 * Auth/credential files always return metadata-only redacted output, and TOML/YAML/JSON configs always return
 * a strictly allowlisted summary (never dumping raw header, env, or token values).
 */
export function previewEcosystemItem(item) {
  if (item?.kind === 'lsp') {
    const l = item.lsp || item;
    const cfgPath = l?.configPath;
    if (!cfgPath || !fs.existsSync(cfgPath)) {
      return {
        ok: false,
        protected: false,
        kind: 'lsp',
        notice: {
          level: 'info',
          text: `${item?.name || l?.name || 'LSP'} is an LSP binary — press Enter to copy path or open its folder.`,
        },
        lines: [],
      };
    }
    const isWsRel = Boolean(l.workspaceRelative || l.status === 'workspace-relative');
    const statusText = l.broken
      ? 'Missing executable'
      : isWsRel
        ? `workspace-relative (configured in ${cfgPath})`
        : l.inPath
          ? 'Installed (on PATH)'
          : 'Installed (off PATH)';
    const binaryPathText = l.broken ? '(not found)' : isWsRel ? '(workspace-relative)' : l.path || '—';
    const lines = [
      `Server:       ${l.unparsedCommand ? `${l.configKey || l.language || 'LSP'} LSP` : l.name}`,
      `Language:     ${l.language || '—'}`,
      ...(l.configKey ? [`Config Key:   ${l.configKey}`] : []),
      `Executable:   ${l.unparsedCommand ? '(unparsed command string — omitted)' : l.command || '—'}`,
      `Status:       ${statusText}`,
      `Binary Path:  ${binaryPathText}`,
      `Config File:  ${cfgPath}`,
      `Configured:   ${(l.configuredIn || []).join(', ') || 'OpenCode'}`,
    ];
    try {
      const parsed = readJsonSafe(cfgPath);
      const langKey = l.configKey || (l.language || '').split(',')[0].trim();
      const block = parsed?.lsp && typeof parsed.lsp === 'object' ? parsed.lsp[langKey] : null;
      if (block && typeof block === 'object') {
        lines.push('', 'Allowlisted Config Metadata (args & env values omitted):');
        if (Array.isArray(block.extensions)) {
          const exts = block.extensions.filter((e) => typeof e === 'string').slice(0, 20);
          if (exts.length) lines.push(`  extensions:  ${exts.join(', ')}`);
        }
        if (typeof block.disabled === 'boolean') {
          lines.push(`  disabled:    ${block.disabled}`);
        }
        const envObj =
          block.environment && typeof block.environment === 'object'
            ? block.environment
            : block.env && typeof block.env === 'object'
              ? block.env
              : null;
        if (envObj) {
          const envKeys = Object.keys(envObj).slice(0, 20);
          if (envKeys.length) {
            lines.push(`  env keys:    ${envKeys.map((k) => `${k}=[REDACTED]`).join(', ')}`);
          }
        }
      }
    } catch {}
    return {
      ok: true,
      protected: false,
      kind: 'lsp',
      title: `${item?.name || l.name} · LSP config summary`,
      subtitle: 'safe metadata view',
      lines,
    };
  }

  const targetPath = item?.file?.path || item?.path || item?.config?.primaryPath || null;
  const lstat = targetPath ? lstatSafe(targetPath) : null;
  if (!targetPath || !lstat) {
    return {
      ok: false,
      protected: false,
      kind: item?.kind || 'file',
      notice: { level: 'warn', text: `File does not exist on disk: ${targetPath || 'none'}` },
      lines: [],
    };
  }

  const isSymlink = lstat.isSymbolicLink();
  let realPath = targetPath;
  try {
    realPath = fs.realpathSync(targetPath);
  } catch {
    return {
      ok: false,
      protected: false,
      kind: item?.kind || 'file',
      notice: {
        level: 'warn',
        text: isSymlink
          ? `Unable to resolve symlink target: ${targetPath}`
          : `Unable to resolve file path: ${targetPath}`,
      },
      lines: [],
    };
  }

  const st = statSafe(realPath);
  if (!st) {
    return {
      ok: false,
      protected: false,
      kind: item?.kind || 'file',
      notice: { level: 'warn', text: `Unable to stat file: ${targetPath}` },
      lines: [],
    };
  }

  const base = path.basename(targetPath);
  const realBase = path.basename(realPath);
  const label = item?.name || base;

  if (st.isDirectory()) {
    const entries = fs.readdirSync(realPath).slice(0, 60);
    return {
      ok: true,
      protected: false,
      kind: item?.kind || 'directory',
      title: `${label} · directory`,
      subtitle: `${entries.length} entries`,
      lines: [`Path: ${targetPath}`, '', ...entries.map((e) => `  • ${e}`)],
    };
  }

  // Always check explicit auth flags AND protected credential/auth filenames on both link path and resolved realpath
  const isProtected =
    isAuthEcosystemItem(item, targetPath) ||
    isAuthEcosystemItem(item, realPath) ||
    isProtectedAuthFile(realPath, false);
  if (isProtected) {
    let topKeys = [];
    try {
      if (base.toLowerCase().endsWith('.json') || realBase.toLowerCase().endsWith('.json')) {
        const parsed = readJsonSafe(realPath);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          topKeys = Object.keys(parsed).slice(0, 30);
        }
      }
    } catch {}
    return {
      ok: true,
      protected: true,
      kind: item?.kind || 'config',
      title: `${label} · ${base} (protected)`,
      subtitle: 'credentials hidden',
      lines: [
        `Path:     ${targetPath}`,
        `Size:     ${formatPreviewBytes(st.size)}`,
        `Modified: ${new Date(st.mtimeMs).toISOString()}`,
        '',
        'This file stores authentication credentials. Raw contents are intentionally suppressed.',
        ...(topKeys.length ? ['', 'Top-level keys present:', ...topKeys.map((k) => `  • ${k}: [REDACTED]`)] : []),
      ],
    };
  }

  const ext = path.extname(base).toLowerCase();
  const realExt = path.extname(realBase).toLowerCase();
  const structuredExts = new Set(['.toml', '.yaml', '.yml', '.json', '.jsonc']);
  const isStructuredConfig =
    structuredExts.has(ext) ||
    structuredExts.has(realExt) ||
    item?.kind === 'config' ||
    item?.kind === 'mcp';

  // Never dump raw TOML, YAML, JSON, or config files verbatim — render strict allowlisted metadata only
  if (isStructuredConfig) {
    const effectiveExt = structuredExts.has(realExt) ? realExt : ext;
    const raw = fs.readFileSync(realPath, 'utf8');
    const formatLabel =
      effectiveExt === '.toml'
        ? 'TOML'
        : effectiveExt === '.yaml' || effectiveExt === '.yml'
          ? 'YAML'
          : effectiveExt === '.json' || effectiveExt === '.jsonc'
            ? 'JSON'
            : 'Config';
    const lines = [
      `Path:     ${targetPath}`,
      `Size:     ${formatPreviewBytes(st.size)}`,
      `Modified: ${new Date(st.mtimeMs).toISOString()}`,
      `Format:   ${formatLabel}`,
      '',
      'Allowlisted Config Summary (raw values, headers, env & tokens omitted):',
    ];

    if (effectiveExt === '.toml') {
      const { sections, topKeys } = extractTomlTopSummary(raw);
      const mcps = parseTomlMcpServers(raw);
      if (topKeys.length) lines.push(`Top-level keys: ${topKeys.join(', ')}`);
      if (sections.length) lines.push(`Sections:       ${sections.join(', ')}`);
      if (mcps.length) {
        lines.push('', 'MCP servers:');
        for (const s of mcps) {
          lines.push(`  • ${s.name} (${normalizeTransport(s.transport)})`);
        }
      } else {
        lines.push('MCP servers:    none detected');
      }
    } else if (effectiveExt === '.yaml' || effectiveExt === '.yml') {
      const sections = extractYamlTopSections(raw);
      const mcps = parseYamlMcpServers(raw);
      if (sections.length) lines.push(`Sections:       ${sections.join(', ')}`);
      if (mcps.length) {
        lines.push('', 'MCP servers:');
        for (const s of mcps) {
          lines.push(`  • ${s.name} (${normalizeTransport(s.transport)})`);
        }
      } else {
        lines.push('MCP servers:    none detected');
      }
    } else if (effectiveExt === '.json' || effectiveExt === '.jsonc') {
      try {
        const { sections, mcps } = extractJsonAllowlistedSummary(raw);
        if (sections.length) lines.push(`Sections:       ${sections.join(', ')}`);
        if (mcps.length) {
          lines.push('', 'MCP servers:');
          for (const s of mcps) {
            lines.push(`  • ${s.name} (${s.transport})`);
          }
        } else {
          lines.push('MCP servers:    none detected');
        }
      } catch {
        lines.push('Summary:        unable to parse JSON structure (raw text omitted)');
      }
    } else {
      lines.push('Summary:        raw config contents intentionally omitted');
    }

    return {
      ok: true,
      protected: false,
      kind: item?.kind || 'config',
      title: `${label} · ${base}`,
      subtitle: 'safe config summary',
      lines,
    };
  }

  const raw = fs.readFileSync(realPath, 'utf8');
  return {
    ok: true,
    protected: false,
    kind: item?.kind || 'file',
    title: `${label} · ${base}`,
    subtitle: item?.kind || 'file',
    lines: raw.split(/\r?\n/).slice(0, 400),
  };
}

// Static only. Keep config contents, executable paths, endpoints, arguments and environment
// out of the report. Resolve paths with the same local/UNC policy as the ecosystem scanner.
import path from 'node:path';
import { parseJsoncSafe } from './jsonc.js';
import { canonicalizeMcpName, extractUrlString, isRemoteTransport, parseTomlMcpServers, parseYamlMcpServers } from './ecosystem/mcp.js';
import { resolveHarnessMcpPaths } from './ecosystem/mcp-paths.js';
import { resolveHermesHome } from './ecosystem/hooks-hermes.js';
import {
  expandHomePath, isRemoteOrWslUncPath, parseTomlStringArray, stripYamlScalar,
  getWinPathExts, isExecutableFile,
  readEcosystemFileBoundedSafe, resolveLocalPathSafe,
} from './ecosystem/shared.js';
import { nativePathEntry } from './inventory-cache.js';
import { IS_WSL } from './platform.js';
import { counts } from './mcp-diagnostics.js';

/** @param {string} home @param {Record<string, any>} env */
function sources(home, env) {
  const { codexConfig, opencodeDir } = resolveHarnessMcpPaths({ home, env });
  const opencodeConfig = path.join(opencodeDir, 'opencode.json');
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const desktop = process.platform === 'win32' ? env.APPDATA || path.join(home, 'AppData', 'Roaming')
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : path.join(home, '.config');
  return [
    ['claude', path.join(home, '.claude.json')],
    ['claude', path.join(home, '.claude', 'settings.json')],
    ['claude-desktop', path.join(desktop, 'Claude', 'claude_desktop_config.json')],
    ['codex', codexConfig],
    ['opencode', opencodeConfig], ['opencode', opencodeConfig + 'c'],
    ['cursor', path.join(home, '.cursor', 'mcp.json')],
    ['gemini', path.join(home, '.gemini', 'settings.json')],
    ['agy', path.join(home, '.gemini', 'antigravity', 'mcp_config.json')],
    ['agy', path.join(home, '.gemini', 'config', 'mcp_config.json')],
    ['hermes', path.join(resolveHermesHome({ home, localAppData, env }), 'config.yaml')],
  ];
}

/** Read the script argument in the matching Codex table, including multiline arrays.
 * @param {string} text
 */
function tomlArgs(text) {
  const lines = text.split(/\r?\n/);
  const args = new Map();
  let name;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('[')) name = parseTomlMcpServers(line)[0]?.name;
    if (!name || !/^args\s*=\s*\[/.test(line)) continue;
    const parsed = parseTomlStringArray(lines, i, line.indexOf('[') + 1);
    if (parsed.ok) args.set(name, parsed.items);
    i = parsed.endLineIdx;
  }
  return args;
}

// Hermes accepts both flow lists and indented sequences. Match only direct args
// under a server, never an unrelated nested value such as env.args.
function yamlArgs(text) {
  const args = new Map();
  let block = -1, server = -1, prop = -1, name, list = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    if (indent <= block) block = -1;
    if (block < 0) {
      if (/^mcp_servers\s*:$/.test(line)) { block = indent; server = -1; }
      continue;
    }
    if (server < 0 || indent === server) {
      name = stripYamlScalar(line.slice(0, -1));
      server = indent;
      prop = -1;
      list = false;
    } else if (name && list && indent >= prop && line.startsWith('- ')) {
      args.get(name).push(stripYamlScalar(line.slice(2)));
    } else if (prop < 0 || indent <= prop) {
      prop = indent;
      const match = /^args\s*:\s*(.*)$/.exec(line);
      list = Boolean(match && !match[1]);
      if (match) {
        const flow = match[1];
        args.set(name, flow.startsWith('[') && flow.endsWith(']')
          ? flow.slice(1, -1).split(',').map(stripYamlScalar) : []);
      }
    }
  }
  return args;
}

/** @param {string} text @param {string} dialect */
function entries(text, dialect) {
  if (dialect === 'toml' || dialect === 'yaml') {
    const toml = dialect === 'toml';
    const args = toml ? tomlArgs(text) : yamlArgs(text);
    const servers = toml ? parseTomlMcpServers(text) : parseYamlMcpServers(text);
    return servers.map(s => [s.name, { ...s, args: args.get(s.name) }]);
  }
  const obj = parseJsoncSafe(text);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const root = obj.mcpServers ?? obj.mcp_servers ?? obj.mcp?.servers ?? obj.mcp ?? obj.servers ?? {};
  if (!root || typeof root !== 'object' || Array.isArray(root)) return null;
  const rows = Object.entries(root).map(([name, cfg]) => [name, cfg, null, null]);
  for (const [dir, project] of Object.entries(obj.projects || {})) {
    for (const [name, cfg] of Object.entries(project?.mcpServers || project?.mcp_servers || {})) {
      rows.push([name, cfg, dir, project.disabledMcpjsonServers]);
    }
  }
  return rows;
}

// POSIX resolves each parent component after traversing directories and links.
// Win32 collapses parent components first for ordinary paths.
function appendCandidate(dir, relative) {
  if (process.platform === 'win32') return path.join(dir, relative);
  return dir.endsWith('/') ? dir + relative : dir + '/' + relative;
}

function expandCandidate(value, home) {
  if (process.platform === 'win32') return expandHomePath(value, home);
  return value.startsWith('~/') ? appendCandidate(home, value.slice(2)) : value;
}

/** Resolve a script or executable relative to a local project without normalizing UNC prefixes.
 * @param {string} value @param {string} home @param {string | null} project
 */
function resolveCandidate(value, home, project) {
  if (isRemoteOrWslUncPath(value)) return null;
  const expanded = expandCandidate(value, home);
  if (!project || path.isAbsolute(expanded)) return resolveLocalPathSafe(expanded);
  if (isRemoteOrWslUncPath(project)) return null;
  const base = resolveLocalPathSafe(expandCandidate(project, home));
  if (!base.isDirectory || !base.path) return null;
  return resolveLocalPathSafe(appendCandidate(base.path, expanded));
}

/** Filter raw entries BEFORE WSL path normalization. Never stat an unresolved candidate.
 * @param {string} raw @param {string} home @param {string} [pathExt] @param {boolean} [isWsl]
 */
export function localResolver(raw, home, pathExt, isWsl) {
  // Use normalized paths only for WSL exclusion. Distinct directory walks can
  // lead to the same lexical path even when one fails or traverses a symlink.
  const dirs = new Set();
  for (const entry of raw.split(path.delimiter)) {
    const dir = entry.trim().replace(/^"|"$/g, '');
    if (!dir || isRemoteOrWslUncPath(dir)) continue;
    const expanded = expandCandidate(dir, home);
    if (nativePathEntry(expanded, isWsl ?? IS_WSL)) dirs.add(expanded);
  }
  const extensions = process.platform === 'win32' ? getWinPathExts(pathExt).filter(ext => /^\.[a-z0-9]+$/i.test(ext)) : [];
  const cache = new Map();
  return (command, project) => {
    const explicit = /[\\/]/.test(command);
    if (!explicit && cache.has(command)) return cache.get(command);
    const suffixes = extensions.some(ext => command.toLowerCase().endsWith(ext)) ? [''] : [...extensions, ''];
    for (const dir of explicit ? [''] : dirs) {
      for (const suffix of suffixes) {
        const candidate = explicit ? command + suffix : appendCandidate(dir, command + suffix);
        const file = resolveCandidate(candidate, home, explicit ? project : null);
        if (!file || file.reason === 'remote-unc') {
          if (explicit) return null;
          continue;
        }
        if (file.ok && file.isFile && isExecutableFile(file.path)) {
          if (!explicit) cache.set(command, true);
          return true;
        }
      }
    }
    if (!explicit) cache.set(command, false);
    return false;
  };
}

/** @param {any} cfg @param {boolean} disabled @param {string} home @param {string | null} project
 * @param {ReturnType<typeof localResolver>} resolveCommand */
function checkPaths(cfg, disabled, home, project, resolveCommand) {
  const url = extractUrlString(cfg);
  const transport = cfg.type || cfg.transport || (url ? 'http' : 'stdio');
  const empty = { commandResolved: null, staleNode: false, staleHm: false };
  if (disabled) return { ...empty, status: 'disabled' };
  if (isRemoteTransport(transport)) return { ...empty, status: url ? 'ok' : 'broken' };
  const cmd = Array.isArray(cfg.command) ? cfg.command[0] : cfg.command;
  if (typeof cmd !== 'string' || !cmd.trim()) return { ...empty, status: 'broken' };
  const command = cmd.trim();
  const commandResolved = resolveCommand(command, project);
  if (commandResolved === null) return { ...empty, status: 'unprobed' };
  const args = Array.isArray(cfg.command) ? cfg.command.slice(1) : cfg.args;
  const node = /^node(?:\.exe)?$/i.test(path.win32.basename(command));
  const script = node && Array.isArray(args) && args.find(a => typeof a === 'string' && path.win32.basename(a) === 'hm.js');
  let staleHm = path.win32.basename(command) === 'hm.js' && !commandResolved;
  if (script) {
    const file = resolveCandidate(script, home, project);
    if (!file || file.reason === 'remote-unc') return { ...empty, commandResolved, status: 'unprobed' };
    staleHm = !file.isFile;
  }
  return { status: !commandResolved || staleHm ? 'broken' : 'ok', commandResolved, staleNode: node && !commandResolved, staleHm };
}

/** @param {{home?: string, env?: Record<string, any>}} [options] */
export function auditMcpRegistrations(options = {}) {
  const { home } = resolveHarnessMcpPaths(options);
  const env = options.env || (options.home ? {} : process.env);
  const pathResolver = localResolver(env.PATH || env.Path || '', home, env.PATHEXT);
  const registrations = [];
  const detected = new Set();
  const issues = [];
  const copies = new Map();
  const present = new Map();
  for (const [harnessId, file] of sources(home, env)) {
    const dialect = path.extname(file).slice(1);
    const dir = path.dirname(file);
    if (dir !== home && resolveLocalPathSafe(dir).isDirectory) detected.add(harnessId);
    const resolved = resolveLocalPathSafe(file);
    if (resolved.reason === 'not-found' || resolved.reason === 'broken-symlink') continue;
    const read = readEcosystemFileBoundedSafe(file);
    const rows = read.ok && !read.truncated ? entries(read.text, dialect) : null;
    if (!rows) {
      issues.push({ harnessId, dialect, status: 'unreadable-or-invalid' });
      continue;
    }
    detected.add(harnessId);
    for (const [name, cfg, dir, disabledMcpjsonServers] of rows) {
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg) || !name.trim()) {
        issues.push({ harnessId, dialect, status: 'invalid-entry' });
        continue;
      }
      const override = cfg.env || cfg.environment;
      const raw = override?.PATH || override?.Path;
      const resolver = typeof raw === 'string' && raw.trim() ? localResolver(raw, home, env.PATHEXT) : pathResolver;
      const disabled = cfg.disabled === true || cfg.enabled === false || (Array.isArray(disabledMcpjsonServers) &&
        disabledMcpjsonServers.some(n => typeof n === 'string' && n.trim().toLowerCase() === name.toLowerCase()));
      const key = canonicalizeMcpName(name);
      const copyKey = harnessId + ':' + key;
      copies.set(copyKey, (copies.get(copyKey) || 0) + 1);
      if (!present.has(key)) present.set(key, new Set());
      present.get(key).add(harnessId);
      registrations.push({ harnessId, name, dialect, scope: dir ? 'project' : 'global', disabled, ...checkPaths(cfg, disabled, home, dir, resolver) });
    }
  }
  for (const row of registrations) {
    const key = canonicalizeMcpName(row.name);
    row.duplicate = copies.get(row.harnessId + ':' + key) > 1;
    row.missingHarnesses = [...detected].filter(id => !present.get(key).has(id));
  }
  const n = registrations.length;
  return { ...counts(n, n, n), issues, registrations };
}

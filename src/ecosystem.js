import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { IS_WIN, normalizeFsPath } from './platform.js';
import { getActiveRegistry } from './registry.js';

const HOME = os.homedir();
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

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

/**
 * Lightweight parser for TOML `[mcp_servers.<name>]` sections (e.g. ~/.codex/config.toml).
 */
export function parseTomlMcpServers(text) {
  const servers = [];
  if (!text) return servers;
  let current = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sec = line.match(/^\[mcp_servers\.([^\].\s"]+)\]$/i) || line.match(/^\[mcp_servers\."([^"]+)"\]$/i);
    if (sec) {
      if (current) servers.push(current);
      current = { name: sec[1], command: null, url: null, transport: 'stdio' };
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
    const cmdM = line.match(/^command\s*=\s*["']([^"']+)["']/);
    if (cmdM) current.command = cmdM[1];
    const urlM = line.match(/^url\s*=\s*["']([^"']+)["']/);
    if (urlM) {
      current.url = urlM[1];
      current.transport = 'http';
    }
  }
  if (current) servers.push(current);
  return servers;
}

/**
 * Lightweight parser for YAML `mcp_servers:` blocks (e.g. hermes config.yaml).
 */
export function parseYamlMcpServers(text) {
  const servers = [];
  if (!text) return servers;
  const lines = text.split(/\r?\n/);
  let inBlock = false;
  let blockIndent = 0;
  let current = null;

  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.match(/^(\s*)/)[1].length;
    const trimmed = raw.trim();

    if (!inBlock) {
      if (/^mcp_servers\s*:\s*$/.test(trimmed)) {
        inBlock = true;
        blockIndent = indent;
      }
      continue;
    }

    if (indent <= blockIndent) {
      if (current) servers.push(current);
      current = null;
      inBlock = false;
      continue;
    }

    const nameMatch = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:\s*$/);
    if (nameMatch && indent === blockIndent + 2) {
      if (current) servers.push(current);
      current = { name: nameMatch[1], command: null, url: null, transport: 'stdio' };
      continue;
    }

    if (!current) continue;
    const cmdM = trimmed.match(/^command\s*:\s*["']?([^"'\s#]+)["']?/);
    if (cmdM) current.command = cmdM[1];
    const urlM = trimmed.match(/^url\s*:\s*["']?([^"'\s#]+)["']?/);
    if (urlM) {
      current.url = urlM[1];
      current.transport = 'http';
    }
  }
  if (current) servers.push(current);
  return servers;
}

/**
 * Parse YAML frontmatter (`name`, `description`) from a SKILL.md file.
 */
export function parseSkillFrontmatter(text, fallbackName = 'unknown') {
  const result = { name: fallbackName, description: '' };
  if (!text) return result;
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

/**
 * Redact embedded credentials (userinfo and query parameter values) from MCP endpoint URLs before display/export.
 */
export function sanitizeDisplayUrl(raw) {
  if (!raw || typeof raw !== 'string') return raw;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return raw;
  try {
    const u = new URL(raw);
    if (u.username || u.password) {
      u.username = 'REDACTED';
      u.password = '';
    }
    if (u.search) {
      const keys = [...u.searchParams.keys()];
      u.search = keys.length > 0 ? '?' + keys.map((k) => `${k}=REDACTED`).join('&') : '';
    }
    return u.toString();
  } catch {
    return raw.replace(/(\/\/)[^/@\s]+@/g, '$1REDACTED@').replace(/\?[^\s#]+/g, '?REDACTED');
  }
}

function extractJsonMcpServers(obj, sourceLabel, filePath) {
  if (!obj || typeof obj !== 'object') return [];
  const root = obj.mcpServers || obj.mcp_servers || obj.mcp || null;
  if (!root || typeof root !== 'object') return [];
  const out = [];
  for (const [name, cfg] of Object.entries(root)) {
    if (!cfg || typeof cfg !== 'object') continue;
    const command = Array.isArray(cfg.command) ? cfg.command[0] : cfg.command || null;
    const url = cfg.url || cfg.serverUrl || cfg.baseUrl || null;
    const transport = cfg.type || (url ? 'http' : 'stdio');
    const broken =
      command &&
      (path.isAbsolute(command) || command.includes('\\') || command.includes('/')) &&
      !fs.existsSync(command);
    out.push({
      name,
      source: sourceLabel,
      configPath: filePath,
      transport: String(transport),
      target: url ? sanitizeDisplayUrl(String(url)) : command || 'configured',
      broken: Boolean(broken),
    });
  }
  return out;
}

/**
 * Scan harness configs/auth status (no secrets printed), MCP servers across tools, and installed skills.
 */
export function scanEcosystem() {
  const hermesHome = IS_WIN ? path.join(LOCAL_APPDATA, 'hermes') : path.join(HOME, '.hermes');

  // 1. Harness Config & Auth readiness
  const configSpecs = [
    { id: 'claude', name: 'Claude Code', files: [path.join(HOME, '.claude.json'), path.join(HOME, '.claude', 'settings.json')] },
    { id: 'codex', name: 'OpenAI Codex', files: [path.join(HOME, '.codex', 'auth.json'), path.join(HOME, '.codex', 'config.toml')] },
    { id: 'opencode', name: 'OpenCode', files: [path.join(HOME, '.config', 'opencode', 'opencode.json'), path.join(HOME, '.local', 'share', 'opencode', 'auth.json')] },
    { id: 'agy', name: 'Antigravity', files: [path.join(HOME, '.gemini', 'antigravity-cli'), path.join(HOME, '.gemini', 'antigravity')] },
    { id: 'gemini', name: 'Gemini CLI', files: [path.join(HOME, '.gemini', 'settings.json'), path.join(HOME, '.gemini', 'oauth_creds.json')] },
    { id: 'hermes', name: 'Hermes Agent', files: [path.join(hermesHome, 'auth.json'), path.join(hermesHome, 'config.yaml')] },
    { id: 'pi', name: 'Pi Coding Agent', files: [path.join(HOME, '.pi', 'agent', 'settings.json'), path.join(HOME, '.pi', 'agent', 'auth.json')] },
    { id: 'cursor', name: 'Cursor', files: [path.join(HOME, '.cursor', 'mcp.json'), path.join(HOME, '.cursor', 'cli-config.json')] },
    { id: 'grok', name: 'Grok Build', files: [path.join(HOME, '.grok', 'auth.json'), path.join(HOME, '.grok', 'config.json')] },
    { id: 'herdr', name: 'Herdr', files: [path.join(HOME, '.herdr')] },
  ];

  const configs = configSpecs.map((spec) => {
    const found = spec.files.filter((f) => fs.existsSync(f));
    return {
      id: spec.id,
      name: spec.name,
      configured: found.length > 0,
      files: found,
      primaryPath: found[0] || spec.files[0],
    };
  });

  // 2. MCP Server Inventory across harnesses & desktop apps
  const mcpServers = [];
  const jsonMcpSources = [
    { label: 'Claude Code', file: path.join(HOME, '.claude.json') },
    { label: 'Claude Code', file: path.join(HOME, '.claude', 'settings.json') },
    {
      label: 'Claude Desktop',
      file: IS_WIN
        ? path.join(APPDATA, 'Claude', 'claude_desktop_config.json')
        : path.join(HOME, '.config', 'Claude', 'claude_desktop_config.json'),
    },
    { label: 'OpenCode', file: path.join(HOME, '.config', 'opencode', 'opencode.json') },
    { label: 'Gemini CLI', file: path.join(HOME, '.gemini', 'settings.json') },
    { label: 'Antigravity', file: path.join(HOME, '.gemini', 'antigravity', 'mcp_config.json') },
    { label: 'Cursor', file: path.join(HOME, '.cursor', 'mcp.json') },
  ];

  for (const src of jsonMcpSources) {
    const obj = readJsonSafe(src.file);
    if (obj) mcpServers.push(...extractJsonMcpServers(obj, src.label, src.file));
  }

  // Codex TOML MCP servers
  const codexToml = path.join(HOME, '.codex', 'config.toml');
  try {
    if (fs.existsSync(codexToml)) {
      const parsed = parseTomlMcpServers(fs.readFileSync(codexToml, 'utf8'));
      for (const s of parsed) {
        mcpServers.push({
          name: s.name,
          source: 'Codex CLI',
          configPath: codexToml,
          transport: s.transport,
          target: s.url ? sanitizeDisplayUrl(s.url) : s.command || 'configured',
          broken: Boolean(s.command && path.isAbsolute(s.command) && !fs.existsSync(s.command)),
        });
      }
    }
  } catch {}

  // Hermes YAML MCP servers
  const hermesYaml = path.join(hermesHome, 'config.yaml');
  try {
    if (fs.existsSync(hermesYaml)) {
      const parsed = parseYamlMcpServers(fs.readFileSync(hermesYaml, 'utf8'));
      for (const s of parsed) {
        mcpServers.push({
          name: s.name,
          source: 'Hermes Agent',
          configPath: hermesYaml,
          transport: s.transport,
          target: s.url ? sanitizeDisplayUrl(s.url) : s.command || 'configured',
          broken: Boolean(s.command && path.isAbsolute(s.command) && !fs.existsSync(s.command)),
        });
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

  // 3. Skills Inventory across ~/.agents, ~/.claude, ~/.gemini/antigravity, hermes
  // Merge by skill name (as well as realpath) so duplicate copies across ~/.agents & ~/.claude
  // appear once with all scopes and paths listed cleanly.
  const skillRoots = [
    { scope: 'Universal (~/.agents)', dir: path.join(HOME, '.agents', 'skills') },
    { scope: 'Claude (~/.claude)', dir: path.join(HOME, '.claude', 'skills') },
    { scope: 'Antigravity', dir: path.join(HOME, '.gemini', 'antigravity', 'skills') },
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
  const lsps = scanLsps();

  return { configs, mcpServers, skills, lsps };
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

function findExecutableInDirs(cmdName, dirs) {
  const hasWinExt = IS_WIN && /\.(?:exe|cmd|bat|ps1)$/i.test(cmdName);
  const exts = IS_WIN ? (hasWinExt ? [''] : ['.exe', '.cmd', '.bat', '.ps1', '']) : [''];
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

function resolveConfiguredLspExecutable(cmdBin, dirs) {
  if (path.isAbsolute(cmdBin) || cmdBin.includes('/') || cmdBin.includes('\\')) {
    const hasWinExt = IS_WIN && /\.(?:exe|cmd|bat|ps1)$/i.test(cmdBin);
    // Match findExecutableInDirs() priority so Windows launchers (.exe/.cmd) beat extensionless POSIX npm shims.
    const exts = IS_WIN && !hasWinExt ? ['.exe', '.cmd', '.bat', '.ps1', ''] : [''];
    for (const ext of exts) {
      const cand = cmdBin + ext;
      if (isExecutableFile(cand)) {
        return { path: cand, dir: path.dirname(cand) };
      }
    }
    return null;
  }
  return findExecutableInDirs(cmdBin, dirs);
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
  const registry = opts.registry || getActiveRegistry();
  const sep = IS_WIN ? ';' : ':';
  const pathDirs = (opts.pathEnv ?? (process.env.PATH || process.env.Path || ''))
    .split(sep)
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  const pathDirSet = new Set(pathDirs.map((d) => normalizeFsPath(d)));

  const extraDirs = IS_WIN
    ? [
        path.join(HOME, '.local', 'bin'),
        path.join(HOME, '.cargo', 'bin'),
        path.join(HOME, 'go', 'bin'),
        path.join(APPDATA, 'npm'),
        path.join(HOME, '.bun', 'bin'),
        path.join(HOME, 'scoop', 'shims'),
      ]
    : [
        path.join(HOME, '.local', 'bin'),
        path.join(HOME, '.cargo', 'bin'),
        path.join(HOME, 'go', 'bin'),
        path.join(HOME, '.bun', 'bin'),
        path.join(HOME, '.npm-global', 'bin'),
        '/usr/local/bin',
        '/usr/bin',
      ];

  const allDirs = [...pathDirs, ...extraDirs];
  const foundByKey = new Map();
  const foundByRegistryPath = new Map();
  const claimedRegistryRecords = new Set();

  for (const spec of registry.lsps || []) {
    if (!spec.checkCmd) continue;
    const hit = findExecutableInDirs(spec.checkCmd, allDirs);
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
      configuredIn: [],
    };
    const regCmdBase = path.basename(spec.checkCmd).replace(/\.exe$/i, '').toLowerCase();
    foundByKey.set(spec.checkCmd.toLowerCase(), rec);
    foundByRegistryPath.set(`${canonicalFilePath(hit.path)}\0${regCmdBase}`, rec);
  }

  // Also inspect explicit LSP blocks in OpenCode (opencode.json `"lsp": {...}`)
  const opencodeCfgPath = opts.opencodeConfigPath || path.join(HOME, '.config', 'opencode', 'opencode.json');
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

      // Resolve the configured executable first BEFORE merging by resolved path
      // so a broken explicit path (e.g. /bad/gopls) is never masked by another binary on PATH.
      const hit = resolveConfiguredLspExecutable(cmdBin, allDirs);
      // Redact unresolved string-form commands with spaces (inline args) or array element 0 containing inline `--flag=...`
      // while preserving legitimate Windows paths with spaces like `C:\Program Files\Tools\server.exe`.
      const unparsedStringCmd = !hit && ((!isArrayCmd && /\s/.test(cmdBin)) || (isArrayCmd && /\s--?[^\s=]+=/.test(cmdBin)));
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
          broken: false,
          configuredIn: ['OpenCode'],
        };
        foundByKey.set(`cfg:opencode:${lang}`, rec);
      } else {
        // For unresolved string commands containing whitespace/inline args, omit the raw string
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
          unparsedCommand: unparsedStringCmd,
          broken: true,
          configuredIn: ['OpenCode'],
        });
      }
    }
  }

  return [...foundByKey.values()].sort((a, b) => a.name.localeCompare(b.name));
}

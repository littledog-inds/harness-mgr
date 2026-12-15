// Where harnesses read language-server (LSP) configs, and how hm wires catalog LSPs into them (#631).
// Read-only helpers shared by the LSP scanner (`lsps.js`), the installer (`../lsp-install.js`) and Doctor.

import fs from 'node:fs';
import path from 'node:path';
import { isPathInsideDir } from '../fs-safe.js';
import { normalizeFsPath } from '../platform.js';
import { isWslWindowsHomeBoundary, resolveWorkspaceCwd } from '../wsl-workspace.js';
import { HOME, isRemoteUncPath, readJsonBoundedSafe, readJsonSafe } from './shared.js';

const ext = (map) => Object.freeze({ ...map });
const PY = ext({ '.py': 'python', '.pyi': 'python' });

/**
 * Bundled-only wiring for catalog LSPs, keyed by catalog id. A remote registry can never change it:
 * `command` is what a harness runs, so it lives in reviewed code and not in the fetched catalog.
 * `serverName` matches OpenCode's built-in server id where one exists, so hm's entry replaces the
 * built-in one instead of starting a second server.
 */
export const CATALOG_LSP_WIRING = Object.freeze({
  'lsp-typescript': Object.freeze({
    serverName: 'typescript',
    command: 'typescript-language-server',
    args: Object.freeze(['--stdio']),
    extensions: ext({
      '.ts': 'typescript', '.tsx': 'typescriptreact', '.mts': 'typescript', '.cts': 'typescript',
      '.js': 'javascript', '.jsx': 'javascriptreact', '.mjs': 'javascript', '.cjs': 'javascript',
    }),
  }),
  'lsp-basedpyright': Object.freeze({ serverName: 'basedpyright', command: 'basedpyright-langserver', args: Object.freeze(['--stdio']), extensions: PY }),
  'lsp-pyright': Object.freeze({ serverName: 'pyright', command: 'pyright-langserver', args: Object.freeze(['--stdio']), extensions: PY }),
  'lsp-ruff': Object.freeze({ serverName: 'ruff', command: 'ruff', args: Object.freeze(['server']), extensions: PY }),
  'lsp-rust-analyzer': Object.freeze({ serverName: 'rust', command: 'rust-analyzer', args: Object.freeze([]), extensions: ext({ '.rs': 'rust' }) }),
  'lsp-gopls': Object.freeze({ serverName: 'gopls', command: 'gopls', args: Object.freeze([]), extensions: ext({ '.go': 'go' }) }),
  'lsp-vscode-web': Object.freeze({
    serverName: 'vscode-json',
    command: 'vscode-json-language-server',
    args: Object.freeze(['--stdio']),
    extensions: ext({ '.json': 'json', '.jsonc': 'jsonc' }),
  }),
  'lsp-yaml': Object.freeze({ serverName: 'yaml-ls', command: 'yaml-language-server', args: Object.freeze(['--stdio']), extensions: ext({ '.yaml': 'yaml', '.yml': 'yaml' }) }),
  'lsp-bash': Object.freeze({ serverName: 'bash', command: 'bash-language-server', args: Object.freeze(['start']), extensions: ext({ '.sh': 'shellscript', '.bash': 'shellscript' }) }),
  'lsp-clangd': Object.freeze({
    serverName: 'clangd',
    command: 'clangd',
    args: Object.freeze([]),
    extensions: ext({ '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.cxx': 'cpp', '.hh': 'cpp', '.hpp': 'cpp' }),
  }),
  'lsp-taplo': Object.freeze({ serverName: 'taplo', command: 'taplo', args: Object.freeze(['lsp', 'stdio']), extensions: ext({ '.toml': 'toml' }) }),
  'lsp-tailwindcss': Object.freeze({ serverName: 'tailwindcss', command: 'tailwindcss-language-server', args: Object.freeze(['--stdio']), extensions: ext({ '.css': 'css', '.html': 'html' }) }),
  'lsp-dockerfile': Object.freeze({ serverName: 'dockerfile', command: 'docker-langserver', args: Object.freeze(['--stdio']), extensions: ext({ '.dockerfile': 'dockerfile' }) }),
  'lsp-terraform': Object.freeze({ serverName: 'terraform', command: 'terraform-ls', args: Object.freeze(['serve']), extensions: ext({ '.tf': 'terraform', '.tfvars': 'terraform-vars' }) }),
  'lsp-lua': Object.freeze({ serverName: 'lua-ls', command: 'lua-language-server', args: Object.freeze([]), extensions: ext({ '.lua': 'lua' }) }),
  'lsp-zls': Object.freeze({ serverName: 'zls', command: 'zls', args: Object.freeze([]), extensions: ext({ '.zig': 'zig', '.zon': 'zig' }) }),
  'lsp-svelte': Object.freeze({ serverName: 'svelte', command: 'svelteserver', args: Object.freeze(['--stdio']), extensions: ext({ '.svelte': 'svelte' }) }),
  'lsp-vue': Object.freeze({ serverName: 'vue', command: 'vue-language-server', args: Object.freeze(['--stdio']), extensions: ext({ '.vue': 'vue' }) }),
});

/**
 * OpenCode built-in LSP server IDs (matches `CATALOG_LSP_WIRING[id].serverName`).
 * Enabled automatically in OpenCode whenever `lsp` is `true` or an object (unless disabled).
 */
export const OPENCODE_BUILTIN_LSP_SERVERS = Object.freeze(
  new Set([
    'bash',
    'clangd',
    'gopls',
    'lua-ls',
    'pyright',
    'rust',
    'svelte',
    'terraform',
    'typescript',
    'vue',
    'yaml-ls',
    'zls',
  ])
);

/**
 * Fallback mapping from official `claude-plugins-official` LSP plugin names to their catalog
 * language-server command when the cached plugin directory has no inline `.lsp.json` / `lspServers`
 * (official registry plugins often declare `lspServers` only in the marketplace manifest).
 * @type {Readonly<Record<string, string>>}
 */
export const CLAUDE_OFFICIAL_LSP_PLUGINS = Object.freeze({
  'typescript-lsp': 'typescript-language-server',
  'pyright-lsp': 'pyright-langserver',
  'basedpyright-lsp': 'basedpyright-langserver',
  'rust-analyzer-lsp': 'rust-analyzer',
  'gopls-lsp': 'gopls',
  'clangd-lsp': 'clangd',
  'lua-lsp': 'lua-language-server',
  'ruff-lsp': 'ruff',
  'yaml-lsp': 'yaml-language-server',
  'bash-lsp': 'bash-language-server',
  'terraform-lsp': 'terraform-ls',
  'tailwindcss-lsp': 'tailwindcss-language-server',
  'dockerfile-lsp': 'docker-langserver',
  'svelte-lsp': 'svelteserver',
  'vue-lsp': 'vue-language-server',
  'zls-lsp': 'zls',
  'zig-lsp': 'zls',
  'taplo-lsp': 'taplo',
});

/** @param {string | null | undefined} id */
export function getCatalogLspWiring(id) {
  return typeof id === 'string' && Object.hasOwn(CATALOG_LSP_WIRING, id) ? CATALOG_LSP_WIRING[id] : null;
}

// Claude Code reads language servers only from plugins, so hm keeps one local plugin ("hm-lsp") in a
// local directory marketplace ("hm-local") under ~/.claude and enables it in ~/.claude/settings.json.
export const HM_LSP_MARKETPLACE = 'hm-local';
export const HM_LSP_PLUGIN = 'hm-lsp';
export const HM_LSP_PLUGIN_KEY = `${HM_LSP_PLUGIN}@${HM_LSP_MARKETPLACE}`;

/** Absolute paths of the files that wire LSPs into Claude Code. */
export function claudeLspPaths(homeDir = HOME) {
  const root = path.join(homeDir, '.claude', 'hm-lsp');
  return {
    root,
    marketplace: path.join(root, '.claude-plugin', 'marketplace.json'),
    plugin: path.join(root, 'plugins', HM_LSP_PLUGIN, '.claude-plugin', 'plugin.json'),
    settings: path.join(homeDir, '.claude', 'settings.json'),
  };
}

const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** The user-level OpenCode config hm writes: an existing `opencode.json`, else `opencode.jsonc`, else a new `opencode.json`. */
export function openCodeGlobalConfigPath(homeDir = HOME) {
  const dir = path.join(homeDir, '.config', 'opencode');
  const json = path.join(dir, 'opencode.json');
  const jsonc = path.join(dir, 'opencode.jsonc');
  return isFile(json) || !isFile(jsonc) ? json : jsonc;
}

function findGitRoot(start, wslOpts = {}) {
  let cur = path.resolve(start);
  for (let i = 0; i < 32; i++) {
    if (isWslWindowsHomeBoundary(cur, wslOpts)) return null;
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}

/**
 * OpenCode config files in the order OpenCode merges them (a later file wins): the global
 * `opencode.json` and `opencode.jsonc`, the `OPENCODE_CONFIG` file, then project `opencode.json[c]`
 * files from the git root down to `cwd`. Only files that exist are returned.
 *
 * `accept` filters candidates before any file-system lookup (a sandbox session never stats outside its root).
 *
 * @param {{ homeDir?: string, cwd?: string | null, env?: Record<string, string | undefined>, accept?: (p: string) => boolean, isWsl?: boolean, platform?: string }} [opts]
 */
export function openCodeConfigPaths(opts = {}) {
  const home = opts.homeDir || HOME;
  const env = opts.env || process.env;
  const out = [];
  const seen = new Set();
  const add = (p) => {
    const key = normalizeFsPath(path.resolve(p));
    if (seen.has(key) || (opts.accept && !opts.accept(path.resolve(p))) || !isFile(p)) return;
    seen.add(key);
    out.push(path.resolve(p));
  };
  const globalDir = path.join(home, '.config', 'opencode');
  add(path.join(globalDir, 'opencode.json'));
  add(path.join(globalDir, 'opencode.jsonc'));
  const custom = String(env.OPENCODE_CONFIG || '').trim();
  if (custom && path.isAbsolute(custom)) add(custom);
  const workspaceCwd = resolveWorkspaceCwd(opts.cwd, opts);
  if (workspaceCwd) {
    const cwd = path.resolve(workspaceCwd);
    const top = findGitRoot(cwd, opts) || cwd;
    const dirs = [];
    for (let cur = cwd; ; cur = path.dirname(cur)) {
      if (isWslWindowsHomeBoundary(cur, opts)) break;
      dirs.unshift(cur);
      if (cur === top || path.dirname(cur) === cur) break;
    }
    const homeKey = normalizeFsPath(path.resolve(home));
    for (const d of dirs) {
      if (normalizeFsPath(d) === homeKey) continue;
      add(path.join(d, 'opencode.json'));
      add(path.join(d, 'opencode.jsonc'));
    }
  }
  return out;
}

/**
 * Merge the `lsp` blocks of OpenCode configs: key -> { cfg, configPath } (later files win).
 * `disabledAll` is true when the winning config sets `"lsp": false`.
 * `builtinsEnabled` is true when the winning config sets `"lsp": true` or an `"lsp": { ... }` object.
 *
 * @param {string[]} configPaths
 * @param {(p: string) => any} [read]
 */
export function mergeOpenCodeLspBlocks(configPaths, read = readJsonSafe) {
  /** @type {Map<string, { cfg: any, configPath: string }>} */
  const blocks = new Map();
  let disabledAll = false;
  let builtinsEnabled = false;
  for (const p of configPaths) {
    const obj = read(p);
    if (!obj || typeof obj !== 'object') continue;
    if (obj.lsp === false) {
      disabledAll = true;
      builtinsEnabled = false;
      blocks.clear();
      continue;
    }
    if (obj.lsp === true) {
      disabledAll = false;
      builtinsEnabled = true;
      continue;
    }
    if (!obj.lsp || typeof obj.lsp !== 'object' || Array.isArray(obj.lsp)) continue;
    disabledAll = false;
    builtinsEnabled = true;
    for (const [key, cfg] of Object.entries(obj.lsp)) blocks.set(key, { cfg, configPath: p });
  }
  return { blocks, disabledAll, builtinsEnabled };
}

const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const ocRawCommand = (cfg) => (Array.isArray(cfg?.command) ? cfg.command[0] : cfg?.command);

/**
 * Determine how OpenCode's merged `lsp` configuration handles a catalog LSP wiring entry.
 * Returns:
 * - `'disabled-all'` when `"lsp": false`
 * - `'disabled-server'` when a matching block sets `"disabled": true`
 * - `'configured'` when a matching block (standard, custom env/init/args, workspace-relative, or built-in override) exists
 * - `'builtin-enabled'` when OpenCode built-in LSP support is active (`"lsp": true` or `"lsp": { ... }`) for a built-in server
 * - `null` when OpenCode does not handle this LSP
 *
 * @param {{ serverName: string, command: string } | null | undefined} wiring
 * @param {{ blocks: Map<string, { cfg: any, configPath: string }>, disabledAll: boolean, builtinsEnabled?: boolean } | null | undefined} merged
 * @returns {'disabled-all' | 'disabled-server' | 'configured' | 'builtin-enabled' | null}
 */
export function describeOpenCodeLspState(wiring, merged) {
  if (!wiring || !merged) return null;
  if (merged.disabledAll) return 'disabled-all';
  const targetKey = String(wiring.serverName || '').toLowerCase();
  const targetCmd = lspCommandBase(wiring.command);
  let disabledMatch = false;
  for (const [key, entry] of merged.blocks || []) {
    const cfg = entry?.cfg;
    if (!isPlainObj(cfg)) continue;
    const keyLower = String(key || '').toLowerCase();
    const cmdBase = lspCommandBase(ocRawCommand(cfg));
    const keyMatches = Boolean(targetKey) && (keyLower === targetKey || (targetCmd && keyLower === targetCmd));
    const cmdMatches = Boolean(targetCmd) && cmdBase === targetCmd;
    if (!keyMatches && !cmdMatches) continue;
    if (cfg.disabled === true) {
      disabledMatch = true;
      continue;
    }
    return 'configured';
  }
  if (disabledMatch) return 'disabled-server';
  if (merged.builtinsEnabled && OPENCODE_BUILTIN_LSP_SERVERS.has(wiring.serverName)) return 'builtin-enabled';
  return null;
}

/**
 * Servers in hm's Claude Code LSP plugin: name -> { command, args }. Empty when the plugin is missing
 * or not enabled in `~/.claude/settings.json`.
 */
export function readClaudeHmLspServers(homeDir = HOME, read = readJsonSafe) {
  const paths = claudeLspPaths(homeDir);
  const settings = read(paths.settings);
  const enabled = settings?.enabledPlugins && settings.enabledPlugins[HM_LSP_PLUGIN_KEY] === true;
  const plugin = enabled ? read(paths.plugin) : null;
  const servers = new Map();
  const map = plugin?.lspServers;
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    for (const [name, cfg] of Object.entries(map)) {
      if (cfg && typeof cfg === 'object' && typeof cfg.command === 'string' && cfg.command.trim()) {
        servers.set(name, { command: cfg.command.trim(), args: Array.isArray(cfg.args) ? cfg.args : [] });
      }
    }
  }
  return { configPath: paths.plugin, servers };
}

function isSafeAbsPath(p, accept) {
  if (typeof p !== 'string' || !p.trim() || p.includes('\0') || isRemoteUncPath(p)) return false;
  const resolved = path.resolve(p);
  if (!path.isAbsolute(p)) return false;
  return !accept || Boolean(accept(resolved));
}

function resolveInsideRoot(root, rel, accept) {
  if (typeof rel !== 'string' || !rel.trim() || rel.includes('\0') || isRemoteUncPath(rel)) return null;
  const absRoot = path.resolve(root);
  const resolved = path.resolve(absRoot, rel.trim());
  if (!isPathInsideDir(resolved, absRoot)) return null;
  if (accept && !accept(resolved)) return null;
  return resolved;
}

function extractServersFromMap(map, out, meta) {
  if (!isPlainObj(map)) return 0;
  let added = 0;
  for (const [name, cfg] of Object.entries(map)) {
    if (isPlainObj(cfg) && typeof cfg.command === 'string' && cfg.command.trim()) {
      out.push({
        name,
        command: cfg.command.trim(),
        args: Array.isArray(cfg.args) ? cfg.args : [],
        pluginKey: meta.pluginKey,
        configPath: meta.configPath,
        fromOfficialFallback: false,
      });
      added++;
    }
  }
  return added;
}

function collectLspServersField(spec, rootDir, read, out, meta, accept) {
  if (!spec) return 0;
  if (isPlainObj(spec)) return extractServersFromMap(spec, out, meta);
  if (typeof spec === 'string') {
    const file = resolveInsideRoot(rootDir, spec, accept);
    if (!file) return 0;
    const obj = read(file);
    if (!isPlainObj(obj)) return 0;
    const map = isPlainObj(obj.lspServers) ? obj.lspServers : obj;
    return extractServersFromMap(map, out, { ...meta, configPath: file });
  }
  if (Array.isArray(spec)) {
    let added = 0;
    for (const entry of spec) added += collectLspServersField(entry, rootDir, read, out, meta, accept);
    return added;
  }
  return 0;
}

function readPluginDirLspServers(dir, pluginKey, read, out, accept) {
  if (!isSafeAbsPath(dir, accept)) return 0;
  const absDir = path.resolve(dir);
  let added = 0;
  for (const rel of [path.join('.claude-plugin', 'plugin.json'), 'plugin.json']) {
    const manifestPath = resolveInsideRoot(absDir, rel, accept);
    if (!manifestPath) continue;
    const manifest = read(manifestPath);
    if (isPlainObj(manifest) && manifest.lspServers !== undefined) {
      added += collectLspServersField(manifest.lspServers, absDir, read, out, { pluginKey, configPath: manifestPath }, accept);
    }
  }
  const lspJsonPath = resolveInsideRoot(absDir, '.lsp.json', accept);
  if (lspJsonPath) {
    const lspObj = read(lspJsonPath);
    if (isPlainObj(lspObj)) {
      const map = isPlainObj(lspObj.lspServers) ? lspObj.lspServers : lspObj;
      added += extractServersFromMap(map, out, { pluginKey, configPath: lspJsonPath });
    }
  }
  return added;
}

function isPluginRecordInScope(rec, cwd) {
  if (!isPlainObj(rec)) return true;
  if (rec.scope !== 'project') return true;
  if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) return false;
  if (typeof rec.projectPath !== 'string' || !rec.projectPath.trim() || rec.projectPath.includes('\0')) return false;
  return isPathInsideDir(path.resolve(cwd.trim()), path.resolve(rec.projectPath.trim()));
}

function mergeEnabledPlugins(settingsObj, enabledKeys, disabledKeys) {
  const ep = settingsObj?.enabledPlugins;
  if (Array.isArray(ep)) {
    for (const k of ep) {
      if (typeof k === 'string' && k.trim()) {
        disabledKeys.delete(k.trim());
        enabledKeys.add(k.trim());
      }
    }
  } else if (isPlainObj(ep)) {
    for (const [k, v] of Object.entries(ep)) {
      if (!k.trim()) continue;
      if (v === true) {
        disabledKeys.delete(k);
        enabledKeys.add(k);
      } else if (v === false) {
        enabledKeys.delete(k);
        disabledKeys.add(k);
      }
    }
  }
}

/**
 * Inspect ALL installed and enabled Claude Code LSP plugins (not only `hm-lsp@hm-local`):
 * - `hm-lsp@hm-local` when enabled in `~/.claude/settings.json` / `settings.local.json`
 * - Installed plugins in `~/.claude/plugins/installed_plugins.json` (unless explicitly disabled)
 * - Enabled plugins in `enabledPlugins` (via plugin `.lsp.json`, `plugin.json`, marketplace manifest,
 *   or official `claude-plugins-official` LSP plugin mapping)
 *
 * @param {string} [homeDir]
 * @param {(p: string) => any} [read]
 * @param {{ accept?: (p: string) => boolean, cwd?: string | null }} [opts]
 */
export function readClaudeInstalledLspServers(homeDir = HOME, read = readJsonBoundedSafe, opts = {}) {
  const accept = opts.accept;
  const paths = claudeLspPaths(homeDir);
  const enabledKeys = new Set();
  const disabledKeys = new Set();
  /** @type {Record<string, any>} */
  const extraMarkets = {};
  for (const settingsPath of [paths.settings, path.join(homeDir, '.claude', 'settings.local.json')]) {
    if (!isSafeAbsPath(settingsPath, accept)) continue;
    const s = read(settingsPath);
    if (!isPlainObj(s)) continue;
    mergeEnabledPlugins(s, enabledKeys, disabledKeys);
    if (isPlainObj(s.extraKnownMarketplaces)) Object.assign(extraMarkets, s.extraKnownMarketplaces);
  }

  // 1. hm's own local plugin (requires enabledPlugins['hm-lsp@hm-local'] === true).
  const hmServers = new Map();
  if (enabledKeys.has(HM_LSP_PLUGIN_KEY) && isSafeAbsPath(paths.plugin, accept)) {
    const plugin = read(paths.plugin);
    const map = plugin?.lspServers;
    if (isPlainObj(map)) {
      for (const [name, cfg] of Object.entries(map)) {
        if (isPlainObj(cfg) && typeof cfg.command === 'string' && cfg.command.trim()) {
          hmServers.set(name, { command: cfg.command.trim(), args: Array.isArray(cfg.args) ? cfg.args : [] });
        }
      }
    }
  }

  // 2. Installed plugins from ~/.claude/plugins/installed_plugins.json (unless explicitly disabled).
  /** @type {Map<string, string[]>} */
  const installDirsByPlugin = new Map();
  const installedPath = path.join(homeDir, '.claude', 'plugins', 'installed_plugins.json');
  const installedObj = isSafeAbsPath(installedPath, accept) ? read(installedPath) : null;
  if (isPlainObj(installedObj?.plugins)) {
    for (const [pluginKey, rawRecords] of Object.entries(installedObj.plugins)) {
      if (!pluginKey || pluginKey === HM_LSP_PLUGIN_KEY || disabledKeys.has(pluginKey)) continue;
      const records = Array.isArray(rawRecords) ? rawRecords : [rawRecords];
      const dirs = [];
      let anyInScope = false;
      for (const rec of records) {
        if (!isPluginRecordInScope(rec, opts.cwd)) continue;
        anyInScope = true;
        if (isPlainObj(rec) && typeof rec.installPath === 'string' && isSafeAbsPath(rec.installPath, accept)) {
          dirs.push(path.resolve(rec.installPath));
        }
      }
      // Track the plugin key even if its cached dir is empty or absent (e.g. official marketplace wrapper).
      if (anyInScope) installDirsByPlugin.set(pluginKey, dirs);
    }
  }

  // 3. Also include any non-hm plugins explicitly enabled in settings.json / settings.local.json.
  for (const pluginKey of enabledKeys) {
    if (pluginKey === HM_LSP_PLUGIN_KEY || disabledKeys.has(pluginKey)) continue;
    if (!installDirsByPlugin.has(pluginKey)) installDirsByPlugin.set(pluginKey, []);
  }

  /** @type {Array<{ name: string, command: string, args: any[], pluginKey: string, configPath: string | null, fromOfficialFallback: boolean }>} */
  const externalServers = [];
  /** @type {Map<string, any>} */
  const marketCache = new Map();
  const readMarket = (marketRoot) => {
    const key = normalizeFsPath(path.resolve(marketRoot));
    if (marketCache.has(key)) return marketCache.get(key);
    const mp = resolveInsideRoot(marketRoot, path.join('.claude-plugin', 'marketplace.json'), accept);
    const data = mp ? { path: mp, root: path.resolve(marketRoot), obj: read(mp) } : null;
    marketCache.set(key, data);
    return data;
  };

  for (const [pluginKey, dirs] of installDirsByPlugin) {
    let found = 0;
    for (const dir of dirs) found += readPluginDirLspServers(dir, pluginKey, read, externalServers, accept);

    const atIdx = pluginKey.lastIndexOf('@');
    const pluginName = atIdx > 0 ? pluginKey.slice(0, atIdx) : pluginKey;
    const marketName = atIdx > 0 ? pluginKey.slice(atIdx + 1) : '';

    if (found === 0 && marketName && !/[\\/\0]|\.\./.test(marketName)) {
      const marketRoots = [];
      const extraSrc = extraMarkets[marketName]?.source;
      if (extraSrc?.source === 'directory' && typeof extraSrc.path === 'string' && isSafeAbsPath(extraSrc.path, accept)) {
        marketRoots.push(path.resolve(extraSrc.path));
      }
      const stdRoot = path.join(homeDir, '.claude', 'plugins', 'marketplaces', marketName);
      if (isSafeAbsPath(stdRoot, accept)) marketRoots.push(path.resolve(stdRoot));
      for (const mRoot of marketRoots) {
        const m = readMarket(mRoot);
        if (!m || !Array.isArray(m.obj?.plugins)) continue;
        const entry = m.obj.plugins.find((p) => isPlainObj(p) && p.name === pluginName);
        if (!entry) continue;
        if (entry.lspServers !== undefined) {
          found += collectLspServersField(entry.lspServers, m.root, read, externalServers, { pluginKey, configPath: m.path }, accept);
        }
        if (found === 0 && typeof entry.source === 'string') {
          const srcDir = resolveInsideRoot(m.root, entry.source, accept);
          if (srcDir) found += readPluginDirLspServers(srcDir, pluginKey, read, externalServers, accept);
        }
        if (found > 0) break;
      }
    }

    if (found === 0 && marketName === 'claude-plugins-official') {
      const mapped = CLAUDE_OFFICIAL_LSP_PLUGINS[pluginName.toLowerCase()];
      if (mapped) {
        externalServers.push({
          name: pluginName,
          command: mapped,
          args: [],
          pluginKey,
          configPath: isSafeAbsPath(installedPath, accept) ? installedPath : paths.settings,
          fromOfficialFallback: true,
        });
      }
    }
  }

  return { configPath: paths.plugin, servers: hmServers, externalServers };
}

/**
 * Return the Claude Code plugin key that already wires `command` (either `hm-lsp@hm-local` or an
 * installed/enabled external or official Claude Code LSP plugin), or `null` if none matches.
 *
 * @param {{ servers?: Map<string, { command: string }>, externalServers?: Array<{ command: string, pluginKey: string }> } | null | undefined} claudeInfo
 * @param {string} command
 * @param {{ includeHm?: boolean }} [opts]
 * @returns {string | null}
 */
export function findClaudeLspPluginForCommand(claudeInfo, command, opts = {}) {
  const base = lspCommandBase(command);
  if (!base || !claudeInfo) return null;
  if (opts.includeHm !== false) {
    for (const s of claudeInfo.servers?.values() || []) {
      if (lspCommandBase(s.command) === base) return HM_LSP_PLUGIN_KEY;
    }
  }
  for (const s of claudeInfo.externalServers || []) {
    if (lspCommandBase(s.command) === base) return s.pluginKey;
  }
  return null;
}

/**
 * Annotate scanned catalog LSP records with OpenCode built-in/custom/disabled state and installed
 * third-party/official Claude Code LSP plugins so `hm ecosystem` and `lsp-unwired` stay accurate.
 *
 * @param {Map<string, any>} foundByKey
 * @param {{ blocks: Map<string, { cfg: any, configPath: string }>, disabledAll: boolean, builtinsEnabled?: boolean }} ocMerged
 * @param {{ servers?: Map<string, any>, externalServers?: any[] } | null} claudeInfo
 */
export function annotateCatalogLspWiring(foundByKey, ocMerged, claudeInfo) {
  for (const rec of foundByKey.values()) {
    const wiring = getCatalogLspWiring(rec?.id);
    if (!wiring) continue;
    const ocState = describeOpenCodeLspState(wiring, ocMerged);
    if (ocState === 'configured' || ocState === 'builtin-enabled') {
      if (!rec.configuredIn.includes('OpenCode')) rec.configuredIn.push('OpenCode');
    } else if (ocState === 'disabled-all' || ocState === 'disabled-server') {
      rec.openCodeDisabled = true;
    }
    if (findClaudeLspPluginForCommand(claudeInfo, wiring.command, { includeHm: false })) {
      if (!rec.configuredIn.includes('Claude Code')) rec.configuredIn.push('Claude Code');
    }
  }
}

/** Executable base name without a Windows launcher extension, lower-cased. */
export function lspCommandBase(command) {
  return path.basename(String(command || '').replace(/\\/g, '/')).replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
}

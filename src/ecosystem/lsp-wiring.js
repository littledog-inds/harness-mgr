// Where harnesses read language-server (LSP) configs, and how hm wires catalog LSPs into them (#631).
// Read-only helpers shared by the LSP scanner (`lsps.js`), the installer (`../lsp-install.js`) and Doctor.

import fs from 'node:fs';
import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { isWslWindowsHomeBoundary, resolveWorkspaceCwd } from '../wsl-workspace.js';
import { HOME, readJsonSafe } from './shared.js';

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
 *
 * @param {string[]} configPaths
 * @param {(p: string) => any} [read]
 */
export function mergeOpenCodeLspBlocks(configPaths, read = readJsonSafe) {
  /** @type {Map<string, { cfg: any, configPath: string }>} */
  const blocks = new Map();
  let disabledAll = false;
  for (const p of configPaths) {
    const obj = read(p);
    if (!obj || typeof obj !== 'object') continue;
    if (obj.lsp === false) {
      disabledAll = true;
      blocks.clear();
      continue;
    }
    if (!obj.lsp || typeof obj.lsp !== 'object' || Array.isArray(obj.lsp)) continue;
    disabledAll = false;
    for (const [key, cfg] of Object.entries(obj.lsp)) blocks.set(key, { cfg, configPath: p });
  }
  return { blocks, disabledAll };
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

/** Executable base name without a Windows launcher extension, lower-cased. */
export function lspCommandBase(command) {
  return path.basename(String(command || '').replace(/\\/g, '/')).replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
}

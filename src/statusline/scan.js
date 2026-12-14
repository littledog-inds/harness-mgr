// Read-only, secret-redacted statusline discovery across harnesses (#667).

import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, getCodexHome } from '../platform.js';
import { resolveWorkspaceCwd } from '../wsl-workspace.js';
import {
  HOME,
  LOCAL_APPDATA,
  isRemoteOrWslUncPath,
  readEcosystemFileBoundedSafe,
  redactHookDisplayText,
  resolveCommandOnPath,
} from '../ecosystem/shared.js';
import { parseTomlMcpServers } from '../ecosystem/mcp.js';
import { detectBrokenHookScript } from '../ecosystem/hook-scripts.js';
import { mapHarnessItemsToSegments, OPENCODE_FOOTER_SEGMENTS } from './model.js';
import { getJsonPath, inspectCodexTomlStatusline, inspectHermesYamlStatusline, parseJsonSettings } from './native.js';

export const STATUSLINE_HARNESSES = Object.freeze(['claude', 'codex', 'gemini', 'opencode', 'hermes']);

export const STATUSLINE_HARNESS_LABELS = Object.freeze({
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  hermes: 'Hermes',
});

/** Commands that fetch and run a package; their target cannot be checked on disk. */
const PACKAGE_RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'pnpm', 'yarn', 'uvx', 'pipx', 'deno', 'bun']);
const SHELL_BUILTINS = new Set(['echo', 'printf', 'cat', 'true', 'false', 'test', 'exec', 'eval', 'source', '.', 'set', 'export', 'cd']);

/**
 * Resolve the global (and optional workspace) statusline config files per harness.
 *
 * @param {{ homeDir?: string, cwd?: string | null, env?: Record<string, string | undefined>, codexHome?: string, hermesHome?: string, xdgConfigHome?: string, isWsl?: boolean, platform?: string }} [opts]
 */
export function resolveStatuslineLocations(opts = {}) {
  const home = opts.homeDir ? path.resolve(opts.homeDir) : HOME;
  const env = opts.env || (opts.homeDir ? {} : process.env);
  const codexHome = opts.codexHome ? path.resolve(opts.codexHome) : getCodexHome(home, env);
  const hermesHome = opts.hermesHome
    ? path.resolve(opts.hermesHome)
    : IS_WIN
      ? path.join(opts.homeDir ? path.join(home, 'AppData', 'Local') : LOCAL_APPDATA, 'hermes')
      : path.join(home, '.hermes');
  const xdg = opts.xdgConfigHome
    ? path.resolve(opts.xdgConfigHome)
    : !IS_WIN && typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()
      ? path.resolve(env.XDG_CONFIG_HOME.trim())
      : path.join(home, '.config');
  const opencodeDir = path.join(xdg, 'opencode');
  const hermesYml = path.join(hermesHome, 'config.yml');
  const hermesYaml = path.join(hermesHome, 'config.yaml');
  const hermesFile = !fs.existsSync(hermesYaml) && fs.existsSync(hermesYml) ? hermesYml : hermesYaml;

  /** @type {Array<{ harness: string, scope: 'Global' | 'Workspace', path: string, rootDir: string, format: string, primary: boolean }>} */
  const locations = [
    { harness: 'claude', scope: 'Global', path: path.join(home, '.claude', 'settings.json'), rootDir: path.join(home, '.claude'), format: 'claude-json', primary: true },
    { harness: 'claude', scope: 'Global', path: path.join(home, '.claude', 'settings.local.json'), rootDir: path.join(home, '.claude'), format: 'claude-json', primary: false },
    { harness: 'codex', scope: 'Global', path: path.join(codexHome, 'config.toml'), rootDir: codexHome, format: 'codex-toml', primary: true },
    { harness: 'gemini', scope: 'Global', path: path.join(home, '.gemini', 'settings.json'), rootDir: path.join(home, '.gemini'), format: 'gemini-json', primary: true },
    { harness: 'opencode', scope: 'Global', path: path.join(opencodeDir, 'cli.json'), rootDir: opencodeDir, format: 'opencode-json', primary: true },
    { harness: 'hermes', scope: 'Global', path: hermesFile, rootDir: hermesHome, format: 'hermes-yaml', primary: true },
  ];
  const workspaceCwd = resolveWorkspaceCwd(opts.cwd, opts);
  const cwd = workspaceCwd ? path.resolve(workspaceCwd) : null;
  if (cwd && path.resolve(cwd) !== home && !isRemoteOrWslUncPath(cwd)) {
    locations.push(
      { harness: 'claude', scope: 'Workspace', path: path.join(cwd, '.claude', 'settings.json'), rootDir: path.join(cwd, '.claude'), format: 'claude-json', primary: false },
      { harness: 'claude', scope: 'Workspace', path: path.join(cwd, '.claude', 'settings.local.json'), rootDir: path.join(cwd, '.claude'), format: 'claude-json', primary: false },
      { harness: 'codex', scope: 'Workspace', path: path.join(cwd, '.codex', 'config.toml'), rootDir: path.join(cwd, '.codex'), format: 'codex-toml', primary: false },
      { harness: 'gemini', scope: 'Workspace', path: path.join(cwd, '.gemini', 'settings.json'), rootDir: path.join(cwd, '.gemini'), format: 'gemini-json', primary: false }
    );
  }
  return locations;
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** First real command token after leading `VAR=value` assignments. */
function firstCommandToken(cmd) {
  const tokens = String(cmd || '').trim().split(/\s+/);
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
  return tokens[i] ? tokens[i].replace(/^["']|["']$/g, '') : null;
}

/**
 * Check a statusline command: a referenced local script must exist (and be executable when run
 * directly); a bare command must resolve on PATH. Never runs the command.
 *
 * @param {string} rawCmd
 * @param {{ homeDir: string, baseDir: string, workDir: string | null, scope: string, pathEnv?: string, pathExt?: string, skipPathCheck?: boolean }} ctx
 * @returns {{ broken: boolean, issue: string | null, scriptPath: string | null }}
 */
export function checkStatuslineCommand(rawCmd, ctx) {
  const script = detectBrokenHookScript(rawCmd, {
    homeDir: ctx.homeDir,
    baseDir: ctx.baseDir,
    workDir: ctx.workDir || undefined,
    scope: ctx.scope,
    label: 'Statusline script',
  });
  if (script.broken || script.scriptPath) {
    return { broken: Boolean(script.broken), issue: script.issue || null, scriptPath: script.scriptPath || null };
  }
  if (ctx.skipPathCheck) return { broken: false, issue: null, scriptPath: null };
  const first = firstCommandToken(rawCmd);
  if (!first || /[\\/$%`|&;<>()]/.test(first) || first.startsWith('~')) return { broken: false, issue: null, scriptPath: null };
  const base = first.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
  if (PACKAGE_RUNNERS.has(base) || SHELL_BUILTINS.has(base)) return { broken: false, issue: null, scriptPath: null };
  const found = resolveCommandOnPath(first, {
    pathEnv: ctx.pathEnv ?? process.env.PATH ?? '',
    ...(ctx.pathExt ? { pathExt: ctx.pathExt } : {}),
  });
  if (found) return { broken: false, issue: null, scriptPath: null };
  return { broken: true, issue: `Statusline command not found on PATH: ${redactHookDisplayText(first)}`, scriptPath: null };
}

function baseRecord(loc, key) {
  return {
    id: `statusline:${loc.harness}:${loc.scope}:${key}:${loc.path}`,
    kind: 'statusline',
    harness: loc.harness,
    harnessLabel: STATUSLINE_HARNESS_LABELS[loc.harness] || loc.harness,
    scope: loc.scope,
    path: loc.path,
    key,
    format: 'items',
    configured: false,
    command: null,
    items: null,
    segments: [],
    enabled: true,
    managed: false,
    broken: false,
    issue: null,
    scriptPath: null,
    provider: null,
    detail: 'default (not configured)',
  };
}

function readText(filePath) {
  const res = readEcosystemFileBoundedSafe(filePath);
  if (!res.ok) return { ok: false, error: res.error || 'unreadable', text: '' };
  if (res.truncated) return { ok: false, error: 'file too large', text: '' };
  return { ok: true, error: null, text: res.text };
}

function scanClaude(loc, parsed, ctx, out) {
  const obj = parsed.obj;
  const disableAll = obj.disableAllHooks === true;
  let any = false;
  for (const key of ['statusLine', 'subagentStatusLine']) {
    const cfg = obj[key];
    if (!cfg) continue;
    const rawCmd = typeof cfg === 'string' ? cfg : typeof cfg?.command === 'string' ? cfg.command : null;
    if (!rawCmd) continue;
    any = true;
    const rec = baseRecord(loc, key);
    const enabled = !disableAll && (typeof cfg === 'object' ? cfg.enabled !== false && cfg.disabled !== true : true);
    const check = enabled
      ? checkStatuslineCommand(rawCmd, { homeDir: ctx.home, baseDir: path.dirname(loc.rootDir), workDir: ctx.cwd, scope: loc.scope, pathEnv: ctx.pathEnv, pathExt: ctx.pathExt, skipPathCheck: ctx.skipPathCheck })
      : { broken: false, issue: null, scriptPath: null };
    const managed = /^hm(?:\.cmd|\.exe)?\s+statusline\s+render\b/.test(rawCmd.trim());
    const segMatch = managed ? /--segments(?:=|\s+)([A-Za-z,-]+)/.exec(rawCmd) : null;
    Object.assign(rec, {
      format: 'command',
      configured: true,
      command: redactHookDisplayText(rawCmd),
      segments: segMatch ? segMatch[1].split(',').filter(Boolean) : [],
      enabled,
      managed,
      broken: check.broken,
      issue: check.issue,
      scriptPath: check.scriptPath,
      detail: redactHookDisplayText(rawCmd),
    });
    out.push(rec);
  }
  if (!any && loc.primary) out.push(baseRecord(loc, 'statusLine'));
}

function scanCodex(loc, text, out) {
  const info = inspectCodexTomlStatusline(text);
  const rec = baseRecord(loc, 'tui.status_line');
  if (info.statusLine) {
    rec.configured = true;
    rec.items = info.statusLine.items;
    rec.segments = mapHarnessItemsToSegments('codex', info.statusLine.items);
    rec.detail = info.statusLine.ok ? info.statusLine.items.join(', ') || '(empty)' : '(not a string array)';
    if (!info.statusLine.ok) {
      rec.broken = true;
      rec.issue = '`tui.status_line` is not a string array.';
    }
  }
  if (info.provider) {
    const server = info.provider.server || null;
    rec.provider = { value: info.provider.value || null, server, tool: info.provider.tool || null };
    rec.configured = true;
    if (server) {
      rec.detail = `MCP provider ${server}${info.provider.tool ? `/${info.provider.tool}` : ''}${rec.items ? ` · ${rec.detail}` : ''}`;
      const known = parseTomlMcpServers(text).some((s) => s.name === server);
      if (!known) {
        rec.broken = true;
        rec.issue = `Codex status_line_provider references MCP server "${server.slice(0, 64)}", which is not configured.`;
      }
    }
  }
  if (rec.configured || loc.primary) out.push(rec);
}

function scanGemini(loc, parsed, out) {
  const ui = getJsonPath(parsed.obj, ['ui']);
  const rec = baseRecord(loc, 'ui.footer.items');
  const items = getJsonPath(parsed.obj, ['ui', 'footer', 'items']);
  if (Array.isArray(items)) {
    const list = items.filter((x) => typeof x === 'string');
    rec.configured = true;
    rec.items = list;
    rec.segments = mapHarnessItemsToSegments('gemini', list);
    rec.detail = list.join(', ') || '(empty)';
  } else if (ui && typeof ui === 'object') {
    const footer = ui.footer && typeof ui.footer === 'object' ? ui.footer : {};
    const flags = ['hideCWD', 'hideSandboxStatus', 'hideModelInfo', 'hideContextPercentage'].filter((k) => typeof footer[k] === 'boolean');
    if (flags.length > 0) {
      rec.configured = true;
      rec.format = 'toggle';
      rec.detail = `legacy footer flags: ${flags.map((k) => `${k}=${footer[k]}`).join(', ')}`;
    }
  }
  if (ui && ui.hideFooter === true) {
    rec.configured = true;
    rec.enabled = false;
    rec.detail = `footer hidden (ui.hideFooter)${rec.items ? ` · ${rec.detail}` : ''}`;
  }
  if (rec.configured || loc.primary) out.push(rec);
}

function scanOpenCode(loc, parsed, out) {
  const rec = baseRecord(loc, 'mini.footer');
  rec.format = 'toggle';
  const footer = getJsonPath(parsed.obj, ['mini', 'footer']);
  if (footer === 'show' || footer === 'hide') {
    rec.configured = true;
    rec.enabled = footer === 'show';
    rec.segments = footer === 'show' ? [...OPENCODE_FOOTER_SEGMENTS] : [];
    rec.detail = `mini footer ${footer}`;
  }
  out.push(rec);
}

function scanHermes(loc, text, out) {
  const info = inspectHermesYamlStatusline(text);
  const rec = baseRecord(loc, 'display.status_bar.fields');
  if (info.unsupported) {
    rec.configured = true;
    rec.detail = info.unsupported;
  } else if (Array.isArray(info.fields)) {
    rec.configured = true;
    rec.items = info.fields;
    rec.segments = mapHarnessItemsToSegments('hermes', info.fields);
    rec.detail = info.fields.length ? info.fields.join(', ') : 'default set (empty list)';
  }
  if (info.showCost === true) rec.detail += ' · show_cost';
  out.push(rec);
}

/**
 * Discover statusline configuration across Claude Code, Codex, Gemini CLI, OpenCode, and Hermes.
 * Global locations are listed when the harness config directory exists; workspace locations only
 * when they configure a statusline.
 *
 * @param {{ homeDir?: string, cwd?: string | null, env?: Record<string, string | undefined>, pathEnv?: string, pathExt?: string, codexHome?: string, hermesHome?: string, xdgConfigHome?: string, skipPathCheck?: boolean, isWsl?: boolean, platform?: string }} [opts]
 * @returns {any[]}
 */
export function scanStatuslines(opts = {}) {
  const home = opts.homeDir ? path.resolve(opts.homeDir) : HOME;
  const workspaceCwd = resolveWorkspaceCwd(opts.cwd, opts);
  const cwd = workspaceCwd ? path.resolve(workspaceCwd) : null;
  const ctx = { home, cwd, pathEnv: opts.pathEnv, pathExt: opts.pathExt, skipPathCheck: Boolean(opts.skipPathCheck) };
  /** @type {any[]} */
  const out = [];
  for (const loc of resolveStatuslineLocations(opts)) {
    if (!isDir(loc.rootDir)) continue;
    let exists = false;
    try {
      const lst = fs.lstatSync(loc.path);
      exists = lst.isFile() || lst.isSymbolicLink();
    } catch {
      // Treat missing or inaccessible statusline target as absent during discovery scan.
    }
    if (!exists) {
      if (loc.primary && loc.scope === 'Global') out.push(baseRecord(loc, defaultKey(loc.format)));
      continue;
    }
    const read = readText(loc.path);
    if (!read.ok) {
      const rec = baseRecord(loc, defaultKey(loc.format));
      rec.detail = `unreadable (${read.error})`;
      out.push(rec);
      continue;
    }
    if (loc.format.endsWith('-json')) {
      const parsed = parseJsonSettings(read.text);
      if (!parsed.ok) {
        const rec = baseRecord(loc, defaultKey(loc.format));
        rec.detail = `unparseable (${parsed.error})`;
        if (loc.primary) out.push(rec);
        continue;
      }
      if (loc.format === 'claude-json') scanClaude(loc, parsed, ctx, out);
      else if (loc.format === 'gemini-json') scanGemini(loc, parsed, out);
      else scanOpenCode(loc, parsed, out);
    } else if (loc.format === 'codex-toml') {
      scanCodex(loc, read.text, out);
    } else {
      scanHermes(loc, read.text, out);
    }
  }
  return out;
}

function defaultKey(format) {
  return {
    'claude-json': 'statusLine',
    'codex-toml': 'tui.status_line',
    'gemini-json': 'ui.footer.items',
    'opencode-json': 'mini.footer',
    'hermes-yaml': 'display.status_bar.fields',
  }[format];
}

/**
 * Local script files referenced by configured statusline commands (for backups).
 *
 * @param {Parameters<typeof scanStatuslines>[0]} [opts]
 * @returns {string[]}
 */
export function listStatuslineScriptPaths(opts = {}) {
  /** @type {string[]} */
  const paths = [];
  let records = [];
  try {
    // Only resolved script paths matter here, so skip the PATH lookups for bare commands.
    records = scanStatuslines({ ...opts, skipPathCheck: true });
  } catch {
    return paths;
  }
  for (const rec of records) {
    if (typeof rec.scriptPath === 'string' && rec.scriptPath && !paths.includes(rec.scriptPath)) paths.push(rec.scriptPath);
  }
  return paths;
}

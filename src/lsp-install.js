// Wire a catalog language server into the harnesses that read LSP configs (#631):
// OpenCode (`lsp` in opencode.json) and Claude Code (`lspServers` in hm's local plugin).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { IS_WIN, normalizeFsPath } from './platform.js';
import { readFileUtf8Safe, writeManagedFileAtomic } from './sync/drift-store.js';
import { isProjectPathWindowsMountInWsl } from './checked-removal.js';
import { findExecutableInDirs, getWinPathExts, parseJsoncSafe, parsePathEnvDirs } from './ecosystem/shared.js';
import { getLspExtraBinDirs } from './ecosystem/lsps.js';
import {
  claudeLspPaths,
  findClaudeLspPluginForCommand,
  getCatalogLspWiring,
  HM_LSP_MARKETPLACE,
  HM_LSP_PLUGIN,
  HM_LSP_PLUGIN_KEY,
  lspCommandBase,
  mergeOpenCodeLspBlocks,
  OPENCODE_BUILTIN_LSP_SERVERS,
  openCodeConfigPaths,
  openCodeGlobalConfigPath,
  readClaudeInstalledLspServers,
} from './ecosystem/lsp-wiring.js';

export const LSP_INSTALL_TARGETS = Object.freeze([
  Object.freeze({ id: 'opencode', label: 'OpenCode', detect: ['.config', 'opencode'] }),
  Object.freeze({ id: 'claude', label: 'Claude Code', detect: ['.claude'] }),
]);
export const LSP_INSTALL_HARNESS_IDS = Object.freeze(LSP_INSTALL_TARGETS.map((t) => t.id));
const ALIASES = new Map([
  ['opencode', 'opencode'],
  ['open-code', 'opencode'],
  ['claude', 'claude'],
  ['claude-code', 'claude'],
]);
/** `configuredIn` labels the scanner uses, by harness id. */
export const LSP_HARNESS_LABELS = Object.freeze({ opencode: 'OpenCode', claude: 'Claude Code' });

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isPresent = (p) => {
  try {
    fs.statSync(p);
    return true;
  } catch {
    return false;
  }
};

/** Show a path under the home directory as `~/...` so output never names the user. */
export function tildePath(p, home) {
  const rel = path.relative(home, p);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return `~/${rel.split(path.sep).join('/')}`;
  return rel === '' ? '~' : p;
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Replace the home directory with `~`, only where a whole path component follows. */
const tildifyText = (text, home) =>
  home ? String(text ?? '').replace(new RegExp(`${escapeRe(home)}(?=$|[\\\\/])`, 'g'), '~') : String(text ?? '');
const homeOf = (opts) => path.resolve(opts?.homeDir || os.homedir());

/** @param {string | null | undefined} raw */
export function parseLspHarnessList(raw) {
  const ids = [];
  const unknown = [];
  for (const part of String(raw || '').split(',')) {
    const key = part.trim().toLowerCase();
    if (!key) continue;
    const id = ALIASES.get(key);
    if (!id) unknown.push(part.trim());
    else if (!ids.includes(id)) ids.push(id);
  }
  return { ids, unknown };
}

/**
 * LSP-capable harnesses, each `detected` when its CLI is installed or its config directory exists.
 * @param {{ homeDir?: string, installedHarnessIds?: Iterable<string> }} [opts]
 */
export function detectLspInstallHarnesses(opts = {}) {
  const home = homeOf(opts);
  const installed = new Set([...(opts.installedHarnessIds || [])].map((id) => String(id).toLowerCase()));
  return LSP_INSTALL_TARGETS.map((t) => ({
    id: t.id,
    label: t.label,
    detected: installed.has(t.id) || isPresent(path.join(home, ...t.detect)),
  }));
}

const isFilePath = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/**
 * Find the installed binary for a wiring entry. Returns the command to write: the bare name when the
 * binary is on PATH, else its absolute path (for example `~/go/bin/gopls` off PATH).
 *
 * @param {{ command: string }} wiring
 * @param {{ homeDir: string, env?: Record<string, string | undefined>, platform?: string, binDirs?: string[] }} opts
 */
export function resolveLspBinary(wiring, opts) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const pathDirs = parsePathEnvDirs(String(env.PATH ?? env.Path ?? ''));
  const dirs = opts.binDirs || [...pathDirs, ...getLspExtraBinDirs(opts.homeDir)];
  const winExts = platform === 'win32' ? getWinPathExts(env.PATHEXT ?? env.PathExt) : null;
  let hit = findExecutableInDirs(wiring.command, dirs, winExts);
  if (!hit && platform === 'win32' && !IS_WIN && winExts) {
    for (const dir of dirs) {
      if (!dir) continue;
      for (const ext of [...winExts, '']) {
        const cand = path.join(dir, wiring.command + ext);
        if (isFilePath(cand)) {
          hit = { path: cand, dir };
          break;
        }
      }
      if (hit) break;
    }
  }
  if (!hit) return { ok: false, unsupported: false, reason: `${wiring.command} was not found on PATH or in common tool directories` };
  if (platform === 'win32' && /\.(?:cmd|bat|ps1)$/i.test(hit.path)) {
    return {
      ok: false,
      unsupported: true,
      reason: `${path.basename(hit.path)} is a script shim; harnesses start language servers without a shell, so add it by hand`,
    };
  }
  const hitDir = normalizeFsPath(path.resolve(hit.dir));
  const onPath = pathDirs.some((d) => normalizeFsPath(path.resolve(d)) === hitDir);
  return { ok: true, command: onPath ? wiring.command : hit.path, path: hit.path };
}

function readConfig(abs, home, { strictJson }) {
  const rel = tildePath(abs, home);
  const read = readFileUtf8Safe(abs, { allowSymlink: false });
  if (!read.ok) return { ok: false, reason: tildifyText(String(read.error || 'unreadable'), home) };
  const text = read.exists ? String(read.content || '') : '';
  if (!text.trim()) return { ok: true, obj: {}, exists: read.exists, sha256: read.exists ? read.sha256 : null, beforeText: text, rel };
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    const loose = strictJson ? null : parseJsoncSafe(text);
    return { ok: false, reason: loose ? `${rel} has comments that a rewrite would drop; edit it by hand` : `${rel} is not valid JSON` };
  }
  if (!isPlainObject(obj)) return { ok: false, reason: `${rel} does not hold a JSON object` };
  return { ok: true, obj, exists: true, sha256: read.sha256, beforeText: text, rel };
}

const render = (obj) => `${JSON.stringify(obj, null, 2)}\n`;
const fileChange = (abs, read, next) => ({ absPath: abs, beforeContent: read.beforeText || '', content: render(next), expectedHash: read.exists ? read.sha256 : null });
const ocCommand = (cfg) => (Array.isArray(cfg?.command) ? cfg.command[0] : cfg?.command);
const describe = (cmd, args, home) => tildifyText([cmd, ...(args || [])].filter((x) => typeof x === 'string').join(' '), home);

function planOpenCode(t, ctx) {
  const { home, wiring, resolved, force } = ctx;
  const abs = openCodeGlobalConfigPath(home);
  const base = { id: t.id, label: t.label, path: tildePath(abs, home) };
  const read = readConfig(abs, home, { strictJson: false });
  if (!read.ok) return { ...base, status: 'error', reason: read.reason };
  const { obj } = read;
  if (obj.lsp === false) return { ...base, status: 'unsupported', reason: 'LSP support is turned off in this config ("lsp": false)' };
  if (obj.lsp === true && OPENCODE_BUILTIN_LSP_SERVERS.has(wiring.serverName) && !force) {
    return { ...base, status: 'present', reason: 'enabled via OpenCode built-in LSPs ("lsp": true)' };
  }
  if (obj.lsp !== undefined && obj.lsp !== true && !isPlainObject(obj.lsp)) return { ...base, status: 'error', reason: '"lsp" is not an object' };
  const lsp = obj.lsp === true ? {} : obj.lsp || {};
  const name = wiring.serverName;
  const desired = { command: [resolved.command, ...wiring.args], extensions: Object.keys(wiring.extensions) };
  const existing = Object.hasOwn(lsp, name) ? lsp[name] : undefined;
  if (existing === undefined) {
    const other = Object.entries(lsp).find(
      ([, v]) => isPlainObject(v) && v.disabled !== true && lspCommandBase(ocCommand(v)) === lspCommandBase(wiring.command)
    );
    if (other) return { ...base, status: 'present', reason: `already configured as "${other[0]}"` };
  } else {
    const same =
      isPlainObject(existing) &&
      existing.disabled !== true &&
      JSON.stringify(existing.command) === JSON.stringify(desired.command) &&
      JSON.stringify(existing.extensions) === JSON.stringify(desired.extensions);
    if (same) return { ...base, status: 'unchanged', reason: 'already configured' };
    const existingText = isPlainObject(existing)
      ? `${describe(ocCommand(existing), Array.isArray(existing.command) ? existing.command.slice(1) : [], home)}${existing.disabled === true ? ' [disabled]' : ''}`
      : JSON.stringify(existing);
    if (!force) {
      return {
        ...base,
        status: 'conflict',
        reason: `a different "${name}" entry already exists`,
        existing: existingText,
        proposed: describe(desired.command[0], desired.command.slice(1), home),
      };
    }
  }
  const next = { ...obj, lsp: { ...lsp, [name]: desired } };
  return {
    ...base,
    status: existing === undefined ? 'add' : 'replace',
    reason: existing === undefined ? `adds lsp.${name}` : `replaces lsp.${name}`,
    files: [fileChange(abs, read, next)],
  };
}

function planClaude(t, ctx) {
  const { home, wiring, resolved, force } = ctx;
  const paths = claudeLspPaths(home);
  const base = { id: t.id, label: t.label, path: tildePath(paths.plugin, home) };
  if (!force) {
    const externalPlugin = findClaudeLspPluginForCommand(
      readClaudeInstalledLspServers(home, undefined, { cwd: ctx.cwd }),
      wiring.command,
      { includeHm: false }
    );
    if (externalPlugin) return { ...base, status: 'present', reason: `already configured by plugin "${externalPlugin}"` };
  }
  if (/\s/.test(resolved.command) && !resolved.command.startsWith('/')) {
    return { ...base, status: 'unsupported', reason: 'Claude Code needs a command without spaces; add this server by hand' };
  }
  const name = wiring.serverName;
  const files = [];
  // 1. The plugin manifest with the server.
  const plugin = readConfig(paths.plugin, home, { strictJson: true });
  if (!plugin.ok) return { ...base, status: 'error', reason: plugin.reason };
  const servers = isPlainObject(plugin.obj.lspServers) ? plugin.obj.lspServers : {};
  const desired = { command: resolved.command, ...(wiring.args.length ? { args: [...wiring.args] } : {}), extensionToLanguage: { ...wiring.extensions } };
  const existing = Object.hasOwn(servers, name) ? servers[name] : undefined;
  let serverStatus = 'add';
  if (existing === undefined) {
    const other = Object.entries(servers).find(([, v]) => isPlainObject(v) && lspCommandBase(v.command) === lspCommandBase(wiring.command));
    if (other) serverStatus = 'present';
  } else if (JSON.stringify(existing) === JSON.stringify(desired)) {
    serverStatus = 'unchanged';
  } else if (!force) {
    return {
      ...base,
      status: 'conflict',
      reason: `a different "${name}" server already exists`,
      existing: isPlainObject(existing) ? describe(existing.command, existing.args, home) : JSON.stringify(existing),
      proposed: describe(desired.command, desired.args, home),
    };
  } else {
    serverStatus = 'replace';
  }
  if (serverStatus === 'add' || serverStatus === 'replace' || plugin.obj.name !== HM_LSP_PLUGIN) {
    const nextServers = serverStatus === 'add' || serverStatus === 'replace' ? { ...servers, [name]: desired } : servers;
    files.push(
      fileChange(paths.plugin, plugin, {
        ...plugin.obj,
        name: HM_LSP_PLUGIN,
        description: plugin.obj.description || 'Language servers wired by harness-manager (hm install)',
        version: plugin.obj.version || '1.0.0',
        lspServers: nextServers,
      })
    );
  }
  // 2. The local marketplace that lists the plugin.
  const market = readConfig(paths.marketplace, home, { strictJson: true });
  if (!market.ok) return { ...base, status: 'error', reason: market.reason };
  const marketEntry = { name: HM_LSP_PLUGIN, source: `./plugins/${HM_LSP_PLUGIN}`, description: 'Language servers wired by hm install' };
  const listed = Array.isArray(market.obj.plugins) && market.obj.plugins.some((p) => p?.name === HM_LSP_PLUGIN && p?.source === marketEntry.source);
  if (!listed || market.obj.name !== HM_LSP_MARKETPLACE) {
    const others = Array.isArray(market.obj.plugins) ? market.obj.plugins.filter((p) => p?.name !== HM_LSP_PLUGIN) : [];
    files.push(
      fileChange(paths.marketplace, market, {
        ...market.obj,
        name: HM_LSP_MARKETPLACE,
        owner: isPlainObject(market.obj.owner) ? market.obj.owner : { name: 'harness-manager' },
        plugins: [...others, marketEntry],
      })
    );
  }
  // 3. User settings: register the marketplace and enable the plugin.
  const settings = readConfig(paths.settings, home, { strictJson: true });
  if (!settings.ok) return { ...base, status: 'error', reason: settings.reason };
  const s = settings.obj;
  const known = isPlainObject(s.extraKnownMarketplaces) ? s.extraKnownMarketplaces : {};
  const enabled = isPlainObject(s.enabledPlugins) ? s.enabledPlugins : {};
  const wantSource = { source: 'directory', path: paths.root };
  const curSource = known[HM_LSP_MARKETPLACE]?.source;
  if (curSource !== undefined && JSON.stringify(curSource) !== JSON.stringify(wantSource) && !force) {
    return { ...base, status: 'conflict', reason: `~/.claude/settings.json already has a different "${HM_LSP_MARKETPLACE}" marketplace`, existing: describe(JSON.stringify(curSource), [], home), proposed: describe(JSON.stringify(wantSource), [], home) };
  }
  if (enabled[HM_LSP_PLUGIN_KEY] === false && !force) {
    return { ...base, status: 'conflict', reason: `the ${HM_LSP_PLUGIN_KEY} plugin is turned off in ~/.claude/settings.json`, existing: 'disabled', proposed: 'enabled' };
  }
  if (curSource === undefined || JSON.stringify(curSource) !== JSON.stringify(wantSource) || enabled[HM_LSP_PLUGIN_KEY] !== true) {
    files.push(
      fileChange(paths.settings, settings, {
        ...s,
        extraKnownMarketplaces: { ...known, [HM_LSP_MARKETPLACE]: { ...(isPlainObject(known[HM_LSP_MARKETPLACE]) ? known[HM_LSP_MARKETPLACE] : {}), source: wantSource } },
        enabledPlugins: { ...enabled, [HM_LSP_PLUGIN_KEY]: true },
      })
    );
  }
  if (serverStatus === 'present' && files.length === 0) return { ...base, status: 'present', reason: 'already configured under another name' };
  if (files.length === 0) return { ...base, status: 'unchanged', reason: 'already configured' };
  const status = serverStatus === 'replace' ? 'replace' : 'add';
  const reason =
    serverStatus === 'add' ? `adds lspServers.${name} to the ${HM_LSP_PLUGIN} plugin` : serverStatus === 'replace' ? `replaces lspServers.${name}` : `enables the ${HM_LSP_PLUGIN} plugin`;
  return { ...base, status, reason, files };
}

/**
 * Plan wiring a catalog LSP into `harnessIds`. Reads files only; never writes.
 * Target `status`: add | replace | unchanged | present | conflict | unsupported | error.
 *
 * @param {any} entry Catalog LSP item (needs `id`).
 * @param {{ harnessIds: string[], homeDir?: string, cwd?: string | null, force?: boolean, forceIds?: Iterable<string>, env?: Record<string, string | undefined>, platform?: string, binDirs?: string[] }} opts
 */
export function planLspInstall(entry, opts) {
  const home = homeOf(opts);
  const wiring = getCatalogLspWiring(entry?.id);
  const empty = { serverName: null, command: null, targets: [], _ctx: null };
  if (!wiring) return { ok: false, code: 'NO_LSP_WIRING', error: `${entry?.name || entry?.id || 'Item'} has no harness LSP wiring in hm`, ...empty };
  const resolved = resolveLspBinary(wiring, { ...opts, homeDir: home });
  if (!resolved.ok) {
    return { ok: false, code: resolved.unsupported ? 'LSP_UNSUPPORTED' : 'LSP_BINARY_NOT_FOUND', error: resolved.reason, ...empty, serverName: wiring.serverName };
  }
  const forceIds = new Set(opts.forceIds || []);
  const ctx = { home, wiring, resolved, entryId: entry.id, cwd: opts.cwd };
  const targets = opts.harnessIds
    .map((id) => LSP_INSTALL_TARGETS.find((t) => t.id === id))
    .filter(Boolean)
    .map((t) => {
      const force = Boolean(opts.force) || forceIds.has(t.id);
      return t.id === 'opencode' ? planOpenCode(t, { ...ctx, force }) : planClaude(t, { ...ctx, force });
    });
  return { ok: true, code: null, error: null, serverName: wiring.serverName, command: tildePath(resolved.command, home), targets, _ctx: ctx };
}

/**
 * Atomic 0600 write of one planned file; creates missing parent directories with mode 0700.
 *
 * @feature config-writes
 * @boundary Writes one planned OpenCode or Claude Code LSP config file inside `root` with an atomic, hash-checked 0600 replace; refuses symlinked targets.
 */
export function writeLspConfigFile(root, file, signal, opts = {}) {
  if (isProjectPathWindowsMountInWsl(root, file.absPath, opts)) {
    return { ok: false, code: 'EACCES', error: `Refused to write LSP config onto a Windows-backed WSL mount: ${file.absPath}` };
  }
  if (file.expectedHash === null) {
    try {
      fs.mkdirSync(path.dirname(file.absPath), { recursive: true, mode: 0o700 });
    } catch (err) {
      return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
    }
  }
  return writeManagedFileAtomic(root, file.absPath, file.content, {
    expectedHash: file.expectedHash,
    mode: 0o600,
    preserveMode: false,
    tmpPrefix: '.hm-lsp-install',
    signal,
  });
}

/** Drop rendered content and absolute paths before output. */
const publicTarget = ({ files: _f, ...rest }) => rest;
export const publicLspPlan = (plan) => ({ serverName: plan.serverName, command: plan.command, harnesses: plan.targets.map(publicTarget) });

/**
 * Back up every existing file that will change (#259; `snapshot` throws to abort), then write.
 * @param {ReturnType<typeof planLspInstall>} plan
 * @param {{ snapshot: (paths: string[]) => Promise<string | null>, signal?: AbortSignal | null, onFileWritten?: (absPath: string, sha256: string) => void }} opts
 */
export async function applyLspInstallPlan(plan, opts) {
  const results = plan.targets.map((t) => ({ ...t }));
  const writes = results.filter((t) => (t.status === 'add' || t.status === 'replace') && t.files?.length);
  if (!plan.ok || writes.length === 0) return { ok: plan.ok && results.every((t) => t.status !== 'error'), backupId: null, targets: results.map(publicTarget) };
  const backupId = await opts.snapshot(writes.flatMap((t) => t.files.filter((f) => f.expectedHash !== null).map((f) => f.absPath)));
  const home = plan._ctx.home;
  for (const t of writes) {
    opts.signal?.throwIfAborted();
    let failed = null;
    for (const f of t.files) {
      const res = writeLspConfigFile(home, f, opts.signal);
      if (!res.ok) {
        failed = res.code === 'CONCURRENT_MODIFICATION' ? `${tildePath(f.absPath, home)} changed while hm was writing; run the command again` : tildifyText(String(res.error || res.code || 'write failed'), home);
        break;
      }
      if (typeof opts.onFileWritten === 'function') {
        opts.onFileWritten(path.resolve(f.absPath), crypto.createHash('sha256').update(String(f.content ?? ''), 'utf8').digest('hex'));
      }
    }
    Object.assign(t, failed ? { status: 'error', reason: failed } : { status: t.status === 'add' ? 'added' : 'replaced' });
  }
  return { ok: results.every((t) => t.status !== 'error'), backupId, targets: results.map(publicTarget) };
}

/**
 * Harness ids among `harnessIds` whose configs now run `command` (any server name).
 * @param {string} command Bare catalog command, e.g. `gopls`.
 */
export async function verifyLspInstall(command, harnessIds, opts) {
  const home = homeOf(opts);
  const base = lspCommandBase(command);
  const found = new Set();
  const { blocks } = mergeOpenCodeLspBlocks(openCodeConfigPaths({ homeDir: home, env: opts.env }));
  for (const { cfg } of blocks.values()) {
    if (isPlainObject(cfg) && cfg.disabled !== true && lspCommandBase(ocCommand(cfg)) === base) found.add('opencode');
  }
  if (findClaudeLspPluginForCommand(readClaudeInstalledLspServers(home, undefined, { cwd: opts.cwd }), command)) found.add('claude');
  try {
    const { invalidateInventoryCache } = await import('./inventory-cache.js');
    invalidateInventoryCache('ecosystem');
  } catch {
    // The TUI cache is an optimization; a stale entry refreshes on its own.
  }
  return harnessIds.filter((id) => found.has(id));
}

/**
 * The #259 pre-mutation snapshot for LSP config writes; throws when the backup fails, so nothing changes.
 * @param {AbortSignal | null | undefined} signal
 * @param {string} [action]
 */
export function requiredLspSnapshot(signal, action = 'install') {
  return async (paths) => {
    const { snapshotBeforeMutation } = await import('./auto-backup.js');
    const res = await snapshotBeforeMutation(action, paths, signal ? { signal } : {});
    signal?.throwIfAborted();
    if (!res.ok) {
      throw Object.assign(new Error(`Pre-mutation backup failed (${res.error || 'unknown error'}); no harness config was changed.`), {
        code: 'PRE_BACKUP_FAILED',
      });
    }
    return res.backupId;
  };
}

/**
 * Plan replacing the command of one configured LSP (`lsp-broken` fix). `format` is `opencode`
 * (`lsp.<key>.command`, string or array) or `claude-plugin` (`lspServers.<key>.command`).
 *
 * @param {{ configPath: string, format: 'opencode' | 'claude-plugin', key: string, command: string, homeDir: string }} opts
 */
export function planLspCommandRewrite(opts) {
  const home = homeOf(opts);
  const abs = path.resolve(opts.configPath);
  const read = readConfig(abs, home, { strictJson: opts.format === 'claude-plugin' });
  if (!read.ok) return { ok: false, error: read.reason };
  if (!read.exists) return { ok: false, error: `${tildePath(abs, home)} no longer exists` };
  const rootKey = opts.format === 'opencode' ? 'lsp' : 'lspServers';
  const map = read.obj[rootKey];
  const cfg = isPlainObject(map) && Object.hasOwn(map, opts.key) ? map[opts.key] : null;
  if (!isPlainObject(cfg)) return { ok: false, error: `${rootKey}.${opts.key} is no longer in ${tildePath(abs, home)}` };
  const before = opts.format === 'opencode' ? ocCommand(cfg) : cfg.command;
  if (typeof before !== 'string') return { ok: false, error: `${rootKey}.${opts.key} has no command` };
  const command = opts.format === 'opencode' && Array.isArray(cfg.command) ? [opts.command, ...cfg.command.slice(1)] : opts.command;
  const next = { ...read.obj, [rootKey]: { ...map, [opts.key]: { ...cfg, command } } };
  return {
    ok: true,
    before: tildifyText(before, home),
    after: tildifyText(opts.command, home),
    path: tildePath(abs, home),
    file: fileChange(abs, read, next),
  };
}

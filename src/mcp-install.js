// Register a catalog MCP server into user-level harness MCP configs (#613).
// Reuses the mcp-sync renderers (JSON + Codex TOML) and the hash-guarded atomic writer; the caller
// supplies the #259 pre-mutation backup so the CLI and the TUI can apply their own failure policy.

import { openCodeServers } from './opencode-mcp.js';
import { jsoncAstToPlain, parseUniqueJsoncWithSpans } from './jsonc.js';
import { hmLauncherMode, resolveHmLauncher } from './mcp-hm-launcher.js';
import { resolveLocalPathSafe } from './ecosystem/shared.js';
import os from 'node:os';
import path from 'node:path';
import { catalogConfigToServerDef, validateMcpCatalogConfig } from './mcp-catalog-config.js';
import {
  extractCanonicalServersFromJson,
  inspectMcpServerForSecrets,
  MCP_SYNC_TARGETS,
  parseServersFromTarget,
  renderMcpTargetContent,
  roundTripServerThroughTarget,
} from './sync/mcp-sync.js';
import { DEFAULT_OPENCODE_CONFIG } from './opencode-config.js';
import { LAYER_ERROR, readOpenCodeLayer } from './sync/opencode-layer.js';
import { assertSafeProjectPath, readFileUtf8Safe, writeManagedFileAtomic } from './sync/drift-store.js';
import { redactSecretsText } from './redaction.js';
import { antigravityMcpPaths, resolveMcpInstallTargetPath, resolveOpenCodeMcpConfig } from './ecosystem/mcp-paths.js';

/**
 * Harness MCP configs that `hm install <mcp-id>` can write, relative to the home directory. The paths
 * match the ones `scanHarnessConfigsAndMcps` reads, so a rescan sees every write at once.
 */
export const MCP_INSTALL_TARGETS = Object.freeze([
  Object.freeze({ id: 'claude', label: 'Claude Code', format: 'claude-json', rel: ['.claude.json'], detect: ['.claude'] }),
  Object.freeze({ id: 'codex', label: 'Codex CLI', format: 'codex-toml', rel: ['.codex', 'config.toml'], detect: ['.codex'] }),
  // `~/.gemini` alone also exists for Antigravity users, so Gemini needs its settings file or its CLI.
  Object.freeze({ id: 'gemini', label: 'Gemini CLI', format: 'gemini-json', rel: ['.gemini', 'settings.json'], detect: null }),
  Object.freeze({ id: 'agy', label: 'Antigravity', format: 'gemini-json', rel: ['.gemini', 'config', 'mcp_config.json'], detect: ['.gemini', 'antigravity-cli'] }),
  Object.freeze({ id: 'cursor', label: 'Cursor', format: 'cursor-json', rel: ['.cursor', 'mcp.json'], detect: ['.cursor'] }),
  Object.freeze({ id: 'opencode', label: 'OpenCode', format: 'opencode-json', rel: ['.config', 'opencode', DEFAULT_OPENCODE_CONFIG], detect: ['.config', 'opencode'] }),
]);

// These clients use the same mcpServers shape, but are outside catalog installation.
export const HM_MCP_TARGETS = Object.freeze([
  ...MCP_INSTALL_TARGETS,
  Object.freeze({ id: 'windsurf', label: 'Windsurf', format: 'claude-json', rel: ['.codeium', 'windsurf', 'mcp_config.json'], detect: ['.codeium', 'windsurf'] }),
  Object.freeze({ id: 'cline', label: 'Cline', format: 'claude-json', rel: ['.cline', 'data', 'settings', 'cline_mcp_settings.json'], detect: ['.cline'] }),
]);

export const MCP_INSTALL_HARNESS_IDS = Object.freeze(MCP_INSTALL_TARGETS.map((t) => t.id));

/** @type {Map<string, typeof MCP_INSTALL_HARNESS_IDS[number]>} */
const ALIASES = new Map([['agy', 'agy'], ['antigravity', 'agy']]);
for (const t of MCP_SYNC_TARGETS) {
  ALIASES.set(t.id, t.id);
  for (const a of t.aliases) ALIASES.set(a, t.id);
}

const homeOf = (opts) => path.resolve(opts?.homeDir || os.homedir());

/** @returns {any} an mcp-sync target definition for a home-level config. */
function targetDefFor(t, displayPath = `~/${t.rel.join('/')}`) {
  // `relPath` only labels errors; `~/` or `$ENV_VAR/...` keeps usernames out of messages and JSON.
  return { id: t.id, label: t.label, format: t.format, relPath: displayPath, aliases: [] };
}

/** @param {Record<string, any>} [opts] */
function pathOptsOf(opts) {
  return {
    ...(opts?.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(opts?.env ? { env: opts.env } : {}),
    ...(opts?.codexHome ? { codexHome: opts.codexHome } : {}),
    ...(opts?.xdgConfigHome ? { xdgConfigHome: opts.xdgConfigHome } : {}),
  };
}

function isPresent(p) {
  return resolveLocalPathSafe(p, { rejectProtectedAuth: false }).ok;
}

/**
 * Parse a `--harnesses` list. Accepts ids and the mcp-sync aliases (`claude-code`, `codex-cli`, ...).
 *
 * @param {string | null | undefined} raw
 * @returns {{ ids: string[], unknown: string[] }}
 */
export function parseMcpHarnessList(raw, local = false) {
  const ids = [];
  const unknown = [];
  for (const part of String(raw || '').split(',')) {
    const key = part.trim().toLowerCase();
    if (!key) continue;
    if (local && (key === 'windsurf' || key === 'cline')) {
      if (!ids.includes(key)) ids.push(key);
      continue;
    }
    const id = ALIASES.get(key);
    if (!id || !MCP_INSTALL_HARNESS_IDS.includes(id)) unknown.push(part.trim());
    else if (!ids.includes(id)) ids.push(id);
  }
  return { ids, unknown };
}

/**
 * MCP-capable harnesses hm can configure, each marked `detected` when its CLI is installed or its
 * config file/directory exists. Paths are shown as `~/...` (or `$CODEX_HOME/...`, `$XDG_CONFIG_HOME/...`).
 *
 * @param {{ homeDir?: string, env?: Record<string, string | undefined>, codexHome?: string, xdgConfigHome?: string, installedHarnessIds?: Iterable<string> }} [opts]
 */
export function detectMcpInstallHarnesses(opts = {}, local = false) {
  const installed = new Set([...(opts.installedHarnessIds || [])].map((id) => String(id).toLowerCase()));
  return (local ? HM_MCP_TARGETS : MCP_INSTALL_TARGETS).map((t) => {
    const loc = resolveMcpInstallTargetPath(t, opts);
    const detected =
      installed.has(t.id) || (t.id === 'agy' && isPresent(antigravityMcpPaths(loc.home)[1])) ||
      isPresent(loc.absPath) || (loc.detectPath !== null && isPresent(loc.detectPath));
    return { id: t.id, label: t.label, path: loc.displayPath, detected };
  });
}

const SERVER_FIELDS = ['transport', 'command', 'args', 'url', 'env', 'headers', 'cwd', 'disabled'];
const sameServer = (a, b) => SERVER_FIELDS.every((k) => JSON.stringify(a?.[k] ?? null) === JSON.stringify(b?.[k] ?? null));

/** Replace the home directory with `~` so messages and JSON never name the user. */
const tildify = (text, home) => {
  const str = String(text ?? '');
  if (!home) return str;
  let out = '';
  let from = 0;
  for (let at = str.indexOf(home); at !== -1; at = str.indexOf(home, at + home.length)) {
    const next = str[at + home.length];
    // Only a whole path component: `/home/ann` must not turn `/home/anna` into `~a`.
    if (next !== undefined && next !== '/' && next !== '\\' && /[\w.-]/.test(next)) continue;
    out += `${str.slice(from, at)}~`;
    from = at + home.length;
  }
  return out + str.slice(from);
};

// A long letters-and-digits token with no path or URL shape reads as a credential (`srv <token>`).
const looksLikeBareToken = (arg) => arg.length >= 20 && /[A-Za-z]/.test(arg) && /\d/.test(arg) && /^[\w+=-]+$/.test(arg);

/**
 * One-line description of a server for a conflict prompt. Env values are never shown (only names),
 * secrets in args or URLs are redacted, and the home directory reads as `~`.
 */
export function describeMcpServer(s, home = os.homedir()) {
  if (!s) return '(none)';
  const args = (s.args || []).map((a) => (looksLikeBareToken(String(a)) ? '[REDACTED]' : a));
  const main = s.transport === 'stdio' ? [s.command, ...args].filter(Boolean).join(' ') : `${s.transport} ${s.url || ''}`;
  const env = s.env ? Object.keys(s.env) : [];
  return tildify(redactSecretsText(`${main}${env.length ? ` (env: ${env.join(', ')})` : ''}${s.disabled ? ' [disabled]' : ''}`), home);
}

/**
 * The server hm would write for a catalog MCP entry, or the reason it cannot.
 *
 * @param {any} entry Catalog/Discover MCP item.
 * @param {{ env?: Record<string, string | undefined> }} [opts]
 */
export function resolveCatalogMcpServer(entry, opts = {}) {
  const checked = validateMcpCatalogConfig(entry?.mcpConfig);
  if (!checked.ok) {
    return { ok: false, code: 'NO_MCP_CONFIG', error: `${entry?.name || entry?.id || 'Item'} has no valid mcpConfig: ${checked.errors[0]}` };
  }
  const cfg = checked.value;
  // Only required variables become `${NAME}` references: some harnesses refuse a config that names an
  // unset variable, so an optional one stays a hint.
  const server = catalogConfigToServerDef({ ...cfg, envVars: cfg.envVars.filter((e) => e.required) });
  const secrets = inspectMcpServerForSecrets(server.name, server);
  if (!secrets.safe) {
    return { ok: false, code: 'SECRET_REFUSED', error: `Refused mcpConfig for ${server.name}: plaintext secret in ${secrets.findings.map((f) => f.field).join(', ')}` };
  }
  const env = opts.env || process.env;
  const envVars = cfg.envVars.map((e) => ({ ...e, set: typeof env[e.name] === 'string' && env[e.name] !== '' }));
  const names = new Set([server.name, ...(Array.isArray(entry?.mcpNames) ? entry.mcpNames : [])].map((n) => String(n).toLowerCase()));
  return { ok: true, server, envVars, names };
}

/**
 * Plan one harness target: read it once, classify the existing entry, render the new content.
 * `status`: `add` | `replace` | `unchanged` | `present` (configured under an alias) | `conflict` | `unsupported` | `error`.
 */
function planTarget(t, resolved, opts) {
  const loc = resolveMcpInstallTargetPath(t, opts);
  return warnIfAmbiguous(planRegistration(t, resolved, opts, loc), loc.warning);
}

function readTarget({ absPath, rootDir }) {
  const safe = assertSafeProjectPath(rootDir, absPath);
  if (!safe.ok) return { ok: false, error: 'Refused unsafe path or symlink', exists: false, content: null, sha256: null };
  return readFileUtf8Safe(absPath, { allowSymlink: false });
}

// Validate the client's actual command shape before the sync parser normalizes it.
function invalidHmCommand(t, entry) {
  if (entry === undefined) return false;
  const strings = (args) => Array.isArray(args) && args.every((a) => typeof a === 'string');
  if (t.id === 'opencode') {
    return entry?.type !== 'local' || !strings(entry.command) || !entry.command.length || entry.args !== undefined;
  }
  return typeof entry?.command !== 'string' || entry.command.trim() !== entry.command ||
    (entry.args !== undefined && !strings(entry.args));
}

function ambiguousJson(t, content) {
  if (t.format === 'codex-toml' || !content?.trim()) return false;
  try {
    const doc = jsoncAstToPlain(parseUniqueJsoncWithSpans(content));
    const map = t.id === 'opencode' ? openCodeServers(doc.mcp) : doc.mcpServers;
    return invalidHmCommand(t, map?.hm);
  } catch {
    return true;
  }
}

// Read only known user-level targets, with the same path and layer guards used for edits.
export function readHmRegistration(t, opts = {}) {
  const loc = resolveMcpInstallTargetPath(t, opts);
  const read = readTarget(loc);
  const base = { path: loc.absPath, hash: read.sha256, server: null, layered: false };
  if (!read.ok || ambiguousJson(t, read.content)) return { ...base, status: 'invalid' };
  const parsed = read.content?.trim() ? parseServersFromTarget(targetDefFor(t), read.content) : null;
  const layer = readOpenCodeLayer(loc.rootDir, loc.absPath);
  if (!layer || (parsed && (!parsed.ok || parsed.errors.length))) return { ...base, status: 'invalid' };
  const lower = extractCanonicalServersFromJson({ servers: layer.servers }, { dialect: t.format });
  const active = parsed?.servers.find((s) => s.name === 'hm');
  const inherited = lower.find((s) => s.name === 'hm');
  if (!active && inherited && invalidHmCommand(t, layer.servers.hm)) return { ...base, status: 'invalid' };
  const server = active || inherited;
  const owner = !active && inherited ? { path: path.join(path.dirname(loc.absPath), 'opencode.json'), hash: layer.hash } : {};
  return { ...base, ...owner, layered: Boolean(inherited), server, status: !server ? 'absent' : server.disabled ? 'disabled' : 'present' };
}

function warnIfAmbiguous(result, warning) {
  if (warning) result.reason += ` Warning: ${warning}`;
  return result;
}

function planRegistration(t, resolved, opts, loc) {
  const { home, absPath: abs, rootDir, displayPath } = loc;
  const def = targetDefFor(t, displayPath);
  const base = { id: t.id, label: t.label, path: def.relPath, absPath: abs, rootDir };
  const read = readTarget(loc);
  if (!read.ok) return { ...base, status: 'error', reason: tildify(String(read.error || 'unreadable').replace(abs, def.relPath), home) };
  const content = read.exists ? read.content : null;
  const parsed = content && content.trim() ? parseServersFromTarget(def, content) : { ok: true, servers: [] };
  if (!parsed.ok) return { ...base, status: 'error', reason: tildify(parsed.error || 'unparseable config', home) };
  const layer = readOpenCodeLayer(rootDir, abs);
  if (!layer) return { ...base, status: 'error', reason: LAYER_ERROR };
  const lower = extractCanonicalServersFromJson({ servers: layer.servers }, { dialect: t.format });
  if (resolved.local && (parsed.errors?.length || ambiguousJson(t, content) || lower.some((s) => s.name === 'hm'))) {
    return { ...base, status: 'error', reason: 'Invalid or ambiguous hm registration. Check the config and any sibling OpenCode file.' };
  }
  const effective = [...parsed.servers, ...lower];
  const { server } = resolved;
  const exact = effective.find((s) => s.name === server.name) || null;
  const alias = exact ? null : effective.find((s) => resolved.names.has(s.name.toLowerCase()));
  if (alias) return { ...base, status: 'present', reason: `already configured as "${alias.name}"` };
  const desired = roundTripServerThroughTarget(def, server);
  if (!desired) return { ...base, status: 'unsupported', reason: `${t.label} cannot represent this server` };
  if (exact && sameServer(exact, desired)) return { ...base, status: 'unchanged', reason: 'already configured' };
  const winProblem = resolved.local ? null : windowsLaunchProblem(server, opts);
  if (winProblem) return { ...base, status: 'unsupported', reason: winProblem };
  if (exact && !opts.force) {
    return {
      ...base,
      status: 'conflict',
      reason: `a different "${server.name}" server already exists`,
      existing: describeMcpServer(exact, home),
      proposed: describeMcpServer(desired, home),
    };
  }
  const initial = resolved.local && t.id === 'opencode' && !content?.trim() ? '{"mcp":{"servers":{}}}' : content;
  const rendered = renderMcpTargetContent(def, initial, [server], { preserveJsonc: resolved.local });
  if (rendered.code === 'JSONC_COMMENTS_PRESENT') {
    // The sync renderer's hint names `hm mcp sync` flags; give the install-specific way out instead.
    return { ...base, status: 'error', reason: `${def.relPath} has comments that a rewrite would drop; remove them or add "${server.name}" by hand` };
  }
  if (!rendered.ok || rendered.content === null || !rendered.written.includes(server.name)) {
    return { ...base, status: 'error', reason: tildify(rendered.error || rendered.warnings[0] || 'render failed', home) };
  }
  if (resolved.local) {
    const check = parseServersFromTarget(def, rendered.content);
    if (!check.ok || check.errors.length || !sameServer(check.servers.find((s) => s.name === 'hm'), desired)) {
      return { ...base, status: 'error', reason: 'Could not preserve the requested hm launcher.' };
    }
  }
  return {
    ...base,
    status: exact ? 'replace' : 'add',
    reason: exact ? 'replaces the existing entry' : 'adds a new entry',
    ...(exact ? { existing: describeMcpServer(exact, home), proposed: describeMcpServer(desired, home) } : {}),
    content: rendered.content,
    expectedHash: read.exists ? read.sha256 : null,
    layerHash: layer.hash,
  };
}

/**
 * Plan registering `entry` into `harnessIds`. Reads files only; never writes.
 *
 * @param {any} entry Catalog/Discover MCP item.
 * @param {{ harnessIds: string[], homeDir?: string, force?: boolean, forceIds?: Iterable<string>, env?: Record<string, string | undefined>, platform?: string }} opts
 *   `force` replaces a conflicting same-name entry in every target; `forceIds` only in the listed ones.
 */
export function planMcpInstall(entry, opts) {
  return planResolvedInstall(resolveCatalogMcpServer(entry, opts), opts);
}

/** @param {any} resolved @param {Parameters<typeof planMcpInstall>[1]} opts */
function planResolvedInstall(resolved, opts) {
  if (!resolved.ok) {
    return { ok: false, code: resolved.code, error: resolved.error, serverName: null, envVars: [], targets: [], _resolved: null, _opts: {} };
  }
  const forceIds = new Set(opts.forceIds || []);
  const targets = opts.harnessIds
    .map((id) => (resolved.local ? HM_MCP_TARGETS : MCP_INSTALL_TARGETS).find((t) => t.id === id))
    .filter(Boolean)
    .map((t) => planTarget(t, resolved, { ...opts, force: Boolean(opts.force) || forceIds.has(t.id) }));
  return {
    ok: true,
    code: null,
    error: null,
    serverName: resolved.server.name,
    envVars: resolved.envVars,
    targets,
    _resolved: resolved,
    _opts: { platform: opts.platform, ...pathOptsOf(opts) },
  };
}

/**
 * Write every `add`/`replace` target of `plan`. `snapshot(paths)` runs once, before the first write,
 * with every existing file that will change (the #259 pre-mutation backup); it throws to abort.
 * A target whose file changed since the plan is re-planned once with the same decision.
 *
 * @feature config-writes
 * @boundary Writes MCP server entries into user-level harness configs (~/.claude.json, ~/.codex/config.toml or $CODEX_HOME/config.toml, ~/.gemini/settings.json, ~/.gemini/config/mcp_config.json, ~/.cursor/mcp.json, ~/.config/opencode/opencode.json[c] or $XDG_CONFIG_HOME/opencode/opencode.json[c]) with hash-guarded atomic 0600 writes after one pre-mutation backup; env values are written only as ${VAR} references.
 * @param {ReturnType<typeof planMcpInstall>} plan
 * @param {{ snapshot: (paths: string[]) => Promise<string | null>, homeDir?: string, env?: Record<string, string | undefined>, codexHome?: string, xdgConfigHome?: string, signal?: AbortSignal | null }} opts
 */
export async function applyMcpInstallPlan(plan, opts) {
  const results = plan.targets.map((t) => ({ ...t }));
  const writes = results.filter((t) => t.status === 'add' || t.status === 'replace');
  if (!plan.ok || writes.length === 0) {
    return { ok: plan.ok && results.every((t) => t.status !== 'error'), backupId: null, targets: results.map(publicTarget) };
  }
  const backupId = await opts.snapshot(writes.filter((t) => t.expectedHash !== null).map((t) => t.absPath));
  const home = homeOf(opts);
  const replanPathOpts = { ...plan._opts, ...pathOptsOf(opts) };
  for (const t of writes) {
    opts.signal?.throwIfAborted();
    let cur = t;
    /** @type {{ ok: boolean, code?: string | null, error?: string | null }} */
    let res = writeTarget(cur, opts.signal);
    if (!res.ok && res.code === 'CONCURRENT_MODIFICATION' && !plan._resolved.local) {
      // Another process changed the file after the plan: re-plan once with the same decision.
      const def = MCP_INSTALL_TARGETS.find((x) => x.id === t.id);
      cur = planTarget(def, plan._resolved, { ...replanPathOpts, force: t.status === 'replace' });
      if (cur.status === 'replace' && cur.existing !== t.existing) {
        // The entry the user agreed to replace is not the one on disk any more.
        cur = { ...cur, status: 'conflict', reason: `"${plan.serverName}" changed while hm was writing; kept it` };
      } else if (t.expectedHash === null && cur.expectedHash !== null && (cur.status === 'add' || cur.status === 'replace')) {
        // The file did not exist when the backup ran: back it up before replacing it.
        await opts.snapshot([cur.absPath]);
      }
      res = cur.status === 'add' || cur.status === 'replace' ? writeTarget(cur, opts.signal) : { ok: true, code: null };
    }
    const wrote = cur.status === 'add' || cur.status === 'replace';
    Object.assign(t, cur, res.ok
      ? { status: wrote ? (cur.status === 'add' ? 'added' : 'replaced') : cur.status }
      : { status: 'error', reason: tildify(String(res.error || res.code || 'write failed').replaceAll(t.absPath, t.path), home) });
  }
  return { ok: results.every((t) => t.status !== 'error'), backupId, targets: results.map(publicTarget) };
}

/**
 * Native Windows harnesses start stdio servers without a shell, and a shell cannot be added safely
 * (`cmd /c` resolves names in the working directory first). An npm `.cmd` shim therefore never starts;
 * only a real `<command>.exe` on PATH does (e.g. `uv tool install` servers).
 */
function windowsLaunchProblem(server, opts) {
  if ((opts.platform || process.platform) !== 'win32' || server.transport !== 'stdio') return null;
  const env = opts.env || process.env;
  const pathVar = env.PATH ?? env.Path ?? '';
  const exe = /\.exe$/i.test(server.command) ? server.command : `${server.command}.exe`;
  if (String(pathVar).split(';').some((dir) => dir && path.isAbsolute(dir) && isPresent(path.join(dir, exe)))) return null;
  return `${exe} is not on PATH; Windows harnesses cannot start an npm .cmd shim without a shell, so add this server by hand (see docs/mcp-server.md, "Windows .cmd shim")`;
}

function writeTarget(t, signal) {
  if (t.id === 'opencode' && (resolveOpenCodeMcpConfig(path.dirname(t.absPath)).file !== t.absPath ||
      readOpenCodeLayer(t.rootDir, t.absPath)?.hash !== t.layerHash)) {
    return { ok: false, code: 'TARGET_CHANGED', error: 'Active OpenCode config changed. Run the command again.' };
  }
  return writeManagedFileAtomic(t.rootDir, t.absPath, t.content, {
    expectedHash: t.expectedHash,
    mode: 0o600,
    preserveMode: false,
    tmpPrefix: '.hm-mcp-install',
    signal,
  });
}

/** Drop rendered content, hashes and absolute paths (which name the user) before output. */
function publicTarget(t) {
  const { content: _c, expectedHash: _h, layerHash: _layer, absPath: _a, rootDir: _r, ...rest } = t;
  return rest;
}

/** Plan targets without the private fields, for `--dry-run` output. */
export function publicPlan(plan) {
  return {
    serverName: plan.serverName,
    envVars: plan.envVars,
    harnesses: plan.targets.map(publicTarget),
  };
}

/**
 * Re-scan harness MCP configs and report which of `harnessIds` now hold the server (or an alias).
 *
 * @param {Set<string>} names Lower-cased server name and catalog aliases.
 * @param {string[]} harnessIds
 * @param {{ homeDir?: string, env?: Record<string, string | undefined>, codexHome?: string, xdgConfigHome?: string }} [opts]
 */
export async function verifyMcpInstall(names, harnessIds, opts = {}) {
  const { scanHarnessConfigsAndMcps } = await import('./ecosystem/mcp.js');
  const scanParams = {};
  if (opts.homeDir) scanParams.homeDir = opts.homeDir;
  if (opts.env || opts.codexHome || opts.xdgConfigHome) {
    scanParams.opts = {
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.codexHome ? { codexHome: opts.codexHome } : {}),
      ...(opts.xdgConfigHome ? { xdgConfigHome: opts.xdgConfigHome } : {}),
    };
  }
  const { mcpServers } = scanHarnessConfigsAndMcps(scanParams);
  const found = new Set(
    mcpServers.filter((s) => names.has(String(s.name).toLowerCase())).map((s) => String(s.harnessId || '').toLowerCase())
  );
  try {
    const { invalidateInventoryCache } = await import('./inventory-cache.js');
    invalidateInventoryCache('ecosystem');
  } catch {
    // The TUI cache is an optimization; a stale entry refreshes on its own.
  }
  return harnessIds.filter((id) => found.has(id));
}

/**
 * The #259 pre-mutation snapshot for harness MCP config writes. It throws when the backup fails, so no
 * config changes; unlike other commands, `--force` does not skip it (`--force` means "replace" here).
 *
 * @param {AbortSignal | null | undefined} signal
 * @param {{ homeDir?: string, extraAllowedRoots?: string[], action?: 'install' | 'uninstall' }} [opts]
 * @returns {(paths: string[]) => Promise<string | null>}
 */
export function requiredMcpSnapshot(signal, opts = {}) {
  return async (paths) => {
    const { snapshotBeforeMutation } = await import('./auto-backup.js');
    const snapOpts = {
      ...(signal ? { signal } : {}),
      ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
      ...(opts.extraAllowedRoots?.length ? { extraAllowedRoots: opts.extraAllowedRoots } : {}),
    };
    const res = await snapshotBeforeMutation(opts.action || 'install', paths, snapOpts);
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
 * Plan, back up, write and verify in one call, streaming one line per harness (TUI install flow).
 * Conflicting same-name entries are kept unless `force`; a failed backup aborts before any write.
 *
 * @feature config-writes
 * @boundary Registers a catalog MCP server into the selected user-level harness configs after one #259 pre-mutation snapshot; never replaces an existing same-name entry without force and never writes env values.
 * @param {any} entry
 * @param {string[]} harnessIds
 * @param {{ onLine?: (line: string, isErr?: boolean) => void, signal?: AbortSignal | null, force?: boolean, homeDir?: string, env?: Record<string, string | undefined>, codexHome?: string, xdgConfigHome?: string, snapshot?: (paths: string[]) => Promise<string | null> }} [opts]
 */
export async function runMcpConfigure(entry, harnessIds, opts = {}) {
  const onLine = opts.onLine || (() => {});
  const pathOpt = pathOptsOf(opts);
  const plan = planMcpInstall(entry, { harnessIds, force: Boolean(opts.force), ...pathOpt });
  if (!plan.ok) {
    onLine(plan.error || 'Invalid mcpConfig', true);
    return { ok: false, harnesses: [] };
  }
  const extraAllowedRoots = [...new Set(plan.targets.map((t) => t.rootDir).filter(Boolean))];
  const snapshot = opts.snapshot || requiredMcpSnapshot(opts.signal, { ...(opts.homeDir ? { homeDir: opts.homeDir } : {}), extraAllowedRoots });
  onLine(`\n=== Registering MCP server "${plan.serverName}" ===`, false);
  let applied;
  try {
    applied = await applyMcpInstallPlan(plan, { snapshot, signal: opts.signal || null, ...pathOpt });
  } catch (err) {
    if (opts.signal?.aborted || err?.name === 'AbortError') throw err;
    onLine(String(err?.message || err), true);
    return { ok: false, harnesses: [] };
  }
  const verified = await verifyMcpInstall(plan._resolved.names, harnessIds, pathOpt);
  for (const t of applied.targets) {
    onLine(`${t.label}: ${t.status} (${t.path}: ${t.reason})`, t.status === 'error');
  }
  if (applied.targets.some((t) => t.status === 'conflict')) {
    onLine(`Kept existing entries marked "conflict". Run 'hm install ${entry.id} --force' to replace them.`, false);
  }
  for (const e of plan.envVars.filter((v) => !v.set)) {
    onLine(`${e.required ? 'Set' : 'Optional:'} ${e.name}${e.description ? ` (${e.description})` : ''}`, false);
  }
  return { ok: applied.ok, harnesses: applied.targets.map((t) => ({ ...t, configured: verified.includes(t.id) })) };
}

// --- #614: de-register a catalog MCP server -------------------------------------------------------

const MCP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Lower-cased names a catalog MCP entry may be registered under: its `mcpConfig.serverName` and its
 * `mcpNames` aliases. Names that are not plain identifiers are dropped.
 *
 * @param {any} entry
 * @returns {Set<string>}
 */
export function catalogMcpNames(entry) {
  const raw = [entry?.mcpConfig?.serverName, ...(Array.isArray(entry?.mcpNames) ? entry.mcpNames : [])];
  return new Set(raw.filter((n) => typeof n === 'string' && MCP_NAME_RE.test(n)).map((n) => n.toLowerCase()));
}

/**
 * Plan one harness target for removal: read it once, find every entry registered under one of `names`,
 * render the content without them. `status`: `remove` | `absent` | `error`.
 */
function planRemoveTarget(t, names, opts) {
  const loc = resolveMcpInstallTargetPath(t, opts);
  return warnIfAmbiguous(planRemoval(t, names, loc, opts.local), loc.warning);
}

function planRemoval(t, names, loc, local = false) {
  const { home, absPath: abs, rootDir, displayPath } = loc;
  const def = targetDefFor(t, displayPath);
  const base = { id: t.id, label: t.label, path: def.relPath, absPath: abs, rootDir };
  const read = readTarget(loc);
  if (!read.ok) return { ...base, status: 'error', reason: tildify(String(read.error || 'unreadable').replace(abs, def.relPath), home) };
  const layer = readOpenCodeLayer(rootDir, abs);
  if (!layer) return { ...base, status: 'error', reason: LAYER_ERROR };
  if (Object.keys(layer.servers).some((name) => names.has(name.trim().toLowerCase()))) {
    return { ...base, status: 'error', reason: 'Remove the server from opencode.json by hand first. It can stay active after removal from opencode.jsonc.' };
  }
  if (!read.exists || !read.content.trim()) return { ...base, status: 'absent', reason: 'no config file', servers: [] };
  const parsed = parseServersFromTarget(def, read.content);
  if (!parsed.ok) return { ...base, status: 'error', reason: tildify(parsed.error || 'unparseable config', home) };
  if (local && (ambiguousJson(t, read.content) || parsed.errors.length || parsed.servers.some((s) => names.has(s.name.toLowerCase()) && !hmLauncherMode(s)))) {
    return { ...base, status: 'error', reason: 'Cannot safely remove this hm registration.' };
  }
  const servers = parsed.servers.map((s) => s.name).filter((n) => names.has(String(n).toLowerCase()));
  if (servers.length === 0) return { ...base, status: 'absent', reason: 'not registered', servers };
  const rendered = renderMcpTargetContent(def, read.content, [], { removeNames: servers, preserveJsonc: local });
  if (rendered.code === 'JSONC_COMMENTS_PRESENT') {
    return { ...base, status: 'error', reason: `${def.relPath} has comments that a rewrite would drop; remove them or delete "${servers[0]}" by hand`, servers };
  }
  if (!rendered.ok || rendered.content === null) {
    return { ...base, status: 'error', reason: tildify(rendered.error || rendered.warnings[0] || 'render failed', home), servers };
  }
  const left = parseServersFromTarget(def, rendered.content);
  if (!left.ok || left.servers.some((s) => servers.includes(s.name))) {
    // Codex inline tables (`mcp_servers = { ... }`) are not rewritten by the TOML updater.
    return { ...base, status: 'error', reason: `could not remove "${servers[0]}" from ${def.relPath}; delete it by hand`, servers };
  }
  return { ...base, status: 'remove', reason: `removes ${servers.map((s) => `"${s}"`).join(', ')}`, servers, content: rendered.content, expectedHash: read.sha256, layerHash: layer.hash };
}

/**
 * Plan removing a catalog MCP server from `harnessIds` (default: every supported harness). Reads only.
 *
 * @param {any} entry
 * @param {{ harnessIds?: string[], homeDir?: string, env?: Record<string, string | undefined>, codexHome?: string, xdgConfigHome?: string }} [opts]
 */
export function planMcpUninstall(entry, opts = {}) {
  return planNamedRemoval(catalogMcpNames(entry), opts, false);
}

function planNamedRemoval(names, opts, local) {
  const targetsForCommand = local ? HM_MCP_TARGETS : MCP_INSTALL_TARGETS;
  const ids = Array.isArray(opts.harnessIds) ? opts.harnessIds : targetsForCommand.map((t) => t.id);
  const targets = names.size === 0
    ? []
    : ids.map((id) => targetsForCommand.find((t) => t.id === id))
      .filter(Boolean).map((t) => planRemoveTarget(t, names, { ...opts, local }));
  return { names, targets, _opts: pathOptsOf(opts), local };
}

// No catalog id, URL or server definition can opt in to the built-in provider.
export function planHmInstall(opts) {
  const { server, warning, error } = resolveHmLauncher(opts.allowWrite === true);
  const resolved = { ok: Boolean(server), code: 'UNSAFE_LAUNCHER', error, local: true, server, names: new Set(['hm']), envVars: [] };
  return { ...planResolvedInstall(resolved, opts), warning };
}

export function planHmUninstall(opts) {
  return planNamedRemoval(new Set(['hm']), opts, true);
}

/**
 * Write every `remove` target after one #259 snapshot of the files that change. A file changed since
 * the plan is re-planned once.
 *
 * @feature config-writes
 * @boundary Removes catalog MCP server entries from user-level harness configs (~/.claude.json, ~/.codex/config.toml or $CODEX_HOME/config.toml, ~/.gemini/settings.json, ~/.gemini/config/mcp_config.json, ~/.cursor/mcp.json, ~/.config/opencode/opencode.json[c] or $XDG_CONFIG_HOME/opencode/opencode.json[c]) with hash-guarded atomic 0600 writes after one pre-mutation backup; unrelated entries and settings are kept.
 * @param {ReturnType<typeof planMcpUninstall>} plan
 * @param {{ snapshot: (paths: string[]) => Promise<string | null>, homeDir?: string, env?: Record<string, string | undefined>, codexHome?: string, xdgConfigHome?: string, signal?: AbortSignal | null }} opts
 */
export async function applyMcpUninstallPlan(plan, opts) {
  const results = plan.targets.map((t) => ({ ...t }));
  const writes = results.filter((t) => t.status === 'remove');
  if (writes.length === 0) return { ok: results.every((t) => t.status !== 'error'), backupId: null, targets: results.map(publicTarget) };
  const backupId = await opts.snapshot(writes.map((t) => t.absPath));
  const home = homeOf(opts);
  const replanPathOpts = { ...plan._opts, ...pathOptsOf(opts) };
  for (const t of writes) {
    opts.signal?.throwIfAborted();
    let cur = t;
    /** @type {{ ok: boolean, code?: string | null, error?: string | null }} */
    let res = writeTarget(cur, opts.signal);
    if (!res.ok && res.code === 'CONCURRENT_MODIFICATION' && !plan.local) {
      cur = planRemoveTarget(MCP_INSTALL_TARGETS.find((x) => x.id === t.id), plan.names, replanPathOpts);
      // The first backup holds the file before the other writer's change: back up the new content too.
      if (cur.status === 'remove') await opts.snapshot([cur.absPath]);
      res = cur.status === 'remove' ? writeTarget(cur, opts.signal) : { ok: true, code: null };
    }
    Object.assign(t, cur, res.ok
      ? { status: cur.status === 'remove' ? 'removed' : cur.status }
      : { status: 'error', reason: tildify(String(res.error || res.code || 'write failed').replaceAll(t.absPath, t.path), home) });
  }
  return { ok: results.every((t) => t.status !== 'error'), backupId, targets: results.map(publicTarget) };
}

/**
 * Harness ids (of all supported ones) whose config still registers one of `names`. Unreadable configs
 * count as still registered, so a package is never removed from under a harness hm could not check.
 *
 * @param {Set<string>} names
 * @param {{ homeDir?: string, env?: Record<string, string | undefined>, codexHome?: string, xdgConfigHome?: string }} [opts]
 */
export function mcpHarnessesStillRegistered(names, opts = {}, removing = new Set()) {
  return MCP_INSTALL_TARGETS.filter((t) => {
    const loc = resolveMcpInstallTargetPath(t, opts);
    if (!removing.has(loc.absPath) && planRemoval(t, names, loc).status !== 'absent') return true;
    // A legacy Antigravity registration can still start the package.
    const other = t.id === 'agy' ? antigravityMcpPaths(loc.home)[1] : null;
    return other && planRemoval(t, names, { ...loc, absPath: other }).status !== 'absent';
  })
    .map((t) => t.id);
}

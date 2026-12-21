// F1 Typed Read-Only Data RPCs for `hm remote` (#669):
// `inventory`, `doctor.report`, `usage.summary`, `backups.status`, and `ps`.
// Every response is projected and deeply secret-redacted on the source host before crossing the wire.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { getAppVersion } from '../app-version.js';
import { isProtectedBackupAuthPath } from '../backup-path-rules.js';
import { getConfigPath, loadConfigReadOnly } from '../config.js';
import { buildTransparentEnvironmentMetadata } from '../diagnostics.js';
import { readFileBoundedSingleFd } from '../diff.js';
import { canonicalizeMcpName, isProtectedAuthFile, scanEcosystemAsync } from '../ecosystem.js';
import {
  createDefaultToolHandlers,
  mcpEndpointOrigin,
  projectDoctorDiagnostics,
  redactPayloadDeep,
} from '../mcp-server.js';
import { isPathInsideDir, lstatSafe } from '../fs-safe.js';
import { IS_WSL } from '../platform.js';
import { redactSecretsText, redactSensitiveOutput } from '../redaction.js';
import { parseUsageDays } from '../session-usage.js';
import { maskShellSecrets, scanShellProfiles } from '../shell-profiles/index.js';
import { inferStructuredFormat, maskStructuredSecrets } from '../structured-redaction.js';
import { scanHostHarnesses } from '../scanner.js';
import { getInstalledUtilitiesAsync } from '../utilities.js';
import { scanDesktopApps } from '../desktop.js';
import { getActiveRegistry } from '../registry.js';

export const INVENTORY_SCHEMA_VERSION = 1;
export const MAX_DIFF_CONTENT_BYTES = 48 * 1024;
export const MAX_DIFF_FILES_BUDGET = 48;
export const MAX_TOTAL_CONTENT_BYTES = 768 * 1024;

export const REMOTE_DATA_RPC_METHODS = Object.freeze(
  new Set(['inventory', 'doctor.report', 'usage.summary', 'backups.status', 'ps', 'preflight'])
);

export const REMOTE_DATA_HTTP_ROUTES = Object.freeze({
  '/api/v1/inventory': 'inventory',
  '/api/v1/doctor': 'doctor.report',
  '/api/v1/usage': 'usage.summary',
  '/api/v1/backups': 'backups.status',
  '/api/v1/ps': 'ps',
});

/** Canonical shell profile key so cross-OS / cross-machine profiles align cleanly. */
const SHELL_LOGICAL_KEYS = Object.freeze({
  zshrc: 'zshrc',
  zprofile: 'zprofile',
  zshenv: 'zshenv',
  bashrc: 'bashrc',
  'bash-profile': 'bash_profile',
  bash_profile: 'bash_profile',
  profile: 'profile',
  fish: 'fish',
  pwsh: 'pwsh',
  'pwsh-onedrive': 'pwsh',
  'pwsh-core': 'pwsh',
  'pwsh-core-onedrive': 'pwsh',
  'windows-powershell': 'powershell',
  'windows-powershell-onedrive': 'powershell',
  'pwsh-win': 'powershell',
  'pwsh-win-onedrive': 'powershell',
});

/**
 * Returns true if `filePath` is any protected auth/credential/key path that must never be read or transmitted.
 *
 * @param {string | null | undefined} filePath
 * @returns {boolean}
 */
export function isAuthOrSecretPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return true;
  return isProtectedBackupAuthPath(filePath) || isProtectedAuthFile(filePath);
}

/**
 * Convert a local path to an OS-neutral `~/...` display/comparison key without exposing usernames.
 *
 * @param {string | null | undefined} rawPath
 * @param {{ homeDir?: string, configDir?: string }} [opts]
 * @returns {string}
 */
export function toLogicalPath(rawPath, { homeDir = os.homedir(), configDir = null } = {}) {
  const input = String(rawPath ?? '').trim();
  if (!input) return '';
  const norm = input.replace(/\\/g, '/');
  if (norm.startsWith('~/') || norm === '~') return norm;
  const normHome = String(homeDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (normHome) {
    const fold = process.platform === 'win32' || /^[A-Za-z]:\//.test(normHome);
    const cmpIn = fold ? norm.toLowerCase() : norm;
    const cmpHome = fold ? normHome.toLowerCase() : normHome;
    if (cmpIn === cmpHome) return '~';
    if (cmpIn.startsWith(`${cmpHome}/`)) return `~/${norm.slice(normHome.length + 1)}`;
  }
  const normCfg = configDir ? String(configDir).replace(/\\/g, '/').replace(/\/+$/, '') : '';
  if (normCfg) {
    const fold = process.platform === 'win32' || /^[A-Za-z]:\//.test(normCfg);
    const cmpIn = fold ? norm.toLowerCase() : norm;
    const cmpCfg = fold ? normCfg.toLowerCase() : normCfg;
    if (cmpIn === cmpCfg) return '$HM_CONFIG_DIR';
    if (cmpIn.startsWith(`${cmpCfg}/`)) return `$HM_CONFIG_DIR/${norm.slice(normCfg.length + 1)}`;
  }
  return redactSensitiveOutput(norm, { homeDir });
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

/**
 * Redact a config, rule, statusline, or shell profile text strictly on the source host.
 *
 * @param {string} rawText
 * @param {{ filePath?: string, homeDir?: string, isShell?: boolean }} [opts]
 * @returns {{ text: string, sha256: string, bytes: number, redacted: boolean }}
 */
export function redactFileTextForWire(rawText, { filePath = '', homeDir = os.homedir(), isShell = false } = {}) {
  const normalized = String(rawText ?? '').replace(/\r\n/g, '\n');
  let scrubbed;
  if (isShell) {
    scrubbed = maskShellSecrets(normalized);
  } else {
    const format = inferStructuredFormat(filePath, normalized);
    scrubbed = maskStructuredSecrets(normalized, { format }).text;
  }
  scrubbed = redactSensitiveOutput(redactSecretsText(scrubbed, { homeDir }), { homeDir });
  return {
    text: scrubbed,
    sha256: sha256Text(scrubbed),
    bytes: Buffer.byteLength(scrubbed, 'utf8'),
    redacted: scrubbed !== normalized,
  };
}

/**
 * Read a single non-auth regular text file via one no-follow FD and redact it immediately.
 * Symlinks whose real target stays strictly inside `homeDir` or `configDir` and is non-auth
 * are resolved safely so managed dotfile/instruction links compare accurately instead of appearing missing.
 *
 * @param {string} filePath
 * @param {{ homeDir?: string, configDir?: string | null, isShell?: boolean, maxBytes?: number }} [opts]
 * @returns {{ ok: boolean, text?: string, sha256?: string, bytes?: number, redacted?: boolean, symlink?: boolean, skipped?: boolean, truncated?: boolean, reason?: string }}
 */
export function readRedactedTextFile(filePath, { homeDir = os.homedir(), configDir = null, isShell = false, maxBytes = MAX_DIFF_CONTENT_BYTES } = {}) {
  if (isAuthOrSecretPath(filePath)) {
    return { ok: false, skipped: true, reason: 'protected-auth' };
  }
  let targetPath = filePath;
  let symlink = false;
  const lst = lstatSafe(filePath);
  if (lst?.isSymbolicLink()) {
    let realTarget;
    try {
      realTarget = fs.realpathSync(filePath);
    } catch {
      return { ok: false, skipped: true, reason: 'dangling-symlink' };
    }
    const toRealRoot = (r) => {
      try {
        return fs.realpathSync(r);
      } catch {
        return path.resolve(r);
      }
    };
    const allowedRoots = [toRealRoot(homeDir), ...(configDir ? [toRealRoot(configDir)] : [])];
    const insideAllowed = allowedRoots.some((r) => isPathInsideDir(realTarget, r));
    if (!insideAllowed || isAuthOrSecretPath(realTarget)) {
      return { ok: false, skipped: true, reason: 'unsafe-symlink' };
    }
    targetPath = realTarget;
    symlink = true;
  }
  const read = readFileBoundedSingleFd(targetPath, maxBytes);
  if (!read.ok) {
    return { ok: false, skipped: false, reason: read.reason || 'unreadable' };
  }
  if (read.truncated) {
    return { ok: false, skipped: true, truncated: true, reason: 'too-large' };
  }
  const redacted = redactFileTextForWire(read.text, { filePath: targetPath, homeDir, isShell });
  return { ok: true, symlink, ...redacted };
}

function normalizeHarnessList(harnesses) {
  const byId = new Map();
  for (const h of Array.isArray(harnesses) ? harnesses : []) {
    if (!h || typeof h !== 'object' || !h.installed) continue;
    const id = String(h.id || '').trim().toLowerCase();
    if (!id || byId.has(id)) continue;
    byId.set(id, {
      key: id,
      id,
      name: String(h.name || id),
      version: h.installedVersion ? String(h.installedVersion) : null,
      latestVersion: h.latestVersion ? String(h.latestVersion) : null,
      installType: h.installType ? String(h.installType) : null,
      source: h.source ? String(h.source) : null,
    });
  }
  return [...byId.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function normalizeUtilityList(utilities) {
  const byId = new Map();
  for (const u of Array.isArray(utilities) ? utilities : []) {
    if (!u || typeof u !== 'object') continue;
    if (u.installed === false) continue;
    const id = String(u.id || u.name || '').trim().toLowerCase();
    if (!id || byId.has(id)) continue;
    byId.set(id, {
      key: id,
      id,
      name: String(u.name || id),
      version: u.installedVersion || u.version ? String(u.installedVersion || u.version) : null,
      latestVersion: u.latestVersion ? String(u.latestVersion) : null,
      category: u.category ? String(u.category) : null,
    });
  }
  return [...byId.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function normalizeLspList(lsps) {
  const byId = new Map();
  for (const l of Array.isArray(lsps) ? lsps : []) {
    if (!l || typeof l !== 'object') continue;
    if (l.installed === false && !l.onPath && !l.version && !l.installedVersion) continue;
    const id = String(l.id || l.name || '').trim().toLowerCase();
    if (!id || byId.has(id)) continue;
    byId.set(id, {
      key: id,
      id,
      name: String(l.name || id),
      version: l.installedVersion || l.version ? String(l.installedVersion || l.version) : null,
      onPath: Boolean(l.onPath ?? l.inPath ?? true),
      harnesses: Array.isArray(l.harnesses) ? [...new Set(l.harnesses.map(String))].sort() : [],
    });
  }
  return [...byId.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function normalizeAppList(desktopInfo) {
  const list = Array.isArray(desktopInfo)
    ? desktopInfo
    : Array.isArray(desktopInfo?.installed)
      ? desktopInfo.installed
      : [];
  const byId = new Map();
  for (const a of list) {
    if (!a || typeof a !== 'object') continue;
    if (a.installed === false) continue;
    const id = String(a.id || a.name || '').trim().toLowerCase();
    if (!id || byId.has(id)) continue;
    byId.set(id, {
      key: id,
      id,
      name: String(a.name || id),
      version: a.version || a.installedVersion ? String(a.version || a.installedVersion) : null,
    });
  }
  return [...byId.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function sanitizeMcpCommand(rawCmd) {
  const s = String(rawCmd || '').trim();
  if (!s) return null;
  const base = path.basename(s.split(/\s+/)[0] || s);
  return base || null;
}

function normalizeMcpList(eco) {
  const byKey = new Map();
  const servers = Array.isArray(eco?.mcpServers) ? eco.mcpServers : [];
  for (const s of servers) {
    if (!s || typeof s !== 'object' || !s.name) continue;
    const key = canonicalizeMcpName(s.name) || String(s.name).trim().toLowerCase();
    if (!key) continue;
    const harness = String(s.harnessId || s.source || '').trim().toLowerCase();
    const transport = String(s.transport || (s.url ? 'http' : 'stdio')).trim().toLowerCase();
    const command = sanitizeMcpCommand(s.command);
    const origin = s.url ? mcpEndpointOrigin(s.url) : null;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        key,
        name: String(s.name),
        transport,
        command,
        origin,
        enabled: s.enabled !== false && s.disabled !== true,
        harnesses: harness ? [harness] : [],
      });
    } else {
      if (harness && !existing.harnesses.includes(harness)) existing.harnesses.push(harness);
      if (!existing.command && command) existing.command = command;
      if (!existing.origin && origin) existing.origin = origin;
    }
  }
  const items = [...byKey.values()].map((item) => {
    item.harnesses.sort();
    const fpInput = JSON.stringify({
      transport: item.transport,
      command: item.command,
      origin: item.origin,
      enabled: item.enabled,
      harnesses: item.harnesses,
    });
    return { ...item, fingerprint: sha256Text(fpInput).slice(0, 16) };
  });
  return items.sort((a, b) => a.key.localeCompare(b.key));
}

function normalizeSkillList(eco) {
  const byKey = new Map();
  for (const sk of Array.isArray(eco?.skills) ? eco.skills : []) {
    if (!sk || typeof sk !== 'object') continue;
    const rawId = String(sk.id || sk.name || '').trim();
    const key = rawId.toLowerCase();
    if (!key || byKey.has(key)) continue;
    const scopes = Array.isArray(sk.scopes) ? [...new Set(sk.scopes.map(String))].sort() : [];
    const version = sk.installedVersion || sk.version ? String(sk.installedVersion || sk.version) : null;
    const contentHash = typeof sk.contentHash === 'string' ? sk.contentHash.slice(0, 16) : null;
    byKey.set(key, {
      key,
      id: rawId,
      name: String(sk.name || rawId),
      version,
      source: sk.lockSource || sk.source ? String(sk.lockSource || sk.source) : null,
      scopes,
      duplicateStatus: sk.duplicateStatus ? String(sk.duplicateStatus) : null,
      fingerprint: contentHash || sha256Text(JSON.stringify({ version, scopes })).slice(0, 16),
    });
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function normalizeStatuslines(eco, { homeDir, includeContent, budget }) {
  const byKey = new Map();
  for (const sl of Array.isArray(eco?.statuslines) ? eco.statuslines : []) {
    if (!sl || typeof sl !== 'object' || !sl.configured) continue;
    const harness = String(sl.harness || '').trim().toLowerCase();
    const configKey = String(sl.key || 'statusline').trim();
    const key = `${harness}:${configKey}`;
    if (!harness || byKey.has(key)) continue;
    const segments = Array.isArray(sl.segments) ? sl.segments.map(String) : [];
    const command = sl.command ? redactSensitiveOutput(redactSecretsText(String(sl.command), { homeDir }), { homeDir }) : null;
    const detail = sl.detail ? redactSensitiveOutput(redactSecretsText(String(sl.detail), { homeDir }), { homeDir }) : null;
    const displayPath = sl.configPath ? toLogicalPath(sl.configPath, { homeDir }) : null;
    const summaryLines = [
      `harness: ${harness}`,
      `key: ${configKey}`,
      `format: ${sl.format || 'unknown'}`,
      `enabled: ${sl.enabled !== false}`,
      `managed: ${Boolean(sl.managed)}`,
      ...(segments.length ? [`segments: ${segments.join(', ')}`] : []),
      ...(command ? [`command: ${command}`] : []),
      ...(detail && detail !== command ? [`detail: ${detail}`] : []),
    ];
    let content = `${summaryLines.join('\n')}\n`;
    if (sl.scriptPath && !isAuthOrSecretPath(sl.scriptPath)) {
      const scriptRead = readRedactedTextFile(sl.scriptPath, { homeDir, maxBytes: MAX_DIFF_CONTENT_BYTES });
      if (scriptRead.ok) {
        content += `\n# script (${toLogicalPath(sl.scriptPath, { homeDir })})\n${scriptRead.text}`;
      }
    }
    const contentBytes = Buffer.byteLength(content, 'utf8');
    const keepContent = includeContent && budget.files > 0 && contentBytes <= budget.remaining;
    if (keepContent) {
      budget.files -= 1;
      budget.remaining -= contentBytes;
    }
    byKey.set(key, {
      key,
      harness,
      name: `${sl.harnessName || harness} (${configKey})`,
      configKey,
      format: sl.format ? String(sl.format) : null,
      segments,
      command,
      enabled: sl.enabled !== false,
      managed: Boolean(sl.managed),
      broken: Boolean(sl.broken),
      displayPath,
      fingerprint: sha256Text(content).slice(0, 16),
      ...(keepContent ? { content } : {}),
    });
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function normalizeGlobalRules(eco, { homeDir, includeContent, budget }) {
  const byKey = new Map();
  for (const r of Array.isArray(eco?.rules) ? eco.rules : []) {
    if (!r || typeof r !== 'object') continue;
    // Compare global/user-scoped rules across machines (workspace rules belong to repos)
    if (r.scope === 'workspace' || r.scope === 'project') continue;
    const rawPath = String(r.path || '').trim();
    if (!rawPath || isAuthOrSecretPath(rawPath)) continue;
    const logicalPath = toLogicalPath(rawPath, { homeDir });
    const key = logicalPath.toLowerCase();
    if (!key || byKey.has(key)) continue;
    const read = readRedactedTextFile(rawPath, { homeDir, maxBytes: MAX_DIFF_CONTENT_BYTES });
    if (!read.ok) continue;
    const keepContent = includeContent && budget.files > 0 && read.bytes <= budget.remaining;
    if (keepContent) {
      budget.files -= 1;
      budget.remaining -= read.bytes;
    }
    byKey.set(key, {
      key,
      name: String(r.label || r.name || path.basename(logicalPath)),
      harness: String(r.harness || r.harnessId || 'global').toLowerCase(),
      displayPath: logicalPath,
      scope: String(r.scope || 'global'),
      bytes: read.bytes,
      redacted: read.redacted,
      fingerprint: read.sha256.slice(0, 16),
      ...(keepContent ? { content: read.text } : {}),
    });
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function collectCandidateConfigFiles(eco, { homeDir, configDir }) {
  /** @type {Array<{ harness: string, name: string, filePath: string, logicalPath: string }>} */
  const candidates = [];
  const seenPaths = new Set();
  const add = (harness, name, filePath) => {
    if (typeof filePath !== 'string' || !filePath.trim()) return;
    if (isAuthOrSecretPath(filePath)) return;
    const resolved = path.resolve(filePath);
    const dedupeKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seenPaths.has(dedupeKey)) return;
    seenPaths.add(dedupeKey);
    const logicalPath = toLogicalPath(resolved, { homeDir, configDir });
    candidates.push({ harness: String(harness || 'harness').toLowerCase(), name, filePath: resolved, logicalPath });
  };

  for (const cfg of Array.isArray(eco?.configs) ? eco.configs : []) {
    if (!cfg || typeof cfg !== 'object') continue;
    const harness = String(cfg.id || cfg.harness || 'harness').toLowerCase();
    const label = String(cfg.name || harness);
    for (const p of [cfg.configPath, cfg.settingsPath, ...(Array.isArray(cfg.configPaths) ? cfg.configPaths : [])]) {
      if (typeof p === 'string' && p.trim() && !isAuthOrSecretPath(p)) {
        add(harness, `${label} (${path.basename(p)})`, p);
      }
    }
    const entryList = [
      ...(Array.isArray(cfg.configFiles) ? cfg.configFiles : []),
      ...(Array.isArray(cfg.entries) ? cfg.entries : []),
      ...(Array.isArray(cfg.files) ? cfg.files : []),
    ];
    for (const entry of entryList) {
      if (typeof entry === 'string') {
        if (!isAuthOrSecretPath(entry)) add(harness, `${label} (${path.basename(entry)})`, entry);
        continue;
      }
      if (!entry || entry.isAuth || entry.kind === 'auth' || entry.exists === false) continue;
      if (typeof entry.path === 'string' && !isAuthOrSecretPath(entry.path)) {
        add(harness, `${label} (${path.basename(entry.path)})`, entry.path);
      }
    }
  }

  // Always include hm's own config.json (redacted) when present
  const hmCfgPath = configDir ? path.join(configDir, 'config.json') : getConfigPath();
  if (hmCfgPath && fs.existsSync(hmCfgPath) && !isAuthOrSecretPath(hmCfgPath)) {
    add('hm', 'Harness Manager (config.json)', hmCfgPath);
  }
  return candidates;
}

function normalizeConfigs(eco, { homeDir, configDir, includeContent, budget }) {
  const candidates = collectCandidateConfigFiles(eco, { homeDir, configDir });
  const byKey = new Map();
  for (const cand of candidates) {
    const key = `${cand.harness}:${cand.logicalPath.toLowerCase()}`;
    if (byKey.has(key)) continue;
    const read = readRedactedTextFile(cand.filePath, { homeDir, configDir, maxBytes: MAX_DIFF_CONTENT_BYTES });
    if (!read.ok) continue;
    const keepContent = includeContent && budget.files > 0 && read.bytes <= budget.remaining;
    if (keepContent) {
      budget.files -= 1;
      budget.remaining -= read.bytes;
    }
    byKey.set(key, {
      key,
      harness: cand.harness,
      name: cand.name,
      displayPath: cand.logicalPath,
      format: inferStructuredFormat(cand.filePath, read.text),
      bytes: read.bytes,
      redacted: read.redacted,
      fingerprint: read.sha256.slice(0, 16),
      ...(keepContent ? { content: read.text } : {}),
    });
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function normalizeShellProfiles(profiles, { homeDir, includeContent, budget }) {
  const byKey = new Map();
  for (const p of Array.isArray(profiles) ? profiles : []) {
    if (!p || typeof p !== 'object' || !p.exists || !p.path) continue;
    if (isAuthOrSecretPath(p.path)) continue;
    const logicalKey = SHELL_LOGICAL_KEYS[p.id] || String(p.id || p.name || '').toLowerCase();
    if (!logicalKey || byKey.has(logicalKey)) continue;
    const read = readRedactedTextFile(p.path, { homeDir, isShell: true, maxBytes: MAX_DIFF_CONTENT_BYTES });
    if (!read.ok) continue;
    const keepContent = includeContent && budget.files > 0 && read.bytes <= budget.remaining;
    if (keepContent) {
      budget.files -= 1;
      budget.remaining -= read.bytes;
    }
    byKey.set(logicalKey, {
      key: logicalKey,
      name: String(p.name || logicalKey),
      shell: String(p.shell || logicalKey),
      displayPath: toLogicalPath(p.path, { homeDir }),
      pathAdditions: (Array.isArray(p.pathAdditions) ? p.pathAdditions : []).map((entry) =>
        toLogicalPath(entry, { homeDir })
      ),
      aiEnvNames: Array.isArray(p.aiEnvNames) ? [...new Set(p.aiEnvNames.map(String))].sort() : [],
      maskedAssignments: Number(p.maskedAssignments) || 0,
      bytes: read.bytes,
      fingerprint: read.sha256.slice(0, 16),
      ...(keepContent ? { content: read.text } : {}),
    });
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Collect a strictly redacted, OS-neutral inventory snapshot of the current host (or sandbox).
 * Never reads protected auth/credential files and scrubs every string before returning.
 *
 * @param {Record<string, any>} [opts]
 * @feature remote-control
 * @feature secret-redaction
 * @boundary Collects a read-only, strictly redacted local inventory snapshot (tools, skills, MCPs, statuslines, global rules, non-auth configs, shell profiles) with zero auth-file reads and deep secret scrubbing.
 */
export async function collectLocalInventorySnapshot(opts = {}) {
  const env = opts.env || process.env;
  const homeDir = opts.homeDir || env.HOME || env.USERPROFILE || os.homedir();
  const configDir = opts.configDir || (env.HM_CONFIG_DIR ? path.resolve(env.HM_CONFIG_DIR) : null);
  const platform = opts.platform || process.platform;
  const includeContent = opts.includeContent !== false;
  const includeDesktop = opts.includeDesktop !== false;
  const signal = opts.signal || null;
  const bridgeState = opts.bridgeState || null;

  const cfg = typeof opts.loadConfigFn === 'function'
    ? opts.loadConfigFn()
    : bridgeState?.config || loadConfigReadOnly(configDir ? { configDir } : undefined);
  const registry = opts.registry !== undefined ? opts.registry : getActiveRegistry({ registryUrl: cfg?.registryUrl });

  const useBridgeHarnesses = Array.isArray(bridgeState?.harnesses) && bridgeState.harnesses.length > 0;
  const useBridgeUtilities = Array.isArray(bridgeState?.utilities) && bridgeState.utilities.length > 0;
  const useBridgeDesktop = Boolean(bridgeState?.desktopInfo && Array.isArray(bridgeState.desktopInfo.installed));

  const [hostRes, utilitiesRaw, desktopInfo, eco] = await Promise.all([
    useBridgeHarnesses
      ? Promise.resolve({ harnesses: bridgeState.harnesses })
      : (opts.scanHarnesses || scanHostHarnesses)({ config: cfg, useCachedInstalledOnly: true, skipCacheWrite: true, signal }),
    useBridgeUtilities
      ? Promise.resolve(bridgeState.utilities)
      : (opts.scanUtilities || getInstalledUtilitiesAsync)({ cwd: null, registry, cacheOnly: true, skipCacheWrite: true, signal }),
    !includeDesktop
      ? Promise.resolve({ installed: [] })
      : useBridgeDesktop
        ? Promise.resolve(bridgeState.desktopInfo)
        : (opts.scanDesktop || scanDesktopApps)({ signal, noExec: true }),
    typeof opts.scanEcosystem === 'function'
      ? opts.scanEcosystem({ homeDir, cwd: null, registry, skipCacheWrite: true, signal, env, platform })
      : scanEcosystemAsync({ homeDir, cwd: null, registry, skipCacheWrite: true, signal, env, platform }),
  ]);

  const shellProfilesRaw = typeof opts.scanShellProfilesFn === 'function'
    ? opts.scanShellProfilesFn({ home: homeDir, env, platform })
    : scanShellProfiles({ home: homeDir, env, platform });

  const envMeta = buildTransparentEnvironmentMetadata({
    config: cfg,
    appVersion: bridgeState?.appVersion || getAppVersion(),
    wslInfo: bridgeState?.wslInfo,
  });

  const budget = { files: MAX_DIFF_FILES_BUDGET, remaining: MAX_TOTAL_CONTENT_BYTES };
  const snapshot = {
    schemaVersion: INVENTORY_SCHEMA_VERSION,
    capturedAt: new Date().toISOString(),
    redacted: true,
    host: {
      label: opts.label || `${envMeta.osFamily || platform}${IS_WSL ? ' (WSL)' : ''}`,
      osFamily: envMeta.osFamily || platform,
      platform: envMeta.platform || platform,
      arch: envMeta.arch || process.arch,
      isWsl: Boolean(opts.isWsl ?? IS_WSL),
      appVersion: bridgeState?.appVersion || getAppVersion(),
      environmentId: envMeta.environmentId || null,
    },
    harnesses: normalizeHarnessList(hostRes?.harnesses),
    utilities: normalizeUtilityList(utilitiesRaw),
    lsps: normalizeLspList(eco?.lsps),
    apps: normalizeAppList(desktopInfo),
    mcps: normalizeMcpList(eco),
    skills: normalizeSkillList(eco),
    statuslines: normalizeStatuslines(eco, { homeDir, includeContent, budget }),
    rules: normalizeGlobalRules(eco, { homeDir, includeContent, budget }),
    configs: normalizeConfigs(eco, { homeDir, configDir, includeContent, budget }),
    shellProfiles: normalizeShellProfiles(shellProfilesRaw, { homeDir, includeContent, budget }),
  };

  return redactPayloadDeep(snapshot, { homeDir });
}

function projectUsageBucket(b) {
  if (!b || typeof b !== 'object') return null;
  const t = b.tokens || b.tokenCounts || {};
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    ...(b.date ? { date: String(b.date) } : {}),
    ...(b.weekStart ? { weekStart: String(b.weekStart) } : {}),
    ...(b.weekEnd ? { weekEnd: String(b.weekEnd) } : {}),
    tokenCounts: {
      input: num(t.input),
      output: num(t.output),
      cacheRead: num(t.cacheRead),
      cacheWrite: num(t.cacheWrite),
      total: num(t.total),
    },
    ...(b.cost ? { cost: b.cost } : {}),
    ...(typeof b.events === 'number' ? { events: b.events } : {}),
    ...(b.harnesses ? { harnesses: b.harnesses } : {}),
  };
}

function projectUsageSummary(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  return {
    schemaVersion: raw.schemaVersion ?? 1,
    generatedAt: raw.generatedAt ?? null,
    estimated: Boolean(raw.estimated ?? true),
    currency: raw.currency ?? 'USD',
    window: raw.window ?? null,
    totals: projectUsageBucket(raw.totals),
    daily: Array.isArray(raw.daily) ? raw.daily.map(projectUsageBucket) : [],
    weekly: Array.isArray(raw.weekly) ? raw.weekly.map(projectUsageBucket) : [],
    rates: raw.rates ?? null,
    sources: raw.sources ?? null,
    notes: Array.isArray(raw.notes) ? raw.notes : [],
    ...(raw.note !== undefined ? { note: raw.note } : {}),
  };
}

const USAGE_WORKER_CODE = `
import { parentPort, workerData } from 'node:worker_threads';
import { collectSessionUsage } from ${JSON.stringify(new URL('../session-usage.js', import.meta.url).href)};
try {
  const result = collectSessionUsage({ days: workerData.days, home: workerData.home });
  parentPort.postMessage({ ok: true, result });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err?.message || String(err) });
}
`;

let activeUsagePromise = null;

function collectSessionUsageInWorker({ days, home, signal }) {
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('Cancelled'), { code: 'ABORT_ERR' }));
  if (activeUsagePromise) return activeUsagePromise;
  const run = new Promise((resolve, reject) => {
    const worker = new Worker(USAGE_WORKER_CODE, { eval: true, workerData: { days, home } });
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const onAbort = () => {
      void worker.terminate().catch(() => {});
      finish(Object.assign(new Error('Cancelled'), { code: 'ABORT_ERR' }));
    };
    const timer = setTimeout(() => {
      void worker.terminate().catch(() => {});
      finish(Object.assign(new Error('usage.summary timed out'), { statusCode: 504, code: 'TIMEOUT' }));
    }, 15_000);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    worker.once('message', (msg) => {
      if (msg?.ok) finish(null, msg.result);
      else finish(new Error(msg?.error || 'usage.summary worker failed'));
    });
    worker.once('error', (err) => finish(err));
    worker.once('exit', (code) => {
      if (!settled) finish(new Error(`usage.summary worker exited (${code})`));
    });
  }).finally(() => {
    activeUsagePromise = null;
  });
  activeUsagePromise = run;
  return run;
}

/**
 * Dispatch an F1 typed read-only data RPC on the source host (`inventory`, `doctor.report`,
 * `usage.summary`, `backups.status`, `ps`), reusing `src/mcp-server.js` deeply-redacted projections.
 *
 * @param {string} method
 * @param {Record<string, any>} [params]
 * @param {{ bridge?: any, signal?: AbortSignal | null, deps?: Record<string, any> }} [ctx]
 * @feature remote-control
 * @feature secret-redaction
 * @boundary Serves typed read-only data RPCs over authenticated hm remote sessions using deeply-redacted source-host projections.
 */
export async function handleRemoteDataRpc(method, params = {}, ctx = {}) {
  const bridge = ctx.bridge || null;
  const signal = ctx.signal || null;
  const deps = ctx.deps || {};
  const homeDir = deps.homeDir || process.env.HOME || process.env.USERPROFILE || os.homedir();
  const redact = (payload) => redactPayloadDeep(payload, { homeDir });

  switch (method) {
    case 'inventory': {
      const collector = deps.collectLocalInventorySnapshot || collectLocalInventorySnapshot;
      const includeContent = params?.includeContent !== false && params?.includeContent !== 'false' && params?.includeContent !== '0';
      const includeDesktop = params?.includeDesktop !== false && params?.includeDesktop !== 'false' && params?.includeDesktop !== '0';
      return redact(
        await collector({
          bridgeState: bridge?.state || null,
          includeContent,
          includeDesktop,
          signal,
          ...deps.inventoryOpts,
        })
      );
    }
    case 'doctor.report': {
      if (bridge?.state?.doctorDiagnostics) {
        return redact(projectDoctorDiagnostics(bridge.state.doctorDiagnostics));
      }
      const handlers = deps.mcpHandlers || createDefaultToolHandlers();
      const report = await handlers.hm_doctor(
        { includeDesktop: params?.includeDesktop === true || params?.includeDesktop === 'true' || params?.includeDesktop === '1' },
        { signal }
      );
      return redact(report);
    }
    case 'usage.summary': {
      const days = parseUsageDays(params?.days);
      const raw =
        typeof deps.collectSessionUsage === 'function'
          ? await deps.collectSessionUsage({ days, home: homeDir })
          : await collectSessionUsageInWorker({ days, home: homeDir, signal });
      return redact(projectUsageSummary(raw));
    }
    case 'backups.status': {
      const handlers = deps.mcpHandlers || createDefaultToolHandlers();
      const rawLimit = typeof params?.limit === 'string' && /^\d+$/.test(params.limit) ? Number(params.limit) : params?.limit;
      const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : undefined;
      return redact(await handlers.hm_backups_list(limit ? { limit } : {}, { signal }));
    }
    case 'preflight': {
      const { collectReadiness } = await import('../fleet/readiness.js');
      return redact(await collectReadiness(deps.mcpHandlers || createDefaultToolHandlers(), { signal }));
    }
    case 'ps': {
      if (bridge?.state?.processInfo) {
        const p = bridge.state.processInfo;
        return redact({
          available: Boolean(p.available),
          activeAgents: p.byHarness?.size ?? null,
          wslVm: p.wslVm || { running: false, ramBytes: 0 },
          totalAiRamBytes: Number(p.totalAiRamBytes || 0),
          activeProcesses: Array.isArray(p.activeProcesses) ? p.activeProcesses : [],
        });
      }
      const handlers = deps.mcpHandlers || createDefaultToolHandlers();
      return redact(await handlers.hm_ps({}, { signal }));
    }
    default:
      throw Object.assign(new Error(`Unknown data RPC method "${method}"`), { statusCode: 400, code: 'UNKNOWN_METHOD' });
  }
}

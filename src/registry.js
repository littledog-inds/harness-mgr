import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { getCacheDir, IS_WIN } from './platform.js';
import { loadConfig } from './config.js';
import { HM_GITHUB_REPO } from './self-update.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_REGISTRY_PATH = path.resolve(__dirname, '..', 'catalog', 'registry.json');
const CACHE_FILE = path.join(getCacheDir(), 'registry-cache.json');
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

export const DEFAULT_REGISTRY_URL = `https://raw.githubusercontent.com/${HM_GITHUB_REPO}/main/catalog/registry.json`;

// Strict allowlist of safe package-manager binaries permitted from remote registry JSON
// (never allow arbitrary shell commands like pwsh/bash/cmd from remote JSON).
const ALLOWED_REMOTE_INSTALL_CMDS = new Set(['npm', 'npx', 'uv', 'cargo', 'winget', 'rustup', 'go']);
const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,48}$/i;
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

function safeStr(val, maxLen = 220) {
  if (typeof val !== 'string') return '';
  const clean = val.replace(CTRL_CHAR_RE, '').trim();
  return clean.slice(0, maxLen);
}

function safeHttpsUrl(val) {
  if (typeof val !== 'string') return null;
  try {
    const u = new URL(val.trim());
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function validateInstallAction(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cmd = safeStr(raw.cmd, 32);
  if (!cmd || !ALLOWED_REMOTE_INSTALL_CMDS.has(cmd)) return null;
  if (!Array.isArray(raw.args) || raw.args.length > 16) return null;
  const args = [];
  for (const a of raw.args) {
    if (typeof a !== 'string' || CTRL_CHAR_RE.test(a) || a.length > 120) return null;
    args.push(a);
  }
  const label = safeStr(raw.label, 140) || `${cmd} ${args.join(' ')}`;
  return { label, cmd, args };
}

function validateEntry(raw, kind) {
  if (!raw || typeof raw !== 'object') return null;
  const id = safeStr(raw.id, 48);
  const name = safeStr(raw.name, 64);
  if (!SAFE_ID_RE.test(id) || !name) return null;

  const addedAt = typeof raw.addedAt === 'string' && SAFE_DATE_RE.test(raw.addedAt) ? raw.addedAt : null;
  const homepage = safeHttpsUrl(raw.homepage);
  const entry = {
    id,
    name,
    vendor: safeStr(raw.vendor, 48) || 'Community',
    category: safeStr(raw.category, 32) || kind,
    popularRank: typeof raw.popularRank === 'number' && Number.isFinite(raw.popularRank) ? raw.popularRank : 99,
    stars: typeof raw.stars === 'number' && Number.isFinite(raw.stars) && raw.stars >= 0 ? raw.stars : null,
    addedAt,
    homepage,
    description: safeStr(raw.description, 220),
  };

  if (kind === 'app') {
    entry.desktopId = safeStr(raw.desktopId, 48) || null;
    entry.installWin = validateInstallAction(raw.installWin);
    entry.install = validateInstallAction(raw.install);
  } else if (kind === 'utility') {
    entry.checkCmd = safeStr(raw.checkCmd, 48) || null;
    entry.npmPkg = safeStr(raw.npmPkg, 80) || null;
    entry.install = validateInstallAction(raw.install);
  } else if (kind === 'mcp') {
    entry.mcpNames = Array.isArray(raw.mcpNames) ? raw.mcpNames.map((s) => safeStr(s, 48)).filter(Boolean) : [];
    entry.checkCmd = safeStr(raw.checkCmd, 48) || null;
    entry.npmPkg = safeStr(raw.npmPkg, 80) || null;
    entry.install = validateInstallAction(raw.install);
  } else if (kind === 'skill') {
    entry.skillIds = Array.isArray(raw.skillIds) ? raw.skillIds.map((s) => safeStr(s, 64)).filter(Boolean) : [];
    const repo = safeStr(raw.skillRepo, 96);
    entry.skillRepo = SAFE_REPO_RE.test(repo) ? repo : null;
  } else if (kind === 'lsp') {
    entry.language = safeStr(raw.language, 48) || entry.category;
    entry.checkCmd = safeStr(raw.checkCmd, 48) || null;
    entry.npmPkg = safeStr(raw.npmPkg, 80) || null;
    entry.install = validateInstallAction(raw.install);
  } else if (kind === 'harness') {
    entry.commands = Array.isArray(raw.commands) ? raw.commands.map((s) => safeStr(s, 32)).filter(Boolean) : [id];
    entry.npmPackages = Array.isArray(raw.npmPackages) ? raw.npmPackages.map((s) => safeStr(s, 80)).filter(Boolean) : [];
    entry.install = validateInstallAction(raw.install);
  }
  return entry;
}

/**
 * Strictly validate a bundled or remote Discover registry payload.
 */
export function validateRegistryPayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pickList = (arr, kind) =>
    Array.isArray(arr) ? arr.slice(0, 120).map((it) => validateEntry(it, kind)).filter(Boolean) : [];
  return {
    schemaVersion: Number(raw.schemaVersion) || 1,
    updatedAt: typeof raw.updatedAt === 'string' && SAFE_DATE_RE.test(raw.updatedAt) ? raw.updatedAt : null,
    apps: pickList(raw.apps, 'app'),
    utilities: pickList(raw.utilities, 'utility'),
    mcps: pickList(raw.mcps, 'mcp'),
    skills: pickList(raw.skills, 'skill'),
    lsps: pickList(raw.lsps, 'lsp'),
    harnesses: pickList(raw.harnesses, 'harness'),
  };
}

function mergeById(baseList, remoteList) {
  const byId = new Map();
  for (const it of baseList || []) byId.set(it.id, it);
  for (const it of remoteList || []) byId.set(it.id, it);
  return [...byId.values()];
}

export function loadBundledRegistry() {
  try {
    const raw = JSON.parse(fs.readFileSync(BUNDLED_REGISTRY_PATH, 'utf8'));
    return validateRegistryPayload(raw) || { schemaVersion: 2, updatedAt: null, apps: [], utilities: [], mcps: [], skills: [], lsps: [], harnesses: [] };
  } catch {
    return { schemaVersion: 2, updatedAt: null, apps: [], utilities: [], mcps: [], skills: [], lsps: [], harnesses: [] };
  }
}

function readCachedRemoteRegistry() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return null;
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    const data = validateRegistryPayload(raw?.data);
    if (!data) return null;
    return { data, fetchedAt: Number(raw.fetchedAt) || 0, url: raw.url || DEFAULT_REGISTRY_URL };
  } catch {
    return null;
  }
}

function writeCachedRemoteRegistry(data, url) {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ fetchedAt: Date.now(), url, data }, null, 2), 'utf8');
  } catch {}
}

/**
 * Synchronous read of the active merged Discover registry (bundled offline baseline + cached remote updates).
 */
export function getActiveRegistry() {
  const bundled = loadBundledRegistry();
  const cached = readCachedRemoteRegistry();
  if (!cached?.data) {
    return { ...bundled, source: 'bundled', fetchedAt: null };
  }
  return {
    schemaVersion: cached.data.schemaVersion || bundled.schemaVersion,
    updatedAt: cached.data.updatedAt || bundled.updatedAt,
    apps: mergeById(bundled.apps, cached.data.apps),
    utilities: mergeById(bundled.utilities, cached.data.utilities),
    mcps: mergeById(bundled.mcps, cached.data.mcps),
    skills: mergeById(bundled.skills, cached.data.skills),
    lsps: mergeById(bundled.lsps, cached.data.lsps),
    harnesses: mergeById(bundled.harnesses, cached.data.harnesses),
    source: 'remote-cached',
    fetchedAt: cached.fetchedAt,
  };
}

/**
 * Fetch the latest curated Discover registry from GitHub (HTTPS-only, schema-validated, 6-hour cache).
 */
export async function refreshRemoteRegistry({ force = false, registryUrl = null } = {}) {
  const cfg = loadConfig();
  const targetUrl = safeHttpsUrl(registryUrl || cfg.registryUrl || DEFAULT_REGISTRY_URL);
  if (!targetUrl) {
    return { ok: false, error: 'Registry URL must be a valid https:// URL', registry: getActiveRegistry() };
  }

  if (!force) {
    const cached = readCachedRemoteRegistry();
    if (cached && cached.url === targetUrl && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      return { ok: true, cached: true, registry: getActiveRegistry() };
    }
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4500);
  try {
    const res = await fetch(targetUrl, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'harness-manager/registry', Accept: 'application/json' },
    });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}`, registry: getActiveRegistry() };
    }
    const text = await res.text();
    if (text.length > 512 * 1024) {
      return { ok: false, error: 'Registry response exceeded 512 KB limit', registry: getActiveRegistry() };
    }
    const parsed = validateRegistryPayload(JSON.parse(text));
    if (!parsed) {
      return { ok: false, error: 'Invalid registry schema', registry: getActiveRegistry() };
    }
    writeCachedRemoteRegistry(parsed, targetUrl);
    return { ok: true, cached: false, registry: getActiveRegistry() };
  } catch (err) {
    return { ok: false, error: err?.message || 'Offline', registry: getActiveRegistry() };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * True when an item's `addedAt` ISO date is within `windowDays` (default 30 days) of now.
 */
export function isRecentlyAdded(addedAt, windowDays = 30) {
  if (!addedAt || typeof addedAt !== 'string' || !SAFE_DATE_RE.test(addedAt)) return false;
  const ts = Date.parse(`${addedAt}T00:00:00Z`);
  if (!Number.isFinite(ts)) return false;
  const ageMs = Date.now() - ts;
  return ageMs >= -86400000 && ageMs <= windowDays * 86400000;
}

/**
 * Convert a validated registry entry's install specification into an executable action object.
 */
export function resolveRegistryInstallAction(entry, kind) {
  if (kind === 'skill' && entry.skillRepo) {
    return {
      label: `npx --yes --package=skills skills add ${entry.skillRepo} --all -g -y`,
      cmd: 'npx',
      args: ['--yes', '--package=skills', 'skills', 'add', entry.skillRepo, '--all', '-g', '-y'],
      cwd: os.homedir(),
    };
  }
  if (kind === 'app') {
    if (IS_WIN && entry.installWin) return entry.installWin;
    if (entry.install) return entry.install;
    return {
      label: entry.homepage ? `Download from ${entry.homepage}` : 'Manual download',
      cmd: null,
      args: [],
    };
  }
  if (entry.install) return entry.install;
  return {
    label: entry.homepage ? `See ${entry.homepage}` : 'Manual install',
    cmd: null,
    args: [],
  };
}

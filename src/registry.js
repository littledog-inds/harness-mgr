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

const MAX_REGISTRY_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;

// In-memory cache of freshly fetched remote registries keyed by validated HTTPS URL
// so getActiveRegistry() still reflects fresh updates even on read-only cache dirs.
const inMemoryRemote = new Map();
const refreshGenByUrl = new Map();
const committedGenByUrl = new Map();

export const DEFAULT_REGISTRY_URL = `https://raw.githubusercontent.com/${HM_GITHUB_REPO}/main/catalog/registry.json`;

// Strict allowlist of safe package-manager binaries permitted from remote registry JSON
// (never allow arbitrary shell commands like pwsh/bash/cmd or npx/exec/run from remote JSON).
const ALLOWED_REMOTE_INSTALL_CMDS = new Set(['npm', 'uv', 'cargo', 'winget', 'rustup', 'go']);
const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,48}$/i;
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ANSI_OSC_RE_G = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE_G = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const CTRL_CHAR_RE_G = /[\x00-\x1f\x7f]/g;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

// Strict npm & PyPI/uv registry package specs (validate name & version/tag separately so `example@.` is rejected)
const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const NPM_VERSION_RE = /^(?:latest|next|beta|alpha|canary|rc|stable|[~^]?v?\d+(?:\.\d+){0,2}(?:-[a-z0-9.-]+)?)$/i;
const LOCAL_ARCHIVE_RE = /\.(?:tgz|tar\.gz|tar|zip|whl|egg)(?:@.*)?$/i;
const UV_PKG_RE = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i;
const CARGO_CRATE_RE = /^[a-z0-9_-]+$/i;
const WINGET_ID_RE = /^[A-Za-z0-9._-]+$/;
const RUSTUP_COMP_RE = /^[a-z0-9_-]+$/i;
const GO_MOD_RE = /^[a-z0-9.-]+\/[a-z0-9._/-]+@[a-z0-9._-]+$/i;
const GO_MOD_VER_RE = /@(?:latest|v[a-z0-9._-]+)$/i;

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function safeStr(val, maxLen = 220) {
  if (typeof val !== 'string') return '';
  const clean = val
    .replace(ANSI_OSC_RE_G, '')
    .replace(ANSI_CSI_RE_G, '')
    .replace(CTRL_CHAR_RE_G, '')
    .trim();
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

function isSafeToken(tok, re, maxLen = 120) {
  return (
    typeof tok === 'string' &&
    tok.length > 0 &&
    tok.length <= maxLen &&
    !CTRL_CHAR_RE.test(tok) &&
    !tok.startsWith('-') &&
    !tok.includes('..') &&
    re.test(tok)
  );
}

function isSafeNpmRegistrySpec(spec) {
  if (
    typeof spec !== 'string' ||
    spec.length === 0 ||
    spec.length > 120 ||
    CTRL_CHAR_RE.test(spec) ||
    spec.startsWith('-') ||
    spec.includes('..') ||
    LOCAL_ARCHIVE_RE.test(spec)
  ) {
    return false;
  }
  // Split optional `@version/tag` (ignoring leading `@` of scoped packages like `@scope/pkg`)
  const atIdx = spec.lastIndexOf('@');
  const hasVer = atIdx > 0;
  const pkgName = hasVer ? spec.slice(0, atIdx) : spec;
  const pkgVer = hasVer ? spec.slice(atIdx + 1) : null;
  if (!NPM_NAME_RE.test(pkgName)) return false;
  if (hasVer && (!pkgVer || !NPM_VERSION_RE.test(pkgVer))) return false;
  return true;
}

function validateInstallAction(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.cmd !== 'string' || CTRL_CHAR_RE.test(raw.cmd)) return null;
  const cmd = raw.cmd.trim();
  if (!cmd || !ALLOWED_REMOTE_INSTALL_CMDS.has(cmd)) return null;
  if (!Array.isArray(raw.args) || raw.args.length === 0 || raw.args.length > 16) return null;

  const args = [];
  for (const a of raw.args) {
    if (typeof a !== 'string' || CTRL_CHAR_RE.test(a) || a.length === 0 || a.length > 120) return null;
    args.push(a);
  }

  let valid = false;
  if (cmd === 'npm') {
    // ['install', '-g', ...pkgs] (1-3 valid named npm registry specs; disallow local dirs/tarballs/example@.)
    if (args.length >= 3 && args.length <= 5 && args[0] === 'install' && args[1] === '-g') {
      const pkgs = args.slice(2);
      valid = pkgs.every((p) => isSafeNpmRegistrySpec(p));
    }
  } else if (cmd === 'uv') {
    // ['tool', 'install', pkg] (PEP 508 distribution name only; disallow local paths/archives)
    valid =
      args.length === 3 &&
      args[0] === 'tool' &&
      args[1] === 'install' &&
      isSafeToken(args[2], UV_PKG_RE) &&
      !LOCAL_ARCHIVE_RE.test(args[2]);
  } else if (cmd === 'cargo') {
    // ['install', crate] or ['install', crate, '--locked']
    valid =
      args[0] === 'install' &&
      isSafeToken(args[1], CARGO_CRATE_RE) &&
      (args.length === 2 || (args.length === 3 && args[2] === '--locked'));
  } else if (cmd === 'winget') {
    // ['install', '--id', id, '-e']
    valid =
      args.length === 4 &&
      args[0] === 'install' &&
      args[1] === '--id' &&
      isSafeToken(args[2], WINGET_ID_RE) &&
      args[3] === '-e';
  } else if (cmd === 'rustup') {
    // ['component', 'add', comp]
    valid =
      args.length === 3 &&
      args[0] === 'component' &&
      args[1] === 'add' &&
      isSafeToken(args[2], RUSTUP_COMP_RE);
  } else if (cmd === 'go') {
    // ['install', mod] ending in @latest or @v...
    valid =
      args.length === 2 &&
      args[0] === 'install' &&
      isSafeToken(args[1], GO_MOD_RE) &&
      GO_MOD_VER_RE.test(args[1]);
  }

  if (!valid) return null;

  // Deterministic label computed strictly from validated [cmd, ...args] (never trust raw.label).
  const label = `${cmd} ${args.join(' ')}`;
  return { label, cmd, args };
}

function validateEntry(raw, kind) {
  if (!isPlainObject(raw)) return null;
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
    entry.installWin = validateInstallAction(raw.installWin);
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
    entry.installWin = validateInstallAction(raw.installWin);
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
  if (!isPlainObject(raw)) return null;
  if (raw.schemaVersion !== 1 && raw.schemaVersion !== 2) return null;
  const hasKnownArray = ['apps', 'utilities', 'mcps', 'skills', 'lsps', 'harnesses'].some((k) =>
    Array.isArray(raw[k])
  );
  if (!hasKnownArray) return null;

  const pickList = (arr, kind) =>
    Array.isArray(arr) ? arr.slice(0, 120).map((it) => validateEntry(it, kind)).filter(Boolean) : [];
  return {
    schemaVersion: raw.schemaVersion,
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

function mergeWithBundled(bundled, remoteData, fetchedAt, source = 'remote-cached') {
  return {
    schemaVersion: remoteData.schemaVersion || bundled.schemaVersion,
    updatedAt: remoteData.updatedAt || bundled.updatedAt,
    apps: mergeById(bundled.apps, remoteData.apps),
    utilities: mergeById(bundled.utilities, remoteData.utilities),
    mcps: mergeById(bundled.mcps, remoteData.mcps),
    skills: mergeById(bundled.skills, remoteData.skills),
    lsps: mergeById(bundled.lsps, remoteData.lsps),
    harnesses: mergeById(bundled.harnesses, remoteData.harnesses),
    source,
    fetchedAt,
  };
}

export function loadBundledRegistry() {
  try {
    const raw = JSON.parse(fs.readFileSync(BUNDLED_REGISTRY_PATH, 'utf8'));
    return validateRegistryPayload(raw) || { schemaVersion: 2, updatedAt: null, apps: [], utilities: [], mcps: [], skills: [], lsps: [], harnesses: [] };
  } catch {
    return { schemaVersion: 2, updatedAt: null, apps: [], utilities: [], mcps: [], skills: [], lsps: [], harnesses: [] };
  }
}

function readCachedRemoteRegistryMap() {
  const map = new Map();
  try {
    if (!fs.existsSync(CACHE_FILE)) return map;
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (isPlainObject(raw?.entries)) {
      for (const [k, entry] of Object.entries(raw.entries)) {
        const url = safeHttpsUrl(k);
        const data = validateRegistryPayload(entry?.data);
        if (url && data) {
          map.set(url, { data, fetchedAt: Number(entry.fetchedAt) || 0, url });
        }
      }
      return map;
    }
    // Backwards-compatible read of legacy single-URL cache format
    const data = validateRegistryPayload(raw?.data);
    const url = safeHttpsUrl(raw?.url || DEFAULT_REGISTRY_URL);
    if (url && data) {
      map.set(url, { data, fetchedAt: Number(raw.fetchedAt) || 0, url });
    }
  } catch {}
  return map;
}

function writeCachedRemoteRegistry(data, url, fetchedAt = Date.now()) {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    const existing = readCachedRemoteRegistryMap();
    const prev = existing.get(url);
    if (prev && prev.fetchedAt > fetchedAt) return;
    existing.set(url, { data, fetchedAt, url });
    // Keep at most 16 most-recently-fetched URLs on disk
    const sorted = [...existing.entries()]
      .sort((a, b) => (b[1].fetchedAt || 0) - (a[1].fetchedAt || 0))
      .slice(0, 16);
    const entries = {};
    for (const [u, v] of sorted) {
      entries[u] = { fetchedAt: v.fetchedAt, data: v.data };
    }
    const tmpFile = `${CACHE_FILE}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify({ entries }, null, 2), 'utf8');
    fs.renameSync(tmpFile, CACHE_FILE);
  } catch {}
}

function getScopedRemoteCache(effectiveUrl) {
  if (!effectiveUrl) return null;
  const mem = inMemoryRemote.get(effectiveUrl) || null;
  const scopedDisk = readCachedRemoteRegistryMap().get(effectiveUrl) || null;
  if (mem && scopedDisk) {
    return mem.fetchedAt >= scopedDisk.fetchedAt ? mem : scopedDisk;
  }
  return mem || scopedDisk;
}

/**
 * Synchronous read of the active merged Discover registry (bundled offline baseline + cached remote updates).
 */
export function getActiveRegistry(opts = {}) {
  const bundled = loadBundledRegistry();
  const effectiveUrl = safeHttpsUrl(opts.registryUrl || loadConfig().registryUrl || DEFAULT_REGISTRY_URL);
  const cached = getScopedRemoteCache(effectiveUrl);
  if (!cached?.data) {
    return { ...bundled, source: 'bundled', fetchedAt: null };
  }
  return mergeWithBundled(bundled, cached.data, cached.fetchedAt, 'remote-cached');
}

async function readResponseTextLimited(res, maxBytes = MAX_REGISTRY_BYTES) {
  const lenHdr = res.headers?.get?.('content-length');
  if (lenHdr !== null && lenHdr !== undefined) {
    const declared = Number(lenHdr);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try { await res.body?.cancel?.(); } catch {}
      return { ok: false, error: 'Registry response exceeded 512 KB limit' };
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = value instanceof Uint8Array ? value : Buffer.from(value);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          try { await reader.cancel(); } catch {}
          return { ok: false, error: 'Registry response exceeded 512 KB limit' };
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    const merged = Buffer.concat(chunks, totalBytes);
    return { ok: true, text: new TextDecoder('utf-8').decode(merged) };
  }

  if (typeof res.arrayBuffer === 'function') {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      return { ok: false, error: 'Registry response exceeded 512 KB limit' };
    }
    return { ok: true, text: new TextDecoder('utf-8').decode(new Uint8Array(ab)) };
  }

  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return { ok: false, error: 'Registry response exceeded 512 KB limit' };
  }
  return { ok: true, text };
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
    const cached = getScopedRemoteCache(targetUrl);
    if (cached && cached.url === targetUrl && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      return { ok: true, cached: true, registry: getActiveRegistry({ registryUrl: targetUrl }) };
    }
  }

  const reqGen = (refreshGenByUrl.get(targetUrl) || 0) + 1;
  refreshGenByUrl.set(targetUrl, reqGen);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4500);
  try {
    let curUrl = targetUrl;
    let res = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      res = await fetch(curUrl, {
        redirect: 'manual',
        signal: ctrl.signal,
        headers: { 'User-Agent': 'harness-manager/registry', Accept: 'application/json' },
      });

      if (res.status >= 300 && res.status < 400) {
        try { await res.body?.cancel?.(); } catch {}
        if (hop >= MAX_REDIRECTS) {
          return {
            ok: false,
            error: 'Too many redirects',
            registry: getActiveRegistry({ registryUrl: targetUrl }),
          };
        }
        const location = res.headers?.get?.('location');
        if (!location) {
          return {
            ok: false,
            error: `HTTP ${res.status}`,
            registry: getActiveRegistry({ registryUrl: targetUrl }),
          };
        }
        let nextUrl = null;
        try {
          const resolved = new URL(location, curUrl);
          nextUrl = resolved.protocol === 'https:' ? resolved.toString() : null;
        } catch {
          nextUrl = null;
        }
        if (!nextUrl) {
          return {
            ok: false,
            error: 'Refused non-HTTPS redirect',
            registry: getActiveRegistry({ registryUrl: targetUrl }),
          };
        }
        curUrl = nextUrl;
        continue;
      }
      break;
    }

    if (!res || !res.ok) {
      try { await res?.body?.cancel?.(); } catch {}
      return {
        ok: false,
        error: `HTTP ${res ? res.status : 'error'}`,
        registry: getActiveRegistry({ registryUrl: targetUrl }),
      };
    }

    const bodyRes = await readResponseTextLimited(res, MAX_REGISTRY_BYTES);
    if (!bodyRes.ok) {
      return {
        ok: false,
        error: bodyRes.error,
        registry: getActiveRegistry({ registryUrl: targetUrl }),
      };
    }

    const parsed = validateRegistryPayload(JSON.parse(bodyRes.text));
    if (!parsed) {
      return {
        ok: false,
        error: 'Invalid registry schema',
        registry: getActiveRegistry({ registryUrl: targetUrl }),
      };
    }

    const fetchedAt = Date.now();
    // Guard against out-of-order concurrent refreshes: only reject if a NEWER generation already succeeded.
    // (If a newer request failed, this older successful response still commits its valid data.)
    if (reqGen < (committedGenByUrl.get(targetUrl) || 0)) {
      return { ok: true, cached: true, stale: true, registry: getActiveRegistry({ registryUrl: targetUrl }) };
    }
    committedGenByUrl.set(targetUrl, reqGen);
    inMemoryRemote.set(targetUrl, { data: parsed, fetchedAt, url: targetUrl });
    writeCachedRemoteRegistry(parsed, targetUrl, fetchedAt);
    const merged = mergeWithBundled(loadBundledRegistry(), parsed, fetchedAt, 'remote-cached');
    return { ok: true, cached: false, registry: merged };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || 'Offline',
      registry: getActiveRegistry({ registryUrl: targetUrl }),
    };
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
  const usableInstall = entry.install && (IS_WIN || entry.install.cmd !== 'winget') ? entry.install : null;
  if (kind === 'app') {
    if (IS_WIN && entry.installWin) return entry.installWin;
    if (usableInstall) return usableInstall;
    return {
      label: entry.homepage ? `Download from ${entry.homepage}` : 'Manual download',
      cmd: null,
      args: [],
    };
  }
  if (kind === 'utility' || kind === 'lsp') {
    if (IS_WIN && entry.installWin) return entry.installWin;
    if (usableInstall) return usableInstall;
    return {
      label: entry.homepage ? `See ${entry.homepage}` : 'Manual install',
      cmd: null,
      args: [],
    };
  }
  if (usableInstall) return usableInstall;
  return {
    label: entry.homepage ? `See ${entry.homepage}` : 'Manual install',
    cmd: null,
    args: [],
  };
}

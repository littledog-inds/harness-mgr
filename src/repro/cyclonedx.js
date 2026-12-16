// @ts-check
// CycloneDX 1.6 SBOM generator, RFC-compliant purl builder, normalized hash, and SBOM diff engine (#1070).
// Zero runtime dependencies — Node.js built-ins only.

import crypto from 'node:crypto';
import os from 'node:os';
import { getAppVersion } from '../app-version.js';
import { IS_WSL } from '../platform.js';
import { readReproOverlay } from './overlay.js';
import {
  anonymizePackageSource,
  anonymizeReproPath,
  anonymizeReproText,
  createReproAnonymizer,
  sanitizeWslDistros,
} from './redact.js';

export const CYCLONEDX_SPEC_VERSION = '1.6';
export const CYCLONEDX_SCHEMA_URL = 'http://cyclonedx.org/schema/bom-1.6.schema.json';

/**
 * Percent-encode a single purl path segment per Package URL spec.
 *
 * @param {string} seg
 * @returns {string}
 */
function encodePurlSegment(seg) {
  return encodeURIComponent(String(seg || '').trim());
}

/**
 * Normalize a package manager / source label into a purl type supported by CycloneDX 1.6.
 *
 * @param {unknown} sourceOrMgr
 * @returns {'npm' | 'winget' | 'brew' | 'pypi' | 'cargo' | 'scoop' | 'generic'}
 */
export function resolvePurlType(sourceOrMgr) {
  const s = String(sourceOrMgr || '').trim().toLowerCase();
  if (!s) return 'generic';
  if (s === 'npm' || s === 'npm-global' || s === 'pnpm' || s === 'yarn' || s === 'bun' || s.includes('npm')) return 'npm';
  if (s === 'winget' || s.includes('winget')) return 'winget';
  if (s === 'brew' || s === 'homebrew' || s === 'homebrew-cask' || s.includes('homebrew')) return 'brew';
  if (s === 'pypi' || s === 'pip' || s === 'pipx' || s === 'uv' || s.includes('pip')) return 'pypi';
  if (s === 'cargo' || s.includes('cargo')) return 'cargo';
  if (s === 'scoop' || s.includes('scoop')) return 'scoop';
  return 'generic';
}

/**
 * Build an RFC-compliant Package URL (`purl`) for npm, winget, brew, pypi, cargo, scoop, or generic packages.
 *
 * @param {{
 *   type?: string,
 *   source?: string,
 *   name: string,
 *   namespace?: string | null,
 *   version?: string | null,
 *   qualifiers?: Record<string, string | null | undefined>,
 * }} opts
 * @returns {string}
 */
export function buildPurl(opts) {
  const type = opts.type ? resolvePurlType(opts.type) : resolvePurlType(opts.source);
  const rawName = String(opts.name || 'unknown').trim() || 'unknown';
  let namespace = opts.namespace ? String(opts.namespace).trim() : '';
  let name = rawName;

  // Scoped npm packages (`@scope/pkg`) split into namespace `%40scope` + name `pkg`.
  if (type === 'npm' && rawName.startsWith('@') && rawName.includes('/')) {
    const slash = rawName.indexOf('/');
    namespace = rawName.slice(0, slash);
    name = rawName.slice(slash + 1);
  } else if (type === 'pypi') {
    name = rawName.toLowerCase().replace(/[_.]+/g, '-');
  } else if (type === 'brew' && rawName.includes('/')) {
    const parts = rawName.split('/').filter(Boolean);
    name = parts.pop() || rawName;
    if (!namespace && parts.length > 0) namespace = parts.join('/');
  }

  const nsPart = namespace
    ? `${namespace.split('/').filter(Boolean).map(encodePurlSegment).join('/')}/`
    : '';
  const namePart = encodePurlSegment(name);
  const cleanVer = typeof opts.version === 'string' && opts.version.trim() ? opts.version.trim() : '';
  const verPart = cleanVer ? `@${encodePurlSegment(cleanVer)}` : '';

  let qualPart = '';
  if (opts.qualifiers && typeof opts.qualifiers === 'object') {
    const entries = Object.entries(opts.qualifiers)
      .filter(([, v]) => typeof v === 'string' && v.trim())
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${encodeURIComponent(k.toLowerCase())}=${encodeURIComponent(String(v).trim())}`);
    if (entries.length > 0) qualPart = `?${entries.join('&')}`;
  }

  return `pkg:${type}/${nsPart}${namePart}${verPart}${qualPart}`;
}

/**
 * Sanitize an identifier segment for `bom-ref`.
 *
 * @param {unknown} raw
 * @returns {string}
 */
function safeRefSeg(raw) {
  return String(raw || 'unknown')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._@-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'unknown';
}

/**
 * @param {Array<{ name: string, value: string }>} list
 * @param {string} name
 * @param {unknown} value
 */
function pushProp(list, name, value) {
  if (value === undefined || value === null) return;
  const s = String(value).trim();
  if (!s) return;
  list.push({ name, value: s });
}

/**
 * Build CycloneDX component entries for one harness (active install + any shadowed duplicate installs).
 *
 * @param {any} h
 * @param {import('./redact.js').ReproAnonymizerContext} ctx
 * @param {string} hmVersion
 * @returns {Array<Record<string, any>>}
 */
function buildHarnessComponents(h, ctx, hmVersion) {
  if (!h || !h.installed) return [];
  const out = [];
  const anonId = anonymizeReproText(h.id || h.name || 'unknown', ctx);
  const anonName = anonymizeReproText(h.name || h.id || 'unknown', ctx);
  const baseId = safeRefSeg(anonId);

  /** @type {Array<{ active: boolean, slot: number, path: string, version: string, source: string, pkgMgr: string, pkgName: string, inPath: boolean, arch: string, archMismatch: boolean, health: string, isLocal: boolean, localRegistrySpecValid: boolean | null }>} */
  const slots = [
    {
      active: true,
      slot: 0,
      path: h.activePath || '',
      version: h.installedVersion || '',
      source: h.packageManager || h.source || '',
      pkgMgr: h.packageManager || h.source || '',
      pkgName: h.npmPackage || h.packageName || h.id || h.name || '',
      inPath: h.inPath !== false,
      arch: h.arch || '',
      archMismatch: Boolean(h.archMismatch),
      health: h.health || 'ok',
      isLocal:
        Boolean(h.localPackageManager) ||
        h.localRegistrySpecValid === false ||
        /^local\b/i.test(String(h.source || '')) ||
        /(?:^|[\\/])node_modules[\\/]\.bin(?:[\\/]|$)/i.test(String(h.activePath || '')),
      localRegistrySpecValid: typeof h.localRegistrySpecValid === 'boolean' ? h.localRegistrySpecValid : null,
    },
  ];

  const dupList = Array.isArray(h.duplicates) ? h.duplicates : [];
  for (let i = 0; i < dupList.length; i++) {
    const dup = dupList[i];
    if (!dup || typeof dup !== 'object') continue;
    slots.push({
      active: false,
      slot: i + 1,
      path: dup.path || '',
      version: dup.version || '',
      source: dup.packageManager || dup.source || '',
      pkgMgr: dup.packageManager || dup.source || '',
      pkgName: dup.npmPackage || dup.packageName || h.npmPackage || h.id || h.name || '',
      inPath: dup.offPath === undefined ? true : !dup.offPath,
      arch: dup.arch || '',
      archMismatch: Boolean(dup.archMismatch),
      health: 'shadowed',
      isLocal:
        Boolean(dup.localPackageManager) ||
        dup.localRegistrySpecValid === false ||
        /^local\b/i.test(String(dup.source || '')) ||
        /(?:^|[\\/])node_modules[\\/]\.bin(?:[\\/]|$)/i.test(String(dup.path || '')),
      localRegistrySpecValid: typeof dup.localRegistrySpecValid === 'boolean' ? dup.localRegistrySpecValid : null,
    });
  }

  for (const slot of slots) {
    const purlType = resolvePurlType(slot.pkgMgr || slot.source);
    const anonSource = anonymizePackageSource(slot.source || slot.pkgMgr || 'unknown', ctx);
    const anonPath = anonymizeReproPath(slot.path, ctx);
    const bomRef = `harness:${baseId}:slot-${slot.slot}`;
    /** @type {Array<{ name: string, value: string }>} */
    const props = [];
    pushProp(props, 'hm:kind', 'harness');
    pushProp(props, 'hm:id', anonId);
    pushProp(props, 'hm:active', slot.active ? 'true' : 'false');
    pushProp(props, 'hm:slot', String(slot.slot));
    pushProp(props, 'hm:source', anonSource);
    pushProp(props, 'hm:path', anonPath);
    pushProp(props, 'hm:inPath', slot.inPath ? 'true' : 'false');
    if (slot.arch) pushProp(props, 'hm:arch', slot.arch);
    if (slot.archMismatch) pushProp(props, 'hm:archMismatch', 'true');
    if (slot.health) pushProp(props, 'hm:health', slot.health);
    if (slot.isLocal) pushProp(props, 'hm:installScope', 'local');
    if (slot.localRegistrySpecValid === false) pushProp(props, 'hm:localRegistrySpecValid', 'false');
    if (slot.active && h.latestVersion) pushProp(props, 'hm:latestVersion', anonymizeReproText(h.latestVersion, ctx));
    if (h.pinnedVersion) pushProp(props, 'hm:pinnedVersion', anonymizeReproText(h.pinnedVersion, ctx));

    const anonPkgName = anonymizeReproText(slot.pkgName || '', ctx);
    const safeVersion = slot.version ? anonymizeReproText(slot.version, ctx) : '';
    const purlName = purlType === 'generic' ? baseId : (anonPkgName && !/<(?:USER|HOST|HOME)>/.test(anonPkgName) ? anonPkgName : baseId);
    const purl = buildPurl({
      type: purlType,
      name: purlName,
      namespace: purlType === 'generic' ? 'harness' : undefined,
      version: safeVersion || undefined,
      qualifiers: slot.arch ? { arch: slot.arch } : undefined,
    });

    out.push({
      type: 'application',
      'bom-ref': bomRef,
      name: anonName,
      ...(safeVersion ? { version: safeVersion } : {}),
      ...(h.vendor ? { publisher: anonymizeReproText(h.vendor, ctx) } : {}),
      purl,
      properties: props,
    });
  }
  void hmVersion;
  return out;
}

/**
 * Resolve the manager-specific package name for a utility (so Homebrew `osPackageName: 'ripgrep'`
 * yields `pkg:brew/ripgrep` rather than `pkg:brew/util-ripgrep`, and unknown manager package names
 * fall back to `generic` PURLs instead of fabricating wrong package names).
 *
 * @param {any} u
 * @param {string} purlType
 * @returns {string}
 */
function resolveUtilityManagerPkgName(u, purlType) {
  if (!u || typeof u !== 'object') return '';
  if (purlType === 'npm') return u.npmPkg || u.npmPackage || u.packageName || '';
  if (purlType === 'brew') return u.brewFormula || u.osPackageName || u.packageName || '';
  if (purlType === 'winget') return u.wingetId || u.osPackageName || u.packageName || '';
  if (purlType === 'pypi') return u.pypiPkg || u.osPackageName || u.packageName || '';
  if (purlType === 'cargo') return u.cargoCrate || u.osPackageName || u.packageName || '';
  if (purlType === 'scoop') return u.scoopPkg || u.osPackageName || u.packageName || '';
  return u.packageName || u.osPackageName || '';
}

/**
 * Build CycloneDX component entries for one utility (active + any shadowed duplicates).
 *
 * @param {any} u
 * @param {import('./redact.js').ReproAnonymizerContext} ctx
 * @returns {Array<Record<string, any>>}
 */
function buildUtilityComponents(u, ctx) {
  if (!u || !u.installed) return [];
  const out = [];
  const anonId = anonymizeReproText(u.id || u.name || 'unknown', ctx);
  const anonName = anonymizeReproText(u.name || u.id || 'unknown', ctx);
  const baseId = safeRefSeg(anonId);
  const activeSource = u.packageManager || u.source || '';
  const slots = [
    {
      active: true,
      slot: 0,
      path: u.activePath || '',
      version: u.version || '',
      source: activeSource,
      pkgName: resolveUtilityManagerPkgName(u, resolvePurlType(activeSource)),
      inPath: u.inPath !== false,
      arch: u.arch || '',
    },
  ];
  const dupList = Array.isArray(u.duplicates) ? u.duplicates : [];
  for (let i = 0; i < dupList.length; i++) {
    const dup = dupList[i];
    if (!dup || typeof dup !== 'object') continue;
    const dupSource = dup.packageManager || dup.source || '';
    slots.push({
      active: false,
      slot: i + 1,
      path: dup.path || '',
      version: dup.version || '',
      source: dupSource,
      pkgName: dup.packageName || dup.osPackageName || resolveUtilityManagerPkgName(u, resolvePurlType(dupSource)),
      inPath: dup.offPath === undefined ? true : !dup.offPath,
      arch: dup.arch || '',
    });
  }

  for (const slot of slots) {
    const purlType = resolvePurlType(slot.source);
    const anonSource = anonymizePackageSource(slot.source || 'unknown', ctx);
    const anonPath = anonymizeReproPath(slot.path, ctx);
    /** @type {Array<{ name: string, value: string }>} */
    const props = [];
    pushProp(props, 'hm:kind', 'utility');
    pushProp(props, 'hm:id', anonId);
    pushProp(props, 'hm:active', slot.active ? 'true' : 'false');
    pushProp(props, 'hm:slot', String(slot.slot));
    pushProp(props, 'hm:source', anonSource);
    pushProp(props, 'hm:path', anonPath);
    pushProp(props, 'hm:inPath', slot.inPath ? 'true' : 'false');
    if (u.bundledByHarnessId) pushProp(props, 'hm:bundledBy', u.bundledByHarnessId);
    if (slot.arch) pushProp(props, 'hm:arch', slot.arch);
    if (slot.active && u.latestVersion) pushProp(props, 'hm:latestVersion', anonymizeReproText(u.latestVersion, ctx));

    const anonPkgName = anonymizeReproText(slot.pkgName || '', ctx);
    const safeVersion = slot.version ? anonymizeReproText(slot.version, ctx) : '';
    const hasManagerPkg = purlType !== 'generic' && Boolean(anonPkgName) && !/<(?:USER|HOST|HOME)>/.test(anonPkgName);
    const purl = buildPurl({
      type: hasManagerPkg ? purlType : 'generic',
      name: hasManagerPkg ? anonPkgName : baseId,
      namespace: hasManagerPkg ? undefined : 'utility',
      version: safeVersion || undefined,
      qualifiers: slot.arch ? { arch: slot.arch } : undefined,
    });

    out.push({
      type: 'application',
      'bom-ref': `utility:${baseId}:slot-${slot.slot}`,
      name: anonName,
      ...(safeVersion ? { version: safeVersion } : {}),
      ...(u.vendor ? { publisher: anonymizeReproText(u.vendor, ctx) } : {}),
      purl,
      properties: props,
    });
  }
  return out;
}

/**
 * Build a CycloneDX component entry for a desktop app.
 *
 * @param {any} app
 * @param {import('./redact.js').ReproAnonymizerContext} ctx
 * @returns {Record<string, any> | null}
 */
function buildDesktopComponent(app, ctx) {
  if (!app || !app.installed) return null;
  const anonId = anonymizeReproText(app.id || app.name || 'unknown', ctx);
  const anonName = anonymizeReproText(app.name || app.id || 'unknown', ctx);
  const baseId = safeRefSeg(anonId);
  const purlType = resolvePurlType(app.source);
  const anonSource = anonymizePackageSource(app.source || 'desktop', ctx);
  const anonPath = anonymizeReproPath(app.installPath || app.path || '', ctx);
  /** @type {Array<{ name: string, value: string }>} */
  const props = [];
  pushProp(props, 'hm:kind', 'desktop');
  pushProp(props, 'hm:id', anonId);
  pushProp(props, 'hm:active', 'true');
  pushProp(props, 'hm:slot', '0');
  pushProp(props, 'hm:source', anonSource);
  pushProp(props, 'hm:path', anonPath);
  if (app.bundleId) pushProp(props, 'hm:bundleId', anonymizeReproText(app.bundleId, ctx));
  if (app.arch) pushProp(props, 'hm:arch', app.arch);
  if (app.archMismatch) pushProp(props, 'hm:archMismatch', 'true');

  const rawPkg = anonymizeReproText(app.packageName || app.wingetId || '', ctx);
  const safeVersion = app.version ? anonymizeReproText(app.version, ctx) : '';
  const purl = buildPurl({
    type: purlType,
    name: purlType === 'generic' ? baseId : (rawPkg && !/<(?:USER|HOST|HOME)>/.test(rawPkg) ? rawPkg : baseId),
    namespace: purlType === 'generic' ? 'desktop' : undefined,
    version: safeVersion || undefined,
    qualifiers: app.arch ? { arch: app.arch } : undefined,
  });

  return {
    type: 'application',
    'bom-ref': `desktop:${baseId}:slot-0`,
    name: anonName,
    ...(safeVersion ? { version: safeVersion } : {}),
    ...(app.vendor ? { publisher: anonymizeReproText(app.vendor, ctx) } : {}),
    purl,
    properties: props,
  };
}

const NPX_SAFE_BOOL_FLAGS = new Set([
  '-y', '--yes', '-q', '--quiet', '--no', '--no-install', '--prefer-offline', '--offline', '--ignore-existing',
]);
const UVX_SAFE_BOOL_FLAGS = new Set([
  '-q', '--quiet', '-v', '--verbose', '--no-cache', '--offline', '--refresh', '--isolated',
]);

/**
 * Extract a safe, validated `{ type: 'npm' | 'pypi', name: string }` package identifier from
 * an MCP server launcher command and argument list without retaining raw arguments or secrets.
 * Skips only known boolean launcher flags (and explicit `-p`/`--package` / `--from`) and returns
 * `null` whenever an unknown or value-taking option makes the launcher syntax ambiguous.
 *
 * @param {unknown} rawCommand
 * @param {unknown} rawArgs
 * @returns {{ type: 'npm' | 'pypi', name: string } | null}
 */
export function inferMcpPackageSpec(rawCommand, rawArgs) {
  const cmd = String(rawCommand || '').trim().toLowerCase().replace(/\.exe$|\.cmd$/i, '');
  const args = Array.isArray(rawArgs) ? rawArgs.map((a) => String(a || '').trim()).filter(Boolean) : [];
  if (cmd === 'npx' || cmd.endsWith('/npx') || cmd.endsWith('\\npx')) {
    let pkgArg = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--') { pkgArg = args[i + 1] || null; break; }
      if (NPX_SAFE_BOOL_FLAGS.has(a)) continue;
      if (a === '-p' || a === '--package') { pkgArg = args[i + 1] || null; break; }
      if (a.startsWith('--package=')) { pkgArg = a.slice('--package='.length); break; }
      if (a.startsWith('-')) return null;
      pkgArg = a;
      break;
    }
    if (pkgArg && /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+(?:@[a-z0-9._-]+)?$/i.test(pkgArg)) {
      const bare = pkgArg.replace(/@[^/]+$/, '');
      if (bare && !/^\d+$/.test(bare)) return { type: 'npm', name: bare };
    }
  }
  if (cmd === 'uvx' || cmd.endsWith('/uvx') || cmd.endsWith('\\uvx')) {
    let pkgArg = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--') { pkgArg = args[i + 1] || null; break; }
      if (UVX_SAFE_BOOL_FLAGS.has(a)) continue;
      if (a === '--from') { pkgArg = args[i + 1] || null; break; }
      if (a.startsWith('--from=')) { pkgArg = a.slice('--from='.length); break; }
      if (a.startsWith('-')) return null;
      pkgArg = a;
      break;
    }
    if (pkgArg && /^[a-z0-9._-]+$/i.test(pkgArg) && !/^\d+$/.test(pkgArg)) {
      return { type: 'pypi', name: pkgArg };
    }
  }
  return null;
}

/**
 * Infer safe anonymized package name/type for an MCP server when launched via npx/uvx/etc.
 *
 * @param {any} mcp
 * @param {import('./redact.js').ReproAnonymizerContext} ctx
 * @returns {{ type: 'npm' | 'pypi' | 'generic', name: string, namespace?: string }}
 */
function inferMcpPurlSpec(mcp, ctx) {
  const pre = mcp?.packageSpec && (mcp.packageSpec.type === 'npm' || mcp.packageSpec.type === 'pypi') && typeof mcp.packageSpec.name === 'string'
    ? mcp.packageSpec
    : inferMcpPackageSpec(mcp?.command, mcp?.args);
  if (pre) {
    const anonPkg = anonymizeReproText(pre.name, ctx);
    if (anonPkg && !/<(?:USER|HOST|HOME)>/.test(anonPkg)) {
      return { type: pre.type, name: anonPkg };
    }
  }
  const anonFallback = anonymizeReproText(mcp?.canonicalName || mcp?.name || 'mcp-server', ctx);
  return { type: 'generic', name: safeRefSeg(anonFallback), namespace: 'mcp' };
}

/**
 * Build CycloneDX component entries for MCP servers (never emitting secrets, env vars, or headers).
 *
 * @param {any[]} mcpServers
 * @param {import('./redact.js').ReproAnonymizerContext} ctx
 * @returns {Array<Record<string, any>>}
 */
function buildMcpComponents(mcpServers, ctx) {
  if (!Array.isArray(mcpServers)) return [];
  const out = [];
  /** @type {Map<string, number>} */
  const slotCounts = new Map();
  for (const mcp of mcpServers) {
    if (!mcp || typeof mcp !== 'object') continue;
    const anonName = anonymizeReproText(String(mcp.name || mcp.canonicalName || 'unknown'), ctx);
    const harness = safeRefSeg(anonymizeReproText(mcp.harnessId || mcp.harness || 'global', ctx));
    const key = `${safeRefSeg(anonName)}:${harness}`;
    const slot = slotCounts.get(key) || 0;
    slotCounts.set(key, slot + 1);

    const spec = inferMcpPurlSpec(mcp, ctx);
    const purl = buildPurl({ type: spec.type, name: spec.name, namespace: spec.namespace });
    /** @type {Array<{ name: string, value: string }>} */
    const props = [];
    pushProp(props, 'hm:kind', 'mcp');
    pushProp(props, 'hm:active', mcp.disabled ? 'false' : 'true');
    pushProp(props, 'hm:slot', String(slot));
    pushProp(props, 'hm:harness', harness);
    if (mcp.scope) pushProp(props, 'hm:scope', anonymizeReproText(mcp.scope, ctx));
    const transport = mcp.transport || mcp.type || (mcp.url ? 'http' : 'stdio');
    pushProp(props, 'hm:transport', transport);
    if (mcp.configPath) pushProp(props, 'hm:configPath', anonymizeReproPath(mcp.configPath, ctx));

    out.push({
      type: 'application',
      'bom-ref': `mcp:${key}:slot-${slot}`,
      name: anonName,
      purl,
      properties: props,
    });
  }
  return out;
}

/**
 * Build CycloneDX component entries for discovered skills (including multi-location shadowed copies).
 *
 * @param {any[]} skills
 * @param {import('./redact.js').ReproAnonymizerContext} ctx
 * @returns {Array<Record<string, any>>}
 */
function buildSkillComponents(skills, ctx) {
  if (!Array.isArray(skills)) return [];
  const out = [];
  /** @type {Map<string, number>} */
  const slotCounts = new Map();
  for (const sk of skills) {
    if (!sk || typeof sk !== 'object') continue;
    const anonName = anonymizeReproText(String(sk.name || sk.id || 'unknown'), ctx);
    const locations =
      Array.isArray(sk.copyHashes) && sk.copyHashes.length > 0
        ? sk.copyHashes.map((rec, idx) => ({
            scope: rec?.scope || sk.scope || 'global',
            path: rec?.path || rec?.realPath || '',
            active: idx === 0 && !rec?.isDanglingSymlink,
            hash: typeof rec?.hash === 'string' ? rec.hash : '',
            version: typeof rec?.version === 'string' ? rec.version : '',
            ownMeta: true,
          }))
        : Array.isArray(sk.locations) && sk.locations.length > 0
          ? sk.locations
          : Array.isArray(sk.paths) && sk.paths.length > 0
            ? sk.paths.map((p, idx) => ({
                scope: Array.isArray(sk.scopes) && sk.scopes[idx] ? sk.scopes[idx] : sk.scope || 'global',
                path: p,
                active: idx === 0 && sk.shadowed !== true,
                hash: sk.contentHash || sk.hash || '',
                version: sk.version || '',
              }))
            : [{ scope: sk.scope || sk.harnessId || 'global', path: sk.path || sk.filePath || '', active: sk.shadowed !== true, hash: sk.contentHash || sk.hash || '' }];

    for (let i = 0; i < locations.length; i++) {
      const loc = locations[i];
      const scope = safeRefSeg(anonymizeReproText(loc.scope || loc.harnessId || sk.scope || 'global', ctx));
      const key = `${safeRefSeg(anonName)}:${scope}`;
      const slot = slotCounts.get(key) || 0;
      slotCounts.set(key, slot + 1);
      const isActive = loc.active !== undefined ? Boolean(loc.active) : i === 0 && sk.shadowed !== true;

      /** @type {Array<{ name: string, value: string }>} */
      const props = [];
      pushProp(props, 'hm:kind', 'skill');
      pushProp(props, 'hm:active', isActive ? 'true' : 'false');
      pushProp(props, 'hm:slot', String(slot));
      pushProp(props, 'hm:scope', scope);
      if (loc.path || sk.path) pushProp(props, 'hm:path', anonymizeReproPath(loc.path || sk.path, ctx));
      const copyHash = loc.ownMeta ? loc.hash : (loc.hash || sk.hash);
      if (copyHash) pushProp(props, 'hm:hash', String(copyHash).slice(0, 64));

      const rawVersion = loc.ownMeta
        ? (typeof loc.version === 'string' ? loc.version : '')
        : (typeof loc.version === 'string' ? loc.version : typeof sk.version === 'string' ? sk.version : '');
      const safeVersion = rawVersion ? anonymizeReproText(rawVersion, ctx) : '';
      const purl = buildPurl({
        type: 'generic',
        namespace: 'skill',
        name: safeRefSeg(anonName),
        version: safeVersion || undefined,
      });

      out.push({
        type: 'data',
        'bom-ref': `skill:${key}:slot-${slot}`,
        name: anonName,
        ...(safeVersion ? { version: safeVersion } : {}),
        purl,
        properties: props,
      });
    }
  }
  return out;
}

/**
 * Generate a spec-compliant CycloneDX 1.6 SBOM JSON object from host inventory buckets.
 * Always redacted and anonymized via `src/repro/redact.js`.
 *
 * @param {{
 *   harnesses?: any[],
 *   utilities?: any[],
 *   desktopApps?: any[] | { apps?: any[], installed?: any[] },
 *   ecosystem?: { mcpServers?: any[], skills?: any[] } | null,
 *   wslDistros?: any[],
 * }} inventory
 * @param {{
 *   ctx?: import('./redact.js').ReproAnonymizerContext,
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   arch?: string,
 *   release?: string,
 *   nodeVersion?: string,
 *   isWsl?: boolean,
 *   offline?: boolean,
 *   includeDesktop?: boolean,
 *   includeMcp?: boolean,
 *   includeSkills?: boolean,
 *   timestamp?: string,
 *   serialNumber?: string,
 *   hmVersion?: string,
 * }} [opts]
 * @returns {Record<string, any>}
 * @feature secret-redaction
 * @boundary Generates an anonymized CycloneDX 1.6 SBOM JSON document from local inventory without emitting secrets, usernames, or hostnames.
 */
export function buildCycloneDxSbom(inventory = {}, opts = {}) {
  const env = opts.env || process.env;
  const overlay = env?.HM_REPRO_OVERLAY ? readReproOverlay(env) : null;
  const simHost = overlay?.host && typeof overlay.host === 'object' ? overlay.host : null;
  const platform = opts.platform || simHost?.platform || process.platform;
  const arch = opts.arch || simHost?.arch || process.arch;
  const release = opts.release || simHost?.release || os.release();
  const nodeVersion = opts.nodeVersion || simHost?.nodeVersion || process.version;
  const isWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : typeof simHost?.isWsl === 'boolean' ? simHost.isWsl : IS_WSL;
  const ctx = opts.ctx || createReproAnonymizer({ env, platform });
  const hmVersion = opts.hmVersion || getAppVersion();
  const offline = opts.offline !== false;

  const includeDesktop = opts.includeDesktop !== false;
  const includeMcp = opts.includeMcp !== false;
  const includeSkills = opts.includeSkills !== false;

  /** @type {Array<Record<string, any>>} */
  const components = [];

  for (const h of Array.isArray(inventory.harnesses) ? inventory.harnesses : []) {
    components.push(...buildHarnessComponents(h, ctx, hmVersion));
  }
  for (const u of Array.isArray(inventory.utilities) ? inventory.utilities : []) {
    components.push(...buildUtilityComponents(u, ctx));
  }
  if (includeDesktop) {
    const rawDesktop = Array.isArray(inventory.desktopApps)
      ? inventory.desktopApps
      : Array.isArray(inventory.desktopApps?.apps)
        ? inventory.desktopApps.apps
        : Array.isArray(inventory.desktopApps?.installed)
          ? inventory.desktopApps.installed
          : [];
    for (const app of rawDesktop) {
      const comp = buildDesktopComponent(app, ctx);
      if (comp) components.push(comp);
    }
  }
  if (includeMcp && inventory.ecosystem?.mcpServers) {
    components.push(...buildMcpComponents(inventory.ecosystem.mcpServers, ctx));
  }
  if (includeSkills && inventory.ecosystem?.skills) {
    components.push(...buildSkillComponents(inventory.ecosystem.skills, ctx));
  }

  // Deterministic ordering by bom-ref so hashes and diffs are stable across runs.
  components.sort((a, b) => {
    const ra = String(a['bom-ref'] || '');
    const rb = String(b['bom-ref'] || '');
    return ra < rb ? -1 : ra > rb ? 1 : 0;
  });

  const hostRef = `host:${safeRefSeg(platform)}:${safeRefSeg(arch)}`;
  /** @type {Array<{ name: string, value: string }>} */
  const hostProps = [
    { name: 'hm:platform', value: String(platform) },
    { name: 'hm:arch', value: String(arch) },
    { name: 'hm:wsl', value: isWsl ? 'true' : 'false' },
    { name: 'hm:nodeVersion', value: String(nodeVersion) },
    { name: 'hm:offline', value: offline ? 'true' : 'false' },
  ];
  const wslSanitized = sanitizeWslDistros(inventory.wslDistros ?? overlay?.wslDistros);
  if (wslSanitized.length > 0) {
    hostProps.push({
      name: 'hm:wslDistros',
      value: wslSanitized.map((d) => `${d.index}:${d.family}`).join(','),
    });
  }

  const dependencies = [
    {
      ref: hostRef,
      dependsOn: components.map((c) => c['bom-ref']),
    },
  ];

  return {
    $schema: CYCLONEDX_SCHEMA_URL,
    bomFormat: 'CycloneDX',
    specVersion: CYCLONEDX_SPEC_VERSION,
    serialNumber: opts.serialNumber || `urn:uuid:${crypto.randomUUID()}`,
    version: 1,
    metadata: {
      timestamp: opts.timestamp || new Date().toISOString(),
      tools: {
        components: [
          {
            type: 'application',
            name: 'harness-mgr',
            version: hmVersion,
            purl: buildPurl({ type: 'npm', name: 'harness-mgr', version: hmVersion }),
          },
        ],
      },
      component: {
        type: 'operating-system',
        'bom-ref': hostRef,
        name: `${platform}-${arch}`,
        version: anonymizeReproText(release, ctx),
        properties: hostProps,
      },
    },
    components,
    dependencies,
  };
}

/**
 * Canonical JSON stringification with sorted keys for stable hashing.
 *
 * @param {any} value
 * @returns {string}
 */
export function canonicalJsonStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJsonStringify).join(',')}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(value[k])}`).join(',')}}`;
}

/**
 * Compute a deterministic SHA-256 hash of a CycloneDX SBOM ignoring volatile fields
 * (`serialNumber`, `metadata.timestamp`). Used for change-only auto-SBOM maintenance.
 *
 * @param {Record<string, any>} bom
 * @returns {string}
 */
export function computeSbomNormalizedHash(bom) {
  const metadata = bom?.metadata && typeof bom.metadata === 'object' ? { ...bom.metadata } : {};
  delete metadata.timestamp;
  if (metadata.component && typeof metadata.component === 'object') {
    const comp = { ...metadata.component };
    if (Array.isArray(comp.properties)) {
      // Exclude volatile scan-mode flag (`hm:offline`) so toggling `--online` never rotates unchanged inventory history.
      comp.properties = comp.properties.filter((p) => p?.name !== 'hm:offline');
    }
    metadata.component = comp;
  }
  const normalizedComponents = (Array.isArray(bom?.components) ? bom.components : []).map((comp) => {
    if (!comp || typeof comp !== 'object' || !Array.isArray(comp.properties)) return comp;
    return {
      ...comp,
      // Exclude volatile upstream lookup properties so alternating offline/online scans never rotate unchanged history.
      properties: comp.properties.filter((p) => p?.name !== 'hm:latestVersion'),
    };
  });
  const normalized = {
    bomFormat: bom?.bomFormat || 'CycloneDX',
    specVersion: bom?.specVersion || CYCLONEDX_SPEC_VERSION,
    metadata,
    components: normalizedComponents,
    dependencies: Array.isArray(bom?.dependencies) ? bom.dependencies : [],
  };
  return crypto.createHash('sha256').update(canonicalJsonStringify(normalized), 'utf8').digest('hex');
}

/**
 * Extract a named property value from a CycloneDX component.
 *
 * @param {any} comp
 * @param {string} propName
 * @returns {string | null}
 */
export function getComponentProperty(comp, propName) {
  if (!Array.isArray(comp?.properties)) return null;
  const found = comp.properties.find((p) => p && p.name === propName);
  return found && typeof found.value === 'string' ? found.value : null;
}

/**
 * Diff two CycloneDX 1.6 SBOMs by `bom-ref`, reporting added, removed, and changed components.
 *
 * @param {Record<string, any> | null} prevBom
 * @param {Record<string, any>} nextBom
 * @returns {{
 *   added: Array<{ bomRef: string, name: string, kind: string | null, version: string | null, purl: string | null }>,
 *   removed: Array<{ bomRef: string, name: string, kind: string | null, version: string | null, purl: string | null }>,
 *   changed: Array<{ bomRef: string, name: string, kind: string | null, fromVersion: string | null, toVersion: string | null, changes: string[] }>,
 *   unchangedCount: number,
 *   hasChanges: boolean,
 * }}
 */
export function diffCycloneDxSboms(prevBom, nextBom) {
  /** @type {Map<string, any>} */
  const prevMap = new Map();
  for (const c of Array.isArray(prevBom?.components) ? prevBom.components : []) {
    const ref = String(c?.['bom-ref'] || `${c?.name || 'unknown'}:${c?.purl || ''}`);
    prevMap.set(ref, c);
  }
  /** @type {Map<string, any>} */
  const nextMap = new Map();
  for (const c of Array.isArray(nextBom?.components) ? nextBom.components : []) {
    const ref = String(c?.['bom-ref'] || `${c?.name || 'unknown'}:${c?.purl || ''}`);
    nextMap.set(ref, c);
  }

  const added = [];
  const removed = [];
  const changed = [];
  let unchangedCount = 0;

  for (const [ref, nextComp] of nextMap.entries()) {
    const prevComp = prevMap.get(ref);
    if (!prevComp) {
      added.push({
        bomRef: ref,
        name: String(nextComp.name || ref),
        kind: getComponentProperty(nextComp, 'hm:kind'),
        version: nextComp.version || null,
        purl: nextComp.purl || null,
      });
      continue;
    }
    const prevSig = canonicalJsonStringify(prevComp);
    const nextSig = canonicalJsonStringify(nextComp);
    if (prevSig === nextSig) {
      unchangedCount += 1;
      continue;
    }
    const changes = [];
    if ((prevComp.version || null) !== (nextComp.version || null)) {
      changes.push(`version: ${prevComp.version || 'unknown'} -> ${nextComp.version || 'unknown'}`);
    }
    if ((prevComp.purl || null) !== (nextComp.purl || null)) {
      changes.push(`purl changed`);
    }
    const prevActive = getComponentProperty(prevComp, 'hm:active');
    const nextActive = getComponentProperty(nextComp, 'hm:active');
    if (prevActive !== nextActive) {
      changes.push(`active: ${prevActive ?? 'unknown'} -> ${nextActive ?? 'unknown'}`);
    }
    const prevPath = getComponentProperty(prevComp, 'hm:path');
    const nextPath = getComponentProperty(nextComp, 'hm:path');
    if (prevPath !== nextPath) {
      changes.push(`path: ${prevPath ?? 'none'} -> ${nextPath ?? 'none'}`);
    }
    if (changes.length === 0) changes.push('metadata changed');
    changed.push({
      bomRef: ref,
      name: String(nextComp.name || ref),
      kind: getComponentProperty(nextComp, 'hm:kind'),
      fromVersion: prevComp.version || null,
      toVersion: nextComp.version || null,
      changes,
    });
  }

  for (const [ref, prevComp] of prevMap.entries()) {
    if (!nextMap.has(ref)) {
      removed.push({
        bomRef: ref,
        name: String(prevComp.name || ref),
        kind: getComponentProperty(prevComp, 'hm:kind'),
        version: prevComp.version || null,
        purl: prevComp.purl || null,
      });
    }
  }

  return {
    added,
    removed,
    changed,
    unchangedCount,
    hasChanges: added.length > 0 || removed.length > 0 || changed.length > 0,
  };
}

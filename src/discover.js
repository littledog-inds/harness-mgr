import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { IS_WIN } from './platform.js';
import {
  formatStarVelocity,
  getActiveRegistry,
  isRecentlyAdded,
  isStaleEntry,
  isTrendingEntry,
  resolveRegistryInstallAction,
} from './registry.js';

const HOME = os.homedir();
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

function isCommandInstalled(cmdName) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const sep = IS_WIN ? ';' : ':';
  const extraDirs = IS_WIN
    ? [
        path.join(HOME, '.local', 'bin'),
        path.join(HOME, '.cargo', 'bin'),
        path.join(HOME, 'go', 'bin'),
        path.join(APPDATA, 'npm'),
        path.join(HOME, '.bun', 'bin'),
      ]
    : [
        path.join(HOME, '.local', 'bin'),
        path.join(HOME, '.cargo', 'bin'),
        path.join(HOME, 'go', 'bin'),
        path.join(HOME, '.bun', 'bin'),
      ];
  const dirs = [
    ...pathEnv.split(sep).map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean),
    ...extraDirs,
  ];
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', '.ps1', ''] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      try {
        const p = path.join(dir, cmdName + ext);
        if (!fs.existsSync(p) || !fs.statSync(p).isFile()) continue;
        if (!IS_WIN) fs.accessSync(p, fs.constants.X_OK);
        return true;
      } catch {}
    }
  }
  return false;
}

function isGlobalNpmPkgInstalled(pkgName) {
  if (!pkgName) return false;
  const bases = IS_WIN
    ? [path.join(APPDATA, 'npm', 'node_modules')]
    : [
        path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules'),
        '/usr/local/lib/node_modules',
        '/usr/lib/node_modules',
        path.join(HOME, '.npm-global', 'lib', 'node_modules'),
      ];
  if (process.env.npm_config_prefix) {
    bases.unshift(
      IS_WIN
        ? path.join(process.env.npm_config_prefix, 'node_modules')
        : path.join(process.env.npm_config_prefix, 'lib', 'node_modules')
    );
  }
  for (const base of bases) {
    try {
      if (fs.existsSync(path.join(base, ...pkgName.split('/'), 'package.json'))) return true;
    } catch {}
  }
  return false;
}

function detectViaBadge(installAction) {
  if (!installAction?.cmd) return 'web';
  const cmd = String(installAction.cmd).toLowerCase().replace(/\.exe$/, '');
  if (cmd === 'pwsh' || cmd === 'powershell' || cmd === 'bash') return 'script';
  return cmd;
}

function buildMomentumFields(primary, fallback = null) {
  const starDelta7d =
    typeof primary?.starDelta7d === 'number' && Number.isFinite(primary.starDelta7d)
      ? Math.trunc(primary.starDelta7d)
      : (typeof fallback?.starDelta7d === 'number' && Number.isFinite(fallback.starDelta7d)
          ? Math.trunc(fallback.starDelta7d)
          : null);
  const starDelta30d =
    typeof primary?.starDelta30d === 'number' && Number.isFinite(primary.starDelta30d)
      ? Math.trunc(primary.starDelta30d)
      : (typeof fallback?.starDelta30d === 'number' && Number.isFinite(fallback.starDelta30d)
          ? Math.trunc(fallback.starDelta30d)
          : null);
  const lastPushedAt =
    (typeof primary?.lastPushedAt === 'string' && primary.lastPushedAt) ||
    (typeof fallback?.lastPushedAt === 'string' && fallback.lastPushedAt) ||
    null;
  const archived =
    typeof primary?.archived === 'boolean'
      ? primary.archived
      : fallback?.archived === true;
  const meta = { starDelta7d, starDelta30d, lastPushedAt, archived };
  return {
    starDelta7d,
    starDelta30d,
    lastPushedAt,
    archived,
    isTrending: isTrendingEntry(meta),
    isStale: isStaleEntry(meta),
    velocityLabel: formatStarVelocity(meta),
  };
}

/**
 * Cap each Discover category to `limitPerCategory` items (0 or null = unlimited).
 */
export function applyDiscoverCategoryLimit(items, limitPerCategory = 10) {
  const cap = Number(limitPerCategory);
  if (!Number.isFinite(cap) || cap <= 0) return items;
  const counts = new Map();
  const out = [];
  for (const it of items) {
    const bucket = it.discoverKind === 'tui' ? 'cli' : (it.discoverKind || 'cli');
    const n = counts.get(bucket) || 0;
    if (n >= cap) continue;
    counts.set(bucket, n + 1);
    out.push(it);
  }
  return out;
}

/**
 * Build the unified Discover catalog from the active registry (bundled + cached remote updates):
 * 1. CLIs & Agent TUIs
 * 2. Companion Desktop Apps
 * 3. Useful AI coding CLI/TUI utilities
 * 4. Popular MCP servers
 * 5. Cross-agent Skill packs
 * 6. Language Servers (LSPs)
 */
export function buildDiscoverCatalog(state, opts = {}) {
  const includeInstalledApps = Boolean(opts.includeInstalledApps);
  const includeInstalledHarnesses = Boolean(opts.includeInstalledHarnesses);
  const registry = opts.registry || getActiveRegistry();

  const regHarnessById = new Map((registry.harnesses || []).map((h) => [h.id.toLowerCase(), h]));
  const scannedHarnessIds = new Set((state.harnesses || []).map((h) => h.id.toLowerCase()));

  const cliAndTui = (state.harnesses || [])
    .filter((h) => !h.installed)
    .sort((a, b) => (a.popularRank ?? 99) - (b.popularRank ?? 99))
    .map((h) => {
      const regMeta = regHarnessById.get(h.id.toLowerCase());
      const addedAt = h.addedAt || regMeta?.addedAt || null;
      return {
        ...h,
        ...buildMomentumFields(h, regMeta),
        discoverKind: h.category === 'Agent TUI' ? 'tui' : 'cli',
        via: detectViaBadge(h.defaultInstall),
        addedAt,
        isNew: isRecentlyAdded(addedAt),
        alreadyInstalled: false,
        key: `disc:cli:${h.id}`,
      };
    });

  // Include any brand-new harnesses published to the remote registry that aren't in the local static catalog yet
  for (const rh of registry.harnesses || []) {
    if (scannedHarnessIds.has(rh.id.toLowerCase())) continue;
    const presentOnPath = (rh.commands || []).some((cmd) => isCommandInstalled(cmd));
    if (presentOnPath && !includeInstalledHarnesses) continue;
    const defaultInstall = resolveRegistryInstallAction(rh, 'harness');
    cliAndTui.push({
      ...rh,
      ...buildMomentumFields(rh),
      discoverKind: rh.category === 'Agent TUI' ? 'tui' : 'cli',
      defaultInstall,
      via: detectViaBadge(defaultInstall),
      addedAt: rh.addedAt || null,
      isNew: isRecentlyAdded(rh.addedAt),
      installed: presentOnPath,
      alreadyInstalled: presentOnPath,
      fromRemoteRegistry: true,
      key: `disc:cli:${rh.id}`,
    });
  }

  const installedAppIds = new Set((state.desktopInfo?.installed || []).map((a) => a.id));
  const apps = (registry.apps || [])
    .map((a) => {
      const defaultInstall = resolveRegistryInstallAction(a, 'app');
      return {
        ...a,
        ...buildMomentumFields(a),
        discoverKind: 'app',
        defaultInstall,
        via: detectViaBadge(defaultInstall),
        addedAt: a.addedAt || null,
        isNew: isRecentlyAdded(a.addedAt),
        alreadyInstalled: Boolean(a.desktopId && installedAppIds.has(a.desktopId)),
        key: `disc:app:${a.id}`,
      };
    })
    .filter((a) => includeInstalledApps || !a.alreadyInstalled);

  const utils = (registry.utilities || []).map((u) => {
    const defaultInstall = resolveRegistryInstallAction(u, 'utility');
    const present = Boolean(
      (u.checkCmd && isCommandInstalled(u.checkCmd)) || (u.npmPkg && isGlobalNpmPkgInstalled(u.npmPkg))
    );
    return {
      ...u,
      ...buildMomentumFields(u),
      discoverKind: 'utility',
      defaultInstall,
      via: detectViaBadge(defaultInstall),
      addedAt: u.addedAt || null,
      isNew: isRecentlyAdded(u.addedAt),
      alreadyInstalled: present,
      key: `disc:util:${u.id}`,
    };
  });

  const installedMcps = new Set((state.ecosystem?.mcpServers || []).map((m) => m.name.toLowerCase()));
  const mcps = (registry.mcps || []).map((m) => {
    const defaultInstall = resolveRegistryInstallAction(m, 'mcp');
    const present = Boolean(
      (m.mcpNames || []).some((n) => installedMcps.has(n.toLowerCase())) ||
        (m.checkCmd && isCommandInstalled(m.checkCmd)) ||
        (m.npmPkg && isGlobalNpmPkgInstalled(m.npmPkg))
    );
    return {
      ...m,
      ...buildMomentumFields(m),
      discoverKind: 'mcp',
      defaultInstall,
      via: detectViaBadge(defaultInstall),
      addedAt: m.addedAt || null,
      isNew: isRecentlyAdded(m.addedAt),
      alreadyInstalled: present,
      key: `disc:mcp:${m.id}`,
    };
  });

  const installedSkills = new Set(
    (state.ecosystem?.skills || []).flatMap((s) => [s.id.toLowerCase(), s.name.toLowerCase()])
  );
  const skills = (registry.skills || []).map((sk) => {
    const defaultInstall = resolveRegistryInstallAction(sk, 'skill');
    const ids = sk.skillIds || [];
    const matchedCount = ids.filter((id) => installedSkills.has(id.toLowerCase())).length;
    return {
      ...sk,
      ...buildMomentumFields(sk),
      discoverKind: 'skill',
      defaultInstall,
      via: detectViaBadge(defaultInstall),
      addedAt: sk.addedAt || null,
      isNew: isRecentlyAdded(sk.addedAt),
      alreadyInstalled: ids.length > 0 && matchedCount === ids.length,
      partialMatch: matchedCount > 0 && matchedCount < ids.length,
      key: `disc:skill:${sk.id}`,
    };
  });

  const installedLspCmds = new Set(
    (state.ecosystem?.lsps || [])
      .filter((l) => !l.broken)
      .map((l) => (l.command || '').toLowerCase())
  );
  const lsps = (registry.lsps || []).map((l) => {
    const defaultInstall = resolveRegistryInstallAction(l, 'lsp');
    const present = Boolean(
      (l.checkCmd && (installedLspCmds.has(l.checkCmd.toLowerCase()) || isCommandInstalled(l.checkCmd))) ||
        (l.npmPkg && isGlobalNpmPkgInstalled(l.npmPkg))
    );
    return {
      ...l,
      ...buildMomentumFields(l),
      discoverKind: 'lsp',
      defaultInstall,
      via: detectViaBadge(defaultInstall),
      addedAt: l.addedAt || null,
      isNew: isRecentlyAdded(l.addedAt),
      alreadyInstalled: present,
      key: `disc:lsp:${l.id}`,
    };
  });

  const all = [...cliAndTui, ...apps, ...utils, ...mcps, ...skills, ...lsps];
  if (opts.limitPerCategory !== undefined) {
    return applyDiscoverCategoryLimit(all, opts.limitPerCategory);
  }
  return all;
}

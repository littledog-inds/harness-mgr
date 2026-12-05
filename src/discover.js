import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { IS_WIN } from './platform.js';
import { getActiveRegistry, isRecentlyAdded, resolveRegistryInstallAction } from './registry.js';

const HOME = os.homedir();
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

function isCommandOnPath(cmdName) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const sep = IS_WIN ? ';' : ':';
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', '.ps1', ''] : [''];
  for (const raw of pathEnv.split(sep)) {
    const dir = raw.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const ext of exts) {
      try {
        const p = path.join(dir, cmdName + ext);
        if (!fs.existsSync(p) || !fs.statSync(p).isFile()) continue;
        if (!IS_WIN) {
          fs.accessSync(p, fs.constants.X_OK);
        }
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

/**
 * Build the unified Discover catalog from the active registry (bundled + cached remote updates):
 * 1. Uninstalled CLIs & Agent TUIs (scanned catalog + any brand-new harnesses from remote registry)
 * 2. Companion Desktop Apps not yet detected on this machine (or all when opts.includeInstalledApps=true)
 * 3. Useful AI coding CLI/TUI utilities (Tokenade, ccusage, ccstatusline, rtk, repomix, etc.)
 * 4. Popular MCP servers
 * 5. Cross-agent Skill packs
 * Every entry carries `addedAt` and `isNew` (true when added within the last 30 days).
 */
export function buildDiscoverCatalog(state, opts = {}) {
  const includeInstalledApps = Boolean(opts.includeInstalledApps);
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
        discoverKind: h.category === 'Agent TUI' ? 'tui' : 'cli',
        addedAt,
        isNew: isRecentlyAdded(addedAt),
        alreadyInstalled: false,
        key: `disc:cli:${h.id}`,
      };
    });

  // Include any brand-new harnesses published to the remote registry that aren't in the local static catalog yet
  for (const rh of registry.harnesses || []) {
    if (scannedHarnessIds.has(rh.id.toLowerCase())) continue;
    const presentOnPath = (rh.commands || []).some((cmd) => isCommandOnPath(cmd));
    if (presentOnPath) continue;
    cliAndTui.push({
      ...rh,
      discoverKind: rh.category === 'Agent TUI' ? 'tui' : 'cli',
      defaultInstall: resolveRegistryInstallAction(rh, 'harness'),
      addedAt: rh.addedAt || null,
      isNew: isRecentlyAdded(rh.addedAt),
      alreadyInstalled: false,
      fromRemoteRegistry: true,
      key: `disc:cli:${rh.id}`,
    });
  }

  const installedAppIds = new Set((state.desktopInfo?.installed || []).map((a) => a.id));
  const apps = (registry.apps || [])
    .map((a) => ({
      ...a,
      discoverKind: 'app',
      defaultInstall: resolveRegistryInstallAction(a, 'app'),
      addedAt: a.addedAt || null,
      isNew: isRecentlyAdded(a.addedAt),
      alreadyInstalled: Boolean(a.desktopId && installedAppIds.has(a.desktopId)),
      key: `disc:app:${a.id}`,
    }))
    .filter((a) => includeInstalledApps || !a.alreadyInstalled);

  const utils = (registry.utilities || []).map((u) => {
    const present = Boolean(
      (u.checkCmd && isCommandOnPath(u.checkCmd)) || (u.npmPkg && isGlobalNpmPkgInstalled(u.npmPkg))
    );
    return {
      ...u,
      discoverKind: 'utility',
      defaultInstall: resolveRegistryInstallAction(u, 'utility'),
      addedAt: u.addedAt || null,
      isNew: isRecentlyAdded(u.addedAt),
      alreadyInstalled: present,
      key: `disc:util:${u.id}`,
    };
  });

  const installedMcps = new Set((state.ecosystem?.mcpServers || []).map((m) => m.name.toLowerCase()));
  const mcps = (registry.mcps || []).map((m) => {
    const present = Boolean(
      (m.mcpNames || []).some((n) => installedMcps.has(n.toLowerCase())) ||
        (m.checkCmd && isCommandOnPath(m.checkCmd)) ||
        (m.npmPkg && isGlobalNpmPkgInstalled(m.npmPkg))
    );
    return {
      ...m,
      discoverKind: 'mcp',
      defaultInstall: resolveRegistryInstallAction(m, 'mcp'),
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
    const ids = sk.skillIds || [];
    const matchedCount = ids.filter((id) => installedSkills.has(id.toLowerCase())).length;
    return {
      ...sk,
      discoverKind: 'skill',
      defaultInstall: resolveRegistryInstallAction(sk, 'skill'),
      addedAt: sk.addedAt || null,
      isNew: isRecentlyAdded(sk.addedAt),
      alreadyInstalled: ids.length > 0 && matchedCount === ids.length,
      partialMatch: matchedCount > 0 && matchedCount < ids.length,
      key: `disc:skill:${sk.id}`,
    };
  });

  return [...cliAndTui, ...apps, ...utils, ...mcps, ...skills];
}

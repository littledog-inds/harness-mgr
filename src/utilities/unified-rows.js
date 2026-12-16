import { formatWorksWith } from '../discover.js';
import { isNonActionableUtility } from './classify.js';
import { computeIsOutdated } from './latest.js';

/**
 * Filter definitions for the unified `[1] Installed` view across all 6 item types + status/WSL filters.
 */
export const INSTALLED_UNIFIED_FILTERS = Object.freeze([
  { id: 'all', label: 'All' },
  { id: 'cli', label: 'CLI/TUI' },
  { id: 'app', label: 'Apps' },
  { id: 'utility', label: 'Utils' },
  { id: 'mcp', label: 'MCP' },
  { id: 'skill', label: 'Skills' },
  { id: 'lsp', label: 'LSP' },
  { id: 'updates', label: 'Updates' },
  { id: 'issues', label: 'Issues' },
  { id: 'wsl', label: 'WSL' },
]);

export function formatWorksWithSafe(item, installedHarnesses) {
  try {
    if (typeof formatWorksWith === 'function') {
      const info = formatWorksWith(item, installedHarnesses);
      return {
        worksWith: Array.isArray(info?.tokens) && info.tokens.length > 0 ? info.tokens : null,
        worksWithLabel: typeof info?.label === 'string' ? info.label : '',
      };
    }
  } catch {
    // Fallback to raw worksWith tokens if discover formatter fails on partial fixture data.
  }
  const raw = Array.isArray(item?.worksWith) ? item.worksWith.filter((t) => typeof t === 'string' && t.trim()) : [];
  return {
    worksWith: raw.length > 0 ? raw : null,
    worksWithLabel: raw.join(' · '),
  };
}

function makeUniqueKey(baseKey, usedKeys) {
  if (!usedKeys.has(baseKey)) {
    usedKeys.add(baseKey);
    return baseKey;
  }
  let idx = 2;
  while (usedKeys.has(`${baseKey}:${idx}`)) {
    idx += 1;
  }
  const unique = `${baseKey}:${idx}`;
  usedKeys.add(unique);
  return unique;
}

function appendHarnessRows(rows, usedKeys, harnesses) {
  for (const h of Array.isArray(harnesses) ? harnesses : []) {
    if (!h || !h.installed) continue;
    const id = h.id || h.name || 'unknown';
    const version = h.installedVersion || h.version || null;
    const latestVersion = h.latestVersion || null;
    const outdated =
      typeof h.outdated === 'boolean'
        ? h.outdated
        : typeof h.updateStatus === 'string'
          ? h.updateStatus === 'outdated'
          : computeIsOutdated(version, latestVersion);
    const hasIssue = Boolean(
      h.hasIssue ||
        (h.health && h.health !== 'ok') ||
        h.inPath === false ||
        h.archMismatch ||
        (Array.isArray(h.duplicates) && h.duplicates.length > 0)
    );
    const ww = formatWorksWithSafe(h, harnesses);
    rows.push({
      key: makeUniqueKey(`cli:${id}`, usedKeys),
      id,
      kind: 'cli',
      typeBadge: h.type || (h.category === 'Agent TUI' ? 'TUI' : 'CLI'),
      name: h.name || id,
      version,
      latestVersion,
      outdated,
      hasIssue,
      inPath: h.inPath !== false,
      source: h.source || null,
      activePath: h.activePath || null,
      homepage: h.homepage || null,
      description: h.description || '',
      worksWith: ww.worksWith,
      worksWithLabel: h.worksWithLabel || ww.worksWithLabel,
      item: h,
    });
  }
}

function appendDesktopAppRows(rows, usedKeys, desktopInfo, harnesses) {
  const installedApps = Array.isArray(desktopInfo?.installed)
    ? desktopInfo.installed
    : Array.isArray(desktopInfo)
      ? desktopInfo.filter((a) => a && a.installed !== false)
      : [];
  for (const app of installedApps) {
    if (!app) continue;
    const id = app.id || app.name || 'unknown-app';
    const version = app.version || app.installedVersion || null;
    const latestVersion = app.latestVersion || null;
    const outdated =
      typeof app.outdated === 'boolean'
        ? app.outdated
        : app.updateStatus === 'outdated' || computeIsOutdated(version, latestVersion);
    const hasCompanionArchMismatch = Array.isArray(app.companions) && app.companions.some((c) => c?.installed && c?.archMismatch);
    const hasIssue = Boolean(app.hasIssue || app.archMismatch || hasCompanionArchMismatch || (app.health && app.health !== 'ok'));
    const rawWorksWith = Array.isArray(app.worksWith) ? app.worksWith : app.harnessId ? [app.harnessId] : null;
    const ww = formatWorksWithSafe({ worksWith: rawWorksWith }, harnesses);
    rows.push({
      key: makeUniqueKey(`app:${id}`, usedKeys),
      id,
      kind: 'app',
      typeBadge: 'APP',
      name: app.name || id,
      version,
      latestVersion,
      outdated,
      hasIssue,
      inPath: null,
      source: app.source || null,
      activePath: app.installPath || app.activePath || null,
      homepage: app.homepage || null,
      description: app.description || '',
      worksWith: ww.worksWith,
      worksWithLabel: app.worksWithLabel || ww.worksWithLabel,
      item: app,
    });
  }
}

function appendUtilityRows(rows, usedKeys, utilities, harnesses) {
  for (const u of Array.isArray(utilities) ? utilities : []) {
    if (!u || !u.installed) continue;
    const id = u.id || u.name || 'unknown-util';
    const version = u.version || u.installedVersion || null;
    const latestVersion = u.latestVersion || null;
    const outdated = isNonActionableUtility(u)
      ? false
      : typeof u.outdated === 'boolean' ? u.outdated : u.updateStatus === 'outdated' || computeIsOutdated(version, latestVersion);
    const hasIssue = Boolean(u.hasIssue || u.archMismatch || u.inPath === false || (u.health && u.health !== 'ok'));
    const ww = formatWorksWithSafe(u, harnesses);
    rows.push({
      key: makeUniqueKey(`utility:${id}`, usedKeys),
      id,
      kind: 'utility',
      typeBadge: 'UTIL',
      name: u.name || id,
      version,
      latestVersion,
      outdated,
      hasIssue,
      inPath: u.inPath !== false,
      source: u.source || null,
      activePath: u.activePath || null,
      homepage: u.homepage || null,
      description: u.description || '',
      worksWith: ww.worksWith,
      worksWithLabel: u.worksWithLabel || ww.worksWithLabel,
      item: u,
    });
  }
}

function appendMcpRows(rows, usedKeys, ecosystem, harnesses) {
  const mcpGroups = Array.isArray(ecosystem?.mcpGroups) ? ecosystem.mcpGroups : [];
  const mcpServers = Array.isArray(ecosystem?.mcpServers) ? ecosystem.mcpServers : [];
  if (mcpGroups.length > 0) {
    for (const g of mcpGroups) {
      if (!g) continue;
      const id = g.canonicalName || g.id || g.displayName || 'unknown-mcp';
      const harnessList = Array.isArray(g.harnesses) ? g.harnesses : [];
      const rawWorksWith = Array.isArray(g.worksWith) ? g.worksWith : harnessList.length > 0 ? harnessList : ['mcp-clients'];
      const ww = formatWorksWithSafe({ worksWith: rawWorksWith }, harnesses);
      const hasIssue = Boolean(
        g.hasIssue || g.hasIssues || g.brokenCount > 0 || g.status === 'broken' || g.status === 'mismatch' || g.broken
      );
      const count = harnessList.length || (Array.isArray(g.entries) ? g.entries.length : 0);
      rows.push({
        key: makeUniqueKey(`mcp:${id}`, usedKeys),
        id,
        kind: 'mcp',
        typeBadge: 'MCP',
        name: g.displayName || g.name || id,
        version: g.version || null,
        latestVersion: g.latestVersion || null,
        outdated: Boolean(g.outdated),
        hasIssue,
        inPath: null,
        source: harnessList.length > 0 ? harnessList.join(', ') : g.transport || 'MCP',
        activePath: g.entries?.[0]?.resolvedPath || g.entries?.[0]?.configPath || null,
        homepage: g.homepage || g.entries?.[0]?.url || null,
        description:
          g.description ||
          `${g.transport || 'stdio'} MCP${count > 0 ? ` · ${count} harness${count === 1 ? '' : 'es'}` : ''}`,
        worksWith: ww.worksWith,
        worksWithLabel: g.worksWithLabel || ww.worksWithLabel,
        item: g,
      });
    }
    return;
  }
  for (const s of mcpServers) {
    if (!s) continue;
    const id = s.id || s.name || 'unknown-mcp';
    const rawWorksWith = Array.isArray(s.worksWith) ? s.worksWith : s.harnessId ? [s.harnessId] : ['mcp-clients'];
    const ww = formatWorksWithSafe({ worksWith: rawWorksWith }, harnesses);
    const hasIssue = Boolean(s.hasIssue || s.broken || s.commandMissing || s.urlMissing || s.status === 'broken');
    rows.push({
      key: makeUniqueKey(`mcp:${id}`, usedKeys),
      id,
      kind: 'mcp',
      typeBadge: 'MCP',
      name: s.name || id,
      version: s.version || null,
      latestVersion: s.latestVersion || null,
      outdated: Boolean(s.outdated),
      hasIssue,
      inPath: null,
      source: s.source || s.harnessId || s.transport || null,
      activePath: s.resolvedPath || s.configPath || null,
      homepage: s.homepage || s.url || null,
      description: s.description || (s.target ? `${s.transport || 'stdio'} · ${s.target}` : ''),
      worksWith: ww.worksWith,
      worksWithLabel: s.worksWithLabel || ww.worksWithLabel,
      item: s,
    });
  }
}

function appendSkillRows(rows, usedKeys, ecosystem, harnesses) {
  for (const sk of Array.isArray(ecosystem?.skills) ? ecosystem.skills : []) {
    if (!sk) continue;
    const id = sk.id || sk.name || 'unknown-skill';
    const version = sk.installedVersion || sk.version || null;
    const latestVersion = sk.latestVersion || null;
    const outdated =
      typeof sk.outdated === 'boolean' ? sk.outdated : computeIsOutdated(version, latestVersion);
    const hasIssue = Boolean(sk.hasIssue || sk.broken || sk.isOverride || sk.duplicateStatus === 'override');
    const rawWorksWith = Array.isArray(sk.worksWith) && sk.worksWith.length > 0 ? sk.worksWith : ['skills-agents'];
    const ww = formatWorksWithSafe({ worksWith: rawWorksWith }, harnesses);
    const sourceStr =
      sk.source ||
      sk.lockSource ||
      (Array.isArray(sk.scopes) && sk.scopes.length > 0 ? sk.scopes.join(', ') : null);
    rows.push({
      key: makeUniqueKey(`skill:${id}`, usedKeys),
      id,
      kind: 'skill',
      typeBadge: 'SKL',
      name: sk.name || id,
      version,
      latestVersion,
      outdated,
      hasIssue,
      inPath: null,
      source: sourceStr,
      activePath: sk.path || sk.dir || null,
      homepage:
        sk.homepage ||
        (typeof sk.source === 'string' && /^https?:\/\//i.test(sk.source) ? sk.source : null),
      description: sk.description || '',
      worksWith: ww.worksWith,
      worksWithLabel: sk.worksWithLabel || ww.worksWithLabel,
      item: sk,
    });
  }
}

function appendLspRows(rows, usedKeys, ecosystem, harnesses) {
  for (const l of Array.isArray(ecosystem?.lsps) ? ecosystem.lsps : []) {
    if (!l) continue;
    const id = l.id || l.command || l.name || 'unknown-lsp';
    const version = l.version || null;
    const latestVersion = l.latestVersion || null;
    const outdated =
      typeof l.outdated === 'boolean' ? l.outdated : computeIsOutdated(version, latestVersion);
    const hasIssue = Boolean(
      l.hasIssue || l.broken || l.status === 'broken' || (l.inPath === false && !l.workspaceRelative)
    );
    const rawWorksWith = Array.isArray(l.worksWith) && l.worksWith.length > 0 ? l.worksWith : ['lsp-editors'];
    const ww = formatWorksWithSafe({ worksWith: rawWorksWith }, harnesses);
    rows.push({
      key: makeUniqueKey(`lsp:${id}`, usedKeys),
      id,
      kind: 'lsp',
      typeBadge: 'LSP',
      name: l.name || id,
      version,
      latestVersion,
      outdated,
      hasIssue,
      inPath: typeof l.inPath === 'boolean' ? l.inPath : null,
      source: l.source || null,
      activePath: l.path || l.configPath || null,
      homepage: l.homepage || null,
      description: l.description || (l.language ? `${l.language} language server` : ''),
      worksWith: ww.worksWith,
      worksWithLabel: l.worksWithLabel || ww.worksWithLabel,
      item: l,
    });
  }
}

/**
 * Build the deterministic unified row model for `[1] Installed` across all 6 Discover/Installed types:
 * `cli`, `app`, `utility`, `mcp`, `skill`, `lsp`.
 */
export function buildUnifiedInstalledRows({
  harnesses = [],
  desktopInfo = null,
  utilities = [],
  ecosystem = null,
  includeAllTypes = true,
} = {}) {
  const rows = [];
  const usedKeys = new Set();

  appendHarnessRows(rows, usedKeys, harnesses);
  appendDesktopAppRows(rows, usedKeys, desktopInfo, harnesses);
  if (!includeAllTypes) {
    return rows;
  }
  appendUtilityRows(rows, usedKeys, utilities, harnesses);
  appendMcpRows(rows, usedKeys, ecosystem, harnesses);
  appendSkillRows(rows, usedKeys, ecosystem, harnesses);
  appendLspRows(rows, usedKeys, ecosystem, harnesses);

  return rows;
}

/**
 * Filter unified installed rows by filter chip (`all`, `cli`, `app`, `utility`, `mcp`, `skill`, `lsp`,
 * `updates`, `issues`, `wsl`) and optional free-text search query.
 */
export function filterUnifiedInstalledRows(rows, filterId = 'all', searchQuery = '') {
  if (!Array.isArray(rows)) return [];
  const activeFilter = typeof filterId === 'string' && filterId.trim() ? filterId.trim().toLowerCase() : 'all';

  let filtered = rows;
  if (activeFilter !== 'all') {
    if (activeFilter === 'cli') {
      filtered = rows.filter((r) => r && (r.kind === 'cli' || r.kind === 'tui'));
    } else if (activeFilter === 'updates') {
      filtered = rows.filter((r) => r && Boolean(r.outdated) && !r.item?.ignored);
    } else if (activeFilter === 'issues') {
      filtered = rows.filter((r) => r && Boolean(r.hasIssue));
    } else if (activeFilter === 'wsl') {
      filtered = rows.filter(
        (r) =>
          r &&
          (r.kind === 'wsl' ||
            r.kind === 'wsl-harness' ||
            r.kind === 'wsl-lsp' ||
            r.kind === 'distro' ||
            r.item?.isWsl === true)
      );
    } else {
      filtered = rows.filter((r) => r && r.kind === activeFilter);
    }
  }

  const needle = typeof searchQuery === 'string' ? searchQuery.trim().toLowerCase() : '';
  if (!needle) return filtered;

  return filtered.filter((r) => {
    if (!r) return false;
    const hay = [
      r.name,
      r.id,
      r.kind,
      r.typeBadge,
      r.source,
      r.activePath,
      r.description,
      r.worksWithLabel,
      r.version,
      r.latestVersion,
      r.item?.vendor,
      r.item?.category,
      r.item?.language,
      r.item?.npmPkg,
      ...(Array.isArray(r.worksWith) ? r.worksWith : []),
    ];
    return hay.some((v) => v !== null && v !== undefined && String(v).toLowerCase().includes(needle));
  });
}

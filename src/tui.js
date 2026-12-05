import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { PassThrough } from 'node:stream';
import { IS_WIN, getPlatformLabel, copyToClipboard, openExternalTarget } from './platform.js';
import {
  c,
  theme,
  BOX,
  SPINNER_FRAMES,
  padRight,
  truncateVisible,
  visibleLength,
  paintSelectedRow,
  wrapText,
  renderBox,
  joinHorizontal,
  sanitizeText,
  statusBadge,
  icons,
  setIconMode,
  getIconMode,
  setTheme,
  getTheme,
  listThemes,
  renderThemeSwatches,
} from './ansi.js';
import { scanHostHarnesses } from './scanner.js';
import { buildDiscoverCatalog, applyDiscoverCategoryLimit } from './discover.js';
import { getAppVersion, checkSelfUpdate, runSelfUpdate, HM_RELEASES_URL } from './self-update.js';
import { refreshRemoteRegistry } from './registry.js';
import { checkLatestVersions, formatStars, fetchReleaseNotes } from './versions.js';
import {
  listWslDistros,
  scanWslDistro,
  loadWslCache,
  formatRelativeAge,
  getWslHarnessStatus,
  terminateWslDistro,
  shutdownWsl,
} from './wsl.js';
import { loadConfig, saveConfig } from './config.js';
import { resolveIconMode } from './fonts.js';
import { scanDesktopApps, attachDesktopApps, launchDesktopApp } from './desktop.js';
import { scanRunningProcesses, attachProcessInfo } from './processes.js';
import { scanEcosystem } from './ecosystem.js';
import { attachDiskFootprints, pruneHarnessCache, scanRecentSessions, openSessionInTerminal } from './sessions.js';
import {
  updateHostHarness,
  installDiscoverHarness,
  updateWslHarness,
  repairHostHarness,
  runNativeDoctor,
  fixHarnessArch,
  removeInstallAction,
  addDirToUserPath,
  cleanLeftoverArtifacts,
  formatBytes,
} from './updater.js';

const ALL_TABS = [
  { id: 'installed', label: 'Installed', iconKey: 'tabInstalled' },
  { id: 'discover', label: 'Discover', iconKey: 'tabDiscover' },
  { id: 'doctor', label: 'Doctor', iconKey: 'tabDoctor' },
  ...(IS_WIN ? [{ id: 'wsl', label: 'WSL', iconKey: 'tabWsl' }] : []),
  { id: 'ecosystem', label: 'Ecosystem', iconKey: 'tabEcosystem' },
];
const TABS = ALL_TABS.map((t, i) => ({ ...t, num: String(i + 1) }));

const TAB_FILTERS = {
  installed: [
    { id: 'all', label: 'All' },
    { id: 'cli', label: 'CLI/TUI' },
    { id: 'app', label: 'Desktop' },
    { id: 'updates', label: 'Updates' },
    { id: 'issues', label: 'Issues' },
  ],
  discover: [
    { id: 'all', label: 'All' },
    { id: 'new', label: 'New' },
    { id: 'cli', label: 'CLIs' },
    { id: 'app', label: 'Apps' },
    { id: 'utility', label: 'Utils' },
    { id: 'mcp', label: 'MCP' },
    { id: 'skill', label: 'Skills' },
    { id: 'lsp', label: 'LSP' },
  ],
  doctor: [
    { id: 'all', label: 'All' },
    { id: 'repair', label: 'Repair' },
    { id: 'duplicate', label: 'Dupes' },
    { id: 'path-arch', label: 'Path/Arch' },
    { id: 'artifact', label: 'Old' },
  ],
  wsl: [
    { id: 'all', label: 'All' },
    { id: 'running', label: 'Running' },
    { id: 'harnesses', label: 'CLIs' },
  ],
  ecosystem: [
    { id: 'all', label: 'All' },
    { id: 'mcp', label: 'MCP' },
    { id: 'skill', label: 'Skills' },
    { id: 'lsp', label: 'LSP' },
    { id: 'config', label: 'Configs' },
  ],
};

const TAB_SORTS = {
  installed: [
    { id: 'default', label: 'Default' },
    { id: 'name', label: 'Name' },
    { id: 'type', label: 'Type' },
    { id: 'status', label: 'Status' },
    { id: 'size', label: 'Size ↓' },
    { id: 'ram', label: 'RAM ↓' },
  ],
  discover: [
    { id: 'popular', label: 'Popular' },
    { id: 'newest', label: 'Newest' },
    { id: 'type', label: 'Type' },
    { id: 'stars', label: 'Stars ↓' },
    { id: 'name', label: 'Name' },
    { id: 'category', label: 'Category' },
  ],
  doctor: [
    { id: 'severity', label: 'Severity' },
    { id: 'size', label: 'Size ↓' },
    { id: 'kind', label: 'Type' },
    { id: 'name', label: 'Name' },
  ],
  wsl: [
    { id: 'default', label: 'Default' },
    { id: 'running', label: 'Running' },
    { id: 'name', label: 'Name' },
  ],
  ecosystem: [
    { id: 'type', label: 'Type' },
    { id: 'name', label: 'Name' },
    { id: 'source', label: 'Source' },
  ],
};

function getTabId(tabIdx) {
  return TABS[tabIdx]?.id || 'installed';
}

export function getInstalledList(state) {
  return state.harnesses.filter((h) => h.installed);
}

/**
 * Unified Installed inventory: combines CLI agents, Agent TUIs, and Companion Desktop Apps (when enabled).
 */
export function getInstalledUnifiedList(state) {
  const cliItems = getInstalledList(state).map((h) => ({
    ...h,
    itemKind: h.category === 'Agent TUI' ? 'tui' : 'cli',
    key: `cli:${h.id}`,
  }));
  const appItems = state.detectDesktopApps
    ? (state.desktopInfo?.installed || []).map((app) => ({
        ...app,
        itemKind: 'app',
        installedVersion: app.version,
        latestVersion: null,
        updateStatus: 'managed',
        key: `app:${app.id}`,
      }))
    : [];
  return [...cliItems, ...appItems];
}

export function getDiscoverList(state) {
  let items = Array.isArray(state.discoverCatalog) ? state.discoverCatalog : buildDiscoverCatalog(state);
  if (state.discoverHideInstalled) {
    items = items.filter((it) => !it.alreadyInstalled);
  }
  const limit = state.discoverLimit !== undefined ? state.discoverLimit : 10;
  return applyDiscoverCategoryLimit(items, limit);
}

export function getDoctorItems(state) {
  const items = [];
  for (const h of state.harnesses) {
    if (h.health === 'needs-repair') {
      items.push({
        key: `repair:${h.id}`,
        kind: 'repair',
        severity: 'ERROR',
        title: `${h.name} needs repair`,
        subtitle: h.repairAction?.label || 'manual',
        detail: h.healthNote || 'Run repair command',
        harness: h,
      });
    }
    if (h.installed && !h.inPath && h.addToPathAction) {
      items.push({
        key: `path:${h.id}`,
        kind: 'not-in-path',
        severity: 'WARN',
        title: `${h.name} missing from PATH`,
        subtitle: 'off PATH',
        detail: h.activeDir || h.activePath,
        harness: h,
      });
    }
    if (h.installed && h.duplicates?.length > 0) {
      for (const d of h.duplicates) {
        items.push({
          key: `dup:${h.id}:${d.path}`,
          kind: 'duplicate',
          severity: 'WARN',
          title: `${h.name} · ${d.source}`,
          subtitle: d.sizeBytes ? formatBytes(d.sizeBytes) : d.reason,
          detail: `${d.reason} — ${d.path}${d.version ? ` (v${d.version})` : ''}`,
          harness: h,
          duplicate: d,
        });
      }
    }
    if (h.installed && h.archMismatch) {
      items.push({
        key: `arch:${h.id}`,
        kind: 'arch-mismatch',
        severity: 'WARN',
        title: `${h.name} · ${h.arch} on ${h.hostArch}`,
        subtitle: h.fixArchAction?.available ? 'fixable' : 'emulated',
        detail: h.archNote || `Running ${h.arch} binary on ${h.hostArch} host`,
        harness: h,
      });
    }
    if (h.shimOnly) {
      items.push({
        key: `shim:${h.id}`,
        kind: 'shim',
        severity: 'INFO',
        title: `${h.name} (VS Code shim)`,
        subtitle: 'not installed',
        detail: h.activePath,
        harness: h,
      });
    }
  }
  if (state.detectDesktopApps) {
    for (const app of state.desktopInfo?.installed || []) {
      if (app.archMismatch) {
        items.push({
          key: `arch-app:${app.id}`,
          kind: 'arch-mismatch',
          severity: 'WARN',
          title: `${app.name} · ${app.arch} on ${app.hostArch}`,
          subtitle: 'emulated',
          detail: app.arm64Note || `Desktop app is ${app.arch} on ${app.hostArch} host`,
          desktopApp: app,
        });
      }
    }
  }
  for (const a of state.artifacts) {
    items.push({
      key: `art:${a.path}`,
      kind: 'artifact',
      severity: a.type === 'broken-dir' ? 'WARN' : 'CLEAN',
      title: a.name,
      subtitle: formatBytes(a.sizeBytes),
      detail: a.path,
      artifact: a,
    });
  }
  return items;
}

export function getWslFlatRows(state) {
  const rows = [];
  for (const d of state.wslInfo.distros || []) {
    const scan = state.wslScans.get(d.name);
    rows.push({ key: `distro:${d.name}`, kind: 'distro', distro: d, scan });
    if (scan?.scanned && scan.harnesses?.length > 0) {
      for (const h of scan.harnesses) {
        rows.push({ key: `wsl:${d.name}:${h.id}`, kind: 'wsl-harness', distro: d, harness: h });
      }
    }
  }
  return rows;
}

export function getDesktopList(state) {
  if (!state.detectDesktopApps) return [];
  return state.desktopInfo?.installed || [];
}

export function getEcosystemRows(state) {
  const eco = state.ecosystem || { configs: [], mcpServers: [], skills: [] };
  const rows = [];
  for (const s of eco.mcpServers || []) {
    rows.push({
      key: `mcp:${s.source}:${s.name}:${s.configPath}`,
      kind: 'mcp',
      name: s.name,
      source: s.source,
      subtitle: s.broken ? 'missing bin' : s.transport,
      detail: s.target,
      path: s.configPath,
      mcp: s,
    });
  }
  for (const sk of eco.skills || []) {
    rows.push({
      key: `skill:${sk.path}`,
      kind: 'skill',
      name: sk.name,
      source: sk.scopes.join(' + '),
      subtitle: `${sk.scopes.length} scope${sk.scopes.length > 1 ? 's' : ''}`,
      detail: sk.description,
      path: sk.path,
      skill: sk,
    });
  }
  for (const l of eco.lsps || []) {
    rows.push({
      key: `lsp:${l.id}:${l.path}`,
      kind: 'lsp',
      name: l.name,
      source: l.source || (l.inPath ? 'on PATH' : 'off PATH'),
      subtitle: l.language || 'LSP',
      detail: `${l.language || 'LSP'} · ${l.path}`,
      path: l.path,
      lsp: l,
    });
  }
  for (const cfg of eco.configs || []) {
    rows.push({
      key: `cfg:${cfg.id}`,
      kind: 'config',
      name: cfg.name,
      source: cfg.configured ? 'configured' : 'not configured',
      subtitle: cfg.configured ? `${cfg.files.length} file(s)` : 'none',
      detail: cfg.primaryPath,
      path: cfg.primaryPath,
      config: cfg,
    });
  }
  return rows;
}

function itemKey(tabIdx, item) {
  if (!item) return null;
  const tid = getTabId(tabIdx);
  if (tid === 'discover') return item.id;
  return item.key || item.id || null;
}

function formatLatestDisplay(item) {
  if (item?.latestVersion) return sanitizeText(item.latestVersion);
  if (item?.updateStatus === 'managed' || item?.latestSource?.type === 'none') return 'via app';
  return '—';
}

function matchesQuery(tabId, item, q) {
  if (!q) return true;
  const needle = q.toLowerCase();
  const hay = [];
  if (tabId === 'installed') {
    hay.push(item.itemKind, item.id, item.name, item.vendor, item.category, item.source, item.activePath, item.installPath, item.harnessId, item.arch, item.description);
  } else if (tabId === 'discover') {
    hay.push(item.discoverKind, item.id, item.name, item.vendor, item.category, item.description, item.defaultInstall?.label);
  } else if (tabId === 'doctor') {
    hay.push(item.kind, item.title, item.subtitle, item.detail, item.harness?.id, item.harness?.name);
  } else if (tabId === 'wsl') {
    if (item.kind === 'distro') hay.push(item.distro?.name, item.distro?.state);
    else hay.push(item.distro?.name, item.harness?.id, item.harness?.name, item.harness?.activePath);
  } else if (tabId === 'ecosystem') {
    hay.push(item.kind, item.name, item.source, item.subtitle, item.detail, item.path);
  }
  return hay.some((v) => v && String(v).toLowerCase().includes(needle));
}

function applyTabCategoryFilter(tabId, items, filterId) {
  if (!filterId || filterId === 'all') return items;
  if (tabId === 'installed') {
    if (filterId === 'cli') return items.filter((it) => it.itemKind === 'cli' || it.itemKind === 'tui');
    if (filterId === 'app') return items.filter((it) => it.itemKind === 'app');
    if (filterId === 'updates') return items.filter((it) => it.updateStatus === 'outdated');
    if (filterId === 'issues') {
      return items.filter(
        (it) => it.health === 'needs-repair' || !it.inPath && it.itemKind !== 'app' || it.archMismatch || it.duplicates?.length > 0
      );
    }
  } else if (tabId === 'discover') {
    if (filterId === 'new') return items.filter((it) => it.isNew);
    if (filterId === 'cli') return items.filter((it) => it.discoverKind === 'cli' || it.discoverKind === 'tui');
    return items.filter((it) => it.discoverKind === filterId);
  } else if (tabId === 'doctor') {
    if (filterId === 'path-arch') return items.filter((it) => it.kind === 'not-in-path' || it.kind === 'arch-mismatch');
    return items.filter((it) => it.kind === filterId);
  } else if (tabId === 'wsl') {
    if (filterId === 'running') return items.filter((r) => r.distro?.state === 'Running');
    if (filterId === 'harnesses') return items.filter((r) => r.kind === 'wsl-harness');
  } else if (tabId === 'ecosystem') {
    return items.filter((it) => it.kind === filterId);
  }
  return items;
}

function applyTabSort(tabId, items, sortId) {
  const list = [...items];
  if (tabId === 'installed') {
    const statusRank = { 'needs-repair': 0, outdated: 1, 'not-in-path': 2, pinned: 3, 'up-to-date': 4, ahead: 5, managed: 6 };
    const typeRank = { cli: 0, tui: 1, app: 2 };
    if (sortId === 'name') list.sort((a, b) => a.name.localeCompare(b.name));
    else if (sortId === 'type') list.sort((a, b) => (typeRank[a.itemKind] ?? 9) - (typeRank[b.itemKind] ?? 9) || a.name.localeCompare(b.name));
    else if (sortId === 'status') {
      list.sort((a, b) => {
        const ra = a.archMismatch ? 1.5 : (statusRank[a.updateStatus] ?? 7);
        const rb = b.archMismatch ? 1.5 : (statusRank[b.updateStatus] ?? 7);
        return ra - rb || a.name.localeCompare(b.name);
      });
    } else if (sortId === 'size') {
      list.sort((a, b) => ((b.sizeBytes || 0) + (b.dataBytes || 0)) - ((a.sizeBytes || 0) + (a.dataBytes || 0)));
    } else if (sortId === 'ram') {
      list.sort((a, b) => (b.runtime?.ramBytes || 0) - (a.runtime?.ramBytes || 0) || a.name.localeCompare(b.name));
    }
  } else if (tabId === 'discover') {
    const kindRank = { cli: 0, tui: 1, app: 2, utility: 3, mcp: 4, skill: 5, lsp: 6 };
    if (sortId === 'newest') {
      list.sort((a, b) => (b.addedAt || '0000-00-00').localeCompare(a.addedAt || '0000-00-00') || (a.popularRank ?? 99) - (b.popularRank ?? 99));
    } else if (sortId === 'type') {
      list.sort((a, b) => (kindRank[a.discoverKind] ?? 9) - (kindRank[b.discoverKind] ?? 9) || (a.popularRank ?? 99) - (b.popularRank ?? 99));
    } else if (sortId === 'stars') list.sort((a, b) => (b.stars || 0) - (a.stars || 0) || a.name.localeCompare(b.name));
    else if (sortId === 'name') list.sort((a, b) => a.name.localeCompare(b.name));
    else if (sortId === 'category') list.sort((a, b) => (a.category || '').localeCompare(b.category || '') || a.name.localeCompare(b.name));
    else {
      // Popular: keep categories cleanly grouped when browsing All, and rank strictly by popularRank inside any category
      list.sort((a, b) => (kindRank[a.discoverKind] ?? 9) - (kindRank[b.discoverKind] ?? 9) || (a.popularRank ?? 99) - (b.popularRank ?? 99));
    }
  } else if (tabId === 'doctor') {
    const sevRank = { ERROR: 0, WARN: 1, CLEAN: 2, INFO: 3 };
    if (sortId === 'size') list.sort((a, b) => (b.artifact?.sizeBytes || b.duplicate?.sizeBytes || 0) - (a.artifact?.sizeBytes || a.duplicate?.sizeBytes || 0));
    else if (sortId === 'kind') list.sort((a, b) => (a.kind || '').localeCompare(b.kind || '') || (a.title || '').localeCompare(b.title || ''));
    else if (sortId === 'name') list.sort((a, b) => (a.title || '').localeCompare(b.title || ''));
    else list.sort((a, b) => (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9));
  } else if (tabId === 'wsl') {
    if (sortId === 'running') {
      list.sort((a, b) => (b.distro?.state === 'Running' ? 1 : 0) - (a.distro?.state === 'Running' ? 1 : 0));
    } else if (sortId === 'name') {
      list.sort((a, b) => (a.harness?.name || a.distro?.name || '').localeCompare(b.harness?.name || b.distro?.name || ''));
    }
  } else if (tabId === 'ecosystem') {
    const kindRank = { mcp: 0, skill: 1, lsp: 2, config: 3 };
    if (sortId === 'name') list.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    else if (sortId === 'source') list.sort((a, b) => (a.source || '').localeCompare(b.source || '') || (a.name || '').localeCompare(b.name || ''));
    else list.sort((a, b) => (kindRank[a.kind] ?? 9) - (kindRank[b.kind] ?? 9) || (a.name || '').localeCompare(b.name || ''));
  }
  return list;
}

function getUnfilteredRawForTab(state, tabId) {
  if (tabId === 'installed') return getInstalledUnifiedList(state);
  if (tabId === 'discover') return getDiscoverList(state);
  if (tabId === 'doctor') return getDoctorItems(state);
  if (tabId === 'wsl') return getWslFlatRows(state);
  return getEcosystemRows(state);
}

function getListForTab(state, tabIdx) {
  const tid = getTabId(tabIdx);
  let items = getUnfilteredRawForTab(state, tid);
  const catFilter = state.tabFilter?.[tid] || 'all';
  items = applyTabCategoryFilter(tid, items, catFilter);

  const q = (state.filter || '').trim();
  if (q) {
    if (tid === 'wsl') {
      const matchedDistros = new Set();
      for (const r of items) {
        if (matchesQuery('wsl', r, q)) matchedDistros.add(r.distro?.name);
      }
      items = items.filter((r) => (r.kind === 'distro' ? matchedDistros.has(r.distro?.name) : matchesQuery('wsl', r, q)));
    } else {
      items = items.filter((item) => matchesQuery(tid, item, q));
    }
  }

  const sortId = state.tabSort?.[tid] || TAB_SORTS[tid]?.[0]?.id || 'default';
  return applyTabSort(tid, items, sortId);
}

/**
 * Demultiplex SGR 1006 mouse packets (\x1b[<btn;col;rowM/m) out of raw stdin BEFORE
 * readline.emitKeypressEvents sees them, preventing leaked digit/'m' keypresses.
 */
export function createInputDemuxer(inputStream, onMouse) {
  const keyStream = new PassThrough();
  let pending = '';
  let flushTimer = null;

  const sgrRe = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;

  const clearFlush = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  inputStream.on('data', (chunk) => {
    clearFlush();
    const data = pending + chunk.toString('utf8');
    pending = '';

    // Hold ONLY an explicit partial SGR mouse prefix (\x1b[<...) across chunk boundaries.
    // Never hold lone \x1b (Esc) or \x1b[ (arrow key prefix) so Esc & arrows fire immediately!
    const tailIdx = data.lastIndexOf('\x1b[<');
    let processPart = data;
    if (tailIdx >= 0) {
      const tail = data.slice(tailIdx);
      if (/^\x1b\[<[\d;]*$/.test(tail) && tail.length < 24) {
        processPart = data.slice(0, tailIdx);
        pending = tail;
        flushTimer = setTimeout(() => {
          if (pending) {
            keyStream.write(pending);
            pending = '';
          }
        }, 30);
        flushTimer.unref?.();
      }
    }

    let last = 0;
    sgrRe.lastIndex = 0;
    let m;
    while ((m = sgrRe.exec(processPart)) !== null) {
      if (m.index > last) {
        keyStream.write(processPart.slice(last, m.index));
      }
      if (onMouse) {
        onMouse({
          btn: Number(m[1]),
          col: Number(m[2]),
          row: Number(m[3]),
          release: m[4] === 'm',
        });
      }
      last = m.index + m[0].length;
    }
    if (last < processPart.length) {
      keyStream.write(processPart.slice(last));
    }
  });

  return keyStream;
}

function isEnterKey(key, str) {
  return key?.name === 'return' || key?.name === 'enter' || str === '\r' || str === '\n';
}

function isUpKey(key) {
  return key?.name === 'up' || key?.sequence === '\x1b[A' || key?.sequence === '\x1bOA';
}

function isDownKey(key) {
  return key?.name === 'down' || key?.sequence === '\x1b[B' || key?.sequence === '\x1bOB';
}

function isLeftKey(key) {
  return key?.name === 'left' || key?.sequence === '\x1b[D' || key?.sequence === '\x1bOD';
}

function isRightKey(key) {
  return key?.name === 'right' || key?.sequence === '\x1b[C' || key?.sequence === '\x1bOC';
}

/**
 * Pure snapshot renderer: computes exact terminal frame for (cols x rows) and optional 1-based mouse hitMap.
 */
export function renderFrame(state, cols, rows, hitMap = null) {
  const W = Math.max(60, cols || 110);
  const H = Math.max(18, rows || 30);

  const installedCli = getInstalledList(state);
  const installedAll = getInstalledUnifiedList(state);
  const discover = getDiscoverList(state);
  const doctor = getDoctorItems(state);
  const ecoRows = getEcosystemRows(state);
  const countMap = {
    installed: installedAll.length,
    discover: discover.length,
    doctor: doctor.length,
    wsl: (state.wslInfo.distros || []).length,
    ecosystem: ecoRows.length,
  };
  const counts = TABS.map((t) => countMap[t.id]);

  const outdatedCount = installedCli.filter((h) => h.updateStatus === 'outdated').length;
  const repairCount = installedCli.filter((h) => h.health === 'needs-repair').length;
  const runningWsl = (state.wslInfo.distros || []).filter((d) => d.state === 'Running').length;

  const lines = [];

  // ── 1. Top Chrome (Wordmark + Version + Self-Update + Clickable Metric Chips) ──
  const spin = state.busy || state.loading ? ` ${theme.accent(SPINNER_FRAMES[state.spinIdx % SPINNER_FRAMES.length])}` : '';
  const appVer = `v${state.appVersion || getAppVersion()}`;
  const selfUpChip = state.selfUpdate?.updateAvailable
    ? ' ' + theme.chip(`${icons.update} v${state.selfUpdate.latestVersion}`, theme.accent)
    : '';
  const brandPrefix = ` ${theme.accent(icons.brand)} ${c.bold(theme.text('hm'))} ${theme.muted(appVer)}`;
  const brand = `${brandPrefix}${selfUpChip}${spin}`;

  const chipSpecs = [
    {
      id: 'installed',
      str: theme.chip(`${installedCli.length} CLI${state.detectDesktopApps ? ` · ${getDesktopList(state).length} app` : ''}`, theme.subtle),
    },
    {
      id: 'updates',
      str:
        outdatedCount > 0
          ? theme.chip(`${outdatedCount} update${outdatedCount > 1 ? 's' : ''}`, theme.warn)
          : theme.chip('up to date', theme.ok),
    },
    {
      id: 'doctor',
      str:
        repairCount > 0
          ? theme.chip(`${repairCount} repair`, theme.err)
          : doctor.length > 0
            ? theme.chip(`${doctor.length} doctor`, theme.warn)
            : theme.chip('clean', theme.ok),
    },
  ];
  if (W >= 92) {
    if (IS_WIN && state.wslInfo.available) {
      const wslRam = state.processInfo?.wslVm?.running
        ? ` ${formatBytes(state.processInfo.wslVm.ramBytes)}`
        : '';
      chipSpecs.push({
        id: 'wsl',
        str:
          runningWsl > 0
            ? theme.chip(`WSL ${runningWsl} on${wslRam}`, theme.ok)
            : theme.chip('WSL idle', theme.muted),
      });
    } else if (!IS_WIN) {
      chipSpecs.push({ id: 'platform', str: theme.chip(getPlatformLabel(), theme.accent2) });
    }
  }
  if (W >= 106 && state.processInfo?.totalAiRamBytes > 0) {
    const totalHostGb = Math.max(1, Math.round(os.totalmem() / (1024 ** 3)));
    const aiRamCompact = formatBytes(state.processInfo.totalAiRamBytes).replace(' GB', 'G').replace(' MB', 'M');
    chipSpecs.push({ id: 'ram', str: theme.chip(`AI ${aiRamCompact}/${totalHostGb}G`, theme.info) });
  }
  const rightChips = chipSpecs.map((ch) => ch.str).join(' ') + ' ';
  const gap1 = Math.max(1, W - visibleLength(brand) - visibleLength(rightChips));
  lines.push(truncateVisible(brand + ' '.repeat(gap1) + rightChips, W));

  if (hitMap) {
    hitMap.selfUpdateBtn = selfUpChip
      ? {
          row: 1,
          startCol: visibleLength(brandPrefix) + 2,
          endCol: visibleLength(brandPrefix) + visibleLength(selfUpChip),
        }
      : null;
    hitMap.topChips = [];
    let chipCol = visibleLength(brand) + gap1 + 1;
    for (const ch of chipSpecs) {
      const cw = visibleLength(ch.str);
      hitMap.topChips.push({ id: ch.id, row: 1, startCol: chipCol, endCol: Math.min(W, chipCol + cw - 1) });
      chipCol += cw + 1;
    }
  }

  // ── 2. Tab Strip ──
  const showTabIcons = W >= 96 && getIconMode() === 'nerd';
  const tabSegments = TABS.map((t, i) => {
    const ic = showTabIcons && icons[t.iconKey] ? `${icons[t.iconKey]} ` : '';
    const label = `${t.num} ${ic}${t.label} ${counts[i]}`;
    if (i === state.tab) return theme.tabActive(` ${label} `);
    return ` ${theme.muted(t.num)} ${ic ? theme.accent2(ic) : ''}${theme.subtle(t.label)} ${theme.muted(String(counts[i]))} `;
  });
  const sepText = ' │ ';
  const leftTabs = ' ' + tabSegments.join(theme.border(sepText));
  const themeShort = getTheme().name.split(' ')[0];
  const themeHint = W >= 96 ? `${theme.keyCap('t')} ${theme.muted(themeShort)}  ` : '';
  const helpHint = `${theme.keyCap('?')} ${theme.muted('help')} `;
  const rightHints = themeHint + helpHint;
  const maxLeftW = W - visibleLength(rightHints) - 1;
  const gap2 = Math.max(1, W - visibleLength(leftTabs) - visibleLength(rightHints));
  lines.push(truncateVisible(leftTabs, maxLeftW) + ' '.repeat(gap2) + rightHints);

  if (hitMap) {
    hitMap.tabs = [];
    let curCol = 2; // 1-based after leading space
    for (let i = 0; i < tabSegments.length; i++) {
      const segW = visibleLength(tabSegments[i]);
      if (curCol <= maxLeftW) {
        hitMap.tabs.push({ tabIdx: i, row: 2, startCol: curCol, endCol: Math.min(maxLeftW, curCol + segW - 1) });
      }
      curCol += segW + sepText.length;
    }
    const helpW = visibleLength(helpHint);
    const themeW = visibleLength(themeHint);
    hitMap.helpBtn = { row: 2, startCol: Math.max(1, W - helpW + 1), endCol: W };
    hitMap.themeBtn = themeW > 0
      ? { row: 2, startCol: Math.max(1, W - helpW - themeW + 1), endCol: Math.max(1, W - helpW) }
      : null;
    hitMap.rows = [];
    hitMap.modalItems = [];
    hitMap.confirmBtns = null;
  }

  const bodyH = Math.max(10, H - 3); // 2 header lines + 1 footer line

  // ── 3. Overlay Modals (Help / Live RAM / Theme Selector / Text Preview / Action Palette / Dedupe Picker / Confirm / Live Output) ──
  if (state.showHelp) {
    lines.push(...renderCenteredOverlay(W, bodyH, buildHelpModal(W, state)));
  } else if (state.psModal) {
    lines.push(...renderCenteredOverlay(W, bodyH, buildProcessesModal(state, W, bodyH)));
  } else if (state.themeModal) {
    const built = buildThemeModal(state.themeModal, W, bodyH);
    const placement = renderCenteredOverlay(W, bodyH, built.lines, true);
    lines.push(...placement.lines);
    if (hitMap) {
      const firstRow = 3 + placement.topPad + 3; // top border + blank + header + rule
      for (let i = 0; i < built.visibleCount; i++) {
        hitMap.modalItems.push({
          idx: built.scrollStart + i,
          rowStart: firstRow + i,
          rowEnd: firstRow + i,
          startCol: placement.leftPad + 2,
          endCol: placement.leftPad + placement.modalW - 1,
        });
      }
    }
  } else if (state.textModal) {
    lines.push(...renderTextModal(state.textModal, W, bodyH));
  } else if (state.actionMenu) {
    const modalLines = buildActionMenuModal(state.actionMenu, W);
    const placement = renderCenteredOverlay(W, bodyH, modalLines, true);
    lines.push(...placement.lines);
    if (hitMap) {
      const firstActionRow = 3 + placement.topPad + 1 + (state.actionMenu.subtitle ? 3 : 1);
      for (let i = 0; i < state.actionMenu.actions.length; i++) {
        hitMap.modalItems.push({
          idx: i,
          rowStart: firstActionRow + i,
          rowEnd: firstActionRow + i,
          startCol: placement.leftPad + 2,
          endCol: placement.leftPad + placement.modalW - 1,
        });
      }
    }
  } else if (state.picker) {
    const modalLines = buildDedupePickerModal(state.picker, W);
    const placement = renderCenteredOverlay(W, bodyH, modalLines, true);
    lines.push(...placement.lines);
    if (hitMap) {
      const firstCopyRow = 3 + placement.topPad + 1 + 3;
      for (let i = 0; i < state.picker.copies.length; i++) {
        hitMap.modalItems.push({
          idx: i,
          rowStart: firstCopyRow + i * 2,
          rowEnd: firstCopyRow + i * 2 + 1,
          startCol: placement.leftPad + 2,
          endCol: placement.leftPad + placement.modalW - 1,
        });
      }
    }
  } else if (state.confirm) {
    const modalLines = buildConfirmModal(state.confirm, W);
    const placement = renderCenteredOverlay(W, bodyH, modalLines, true);
    lines.push(...placement.lines);
    if (hitMap) {
      const btnRow = 3 + placement.topPad + placement.modalH - 3;
      const boxLeft = placement.leftPad + 1;
      hitMap.confirmBtns = {
        row: btnRow,
        yesStart: boxLeft + 1,
        yesEnd: boxLeft + 23,
        noStart: boxLeft + 24,
        noEnd: boxLeft + 41,
      };
    }
  } else if (state.modal) {
    lines.push(...renderLogModal(state.modal, W, bodyH, state.spinIdx));
  } else {
    // ── 4. Responsive Main Layout (3-Pane App Store for Discover >= 108 cols, 2-Pane >= 104 cols, Stacked < 104 cols) ──
    const activeTabId = getTabId(state.tab);
    if (activeTabId === 'discover' && W >= 108) {
      const railW = 19;
      const rightW = Math.min(40, Math.max(32, Math.floor(W * 0.32)));
      const midW = W - railW - rightW - 2;
      const railBox = buildDiscoverCategoryRail(state, railW, bodyH, hitMap);
      const midBox = buildMasterPanel(state, midW, bodyH, hitMap, { colOffset: railW + 1, skipFilterPills: true });
      const rightBox = buildInspectorPanel(state, rightW, bodyH);
      if (hitMap) {
        hitMap.inspectorBounds = { startCol: railW + midW + 3, endCol: W, startRow: 3, endRow: 2 + bodyH };
      }
      lines.push(...joinHorizontal(joinHorizontal(railBox, midBox, 1), rightBox, 1));
    } else if (W >= 104) {
      const rightW = Math.min(48, Math.max(36, Math.floor(W * 0.37)));
      const leftW = W - rightW - 1;
      const leftBox = buildMasterPanel(state, leftW, bodyH, hitMap);
      const rightBox = buildInspectorPanel(state, rightW, bodyH);
      if (hitMap) {
        hitMap.inspectorBounds = { startCol: leftW + 2, endCol: W, startRow: 3, endRow: 2 + bodyH };
      }
      lines.push(...joinHorizontal(leftBox, rightBox, 1));
    } else {
      const inspH = Math.min(10, Math.max(7, Math.floor(bodyH * 0.36)));
      const masterH = Math.max(6, bodyH - inspH);
      lines.push(...buildMasterPanel(state, W, masterH, hitMap));
      lines.push(...buildInspectorPanel(state, W, inspH));
      if (hitMap) {
        hitMap.inspectorBounds = { startCol: 1, endCol: W, startRow: 3 + masterH, endRow: 2 + bodyH };
      }
    }
  }

  // ── 5. Keycap Footer Bar ──
  lines.push(buildFooter(state, W));

  return lines.slice(0, H).join('\n');
}

function buildDiscoverCategoryRail(state, width, height, hitMap = null) {
  const innerW = Math.max(12, width - 2);
  const innerH = Math.max(6, height - 2);
  const rawAll = getUnfilteredRawForTab(state, 'discover');
  const filterDefs = TAB_FILTERS.discover;
  const activeFilter = state.tabFilter?.discover || 'all';
  const catIcons = {
    all: icons.star,
    new: icons.update,
    cli: icons.cli,
    app: icons.desktop,
    utility: icons.auto,
    mcp: icons.tabEcosystem || icons.cli,
    skill: icons.star,
    lsp: icons.brand,
  };

  if (hitMap) {
    hitMap.filterPills = [];
    hitMap.discoverHideBtn = null;
    hitMap.discoverLimitBtn = null;
  }

  const content = [];
  for (let i = 0; i < filterDefs.length; i++) {
    const f = filterDefs[i];
    if (f.id === 'cli') {
      content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
    }
    const cnt = applyTabCategoryFilter('discover', rawAll, f.id).length;
    const isAct = f.id === activeFilter;
    const prefix = isAct ? theme.accent(`${icons.pointer} `) : '  ';
    const ic = catIcons[f.id] ? `${catIcons[f.id]} ` : '';
    const leftTxt = prefix + (isAct ? c.bold(theme.accent(ic + f.label)) : theme.subtle(ic + f.label));
    const cntStr = isAct ? c.bold(theme.accent(String(cnt))) : theme.muted(String(cnt));
    const gap = Math.max(1, innerW - visibleLength(leftTxt) - visibleLength(cntStr) - 1);
    const line = leftTxt + ' '.repeat(gap) + cntStr + ' ';
    const rowIdx = 4 + content.length; // Row 1 chrome, Row 2 tabs, Row 3 top border, Row 4+ content
    if (hitMap) {
      hitMap.filterPills.push({
        tabId: 'discover',
        filterId: f.id,
        row: rowIdx,
        startCol: 2,
        endCol: width - 1,
      });
    }
    content.push(isAct ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
  }

  // Bottom quick controls (Hide installed + Per-category limit)
  const footerRows = 3;
  while (content.length < innerH - footerRows) content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

  const hideRow = 4 + content.length;
  const hideLbl = state.discoverHideInstalled
    ? ` ${theme.keyCap('H')} ${theme.ok('avail only')}`
    : ` ${theme.keyCap('H')} ${theme.muted('hide inst')}`;
  if (hitMap) hitMap.discoverHideBtn = { row: hideRow, startCol: 2, endCol: width - 1 };
  content.push(truncateVisible(hideLbl, innerW));

  const capVal = state.discoverLimit && state.discoverLimit > 0 ? `top ${state.discoverLimit}` : 'all';
  const limitRow = 4 + content.length;
  const limitLbl = ` ${theme.keyCap('L')} ${theme.accent2(`cap: ${capVal}`)}`;
  if (hitMap) hitMap.discoverLimitBtn = { row: limitRow, startCol: 2, endCol: width - 1 };
  content.push(truncateVisible(limitLbl, innerW));

  return renderBox({ title: theme.subtle('Categories'), width, height, content, focused: false });
}

function buildMasterPanel(state, width, height, hitMap = null, opts = {}) {
  const colOffset = opts.colOffset || 0;
  const skipFilterPills = Boolean(opts.skipFilterPills);
  const innerW = Math.max(10, width - 2);
  const innerH = Math.max(3, height - 2);
  const list = getListForTab(state, state.tab);
  const sel = state.selected[state.tab];

  const tabId = getTabId(state.tab);
  const tabMeta = TABS[state.tab];
  const filterBadge = state.filtering
    ? ` ${theme.accent2(`/${state.filter}▌`)}`
    : state.filter
      ? ` ${theme.accent2(`/${state.filter}`)}`
      : '';
  const activeCatLabel =
    tabId === 'discover' && skipFilterPills
      ? ` · ${(TAB_FILTERS.discover.find((f) => f.id === (state.tabFilter?.discover || 'all')) || { label: 'All' }).label}`
      : '';
  const title = c.bold(theme.accent(tabMeta.label + activeCatLabel)) + filterBadge;
  const rightTitle = list.length > 0 ? theme.muted(`${sel + 1}/${list.length}`) : theme.muted('0');

  const content = [];

  if (state.loading) {
    content.push('');
    const sp = theme.accent(SPINNER_FRAMES[state.spinIdx % SPINNER_FRAMES.length]);
    content.push(`  ${sp} ${theme.subtle(state.statusMessage || 'Scanning harnesses…')}`);
    return renderBox({ title, rightTitle, width, height, content, focused: true });
  }

  // Universal Filter Pills + Sort toolbar (Row 4 on every tab!) + Table header + hairline
  const rowCap = Math.max(1, innerH - 3);
  const scrollStart = Math.max(0, Math.min(sel - Math.floor(rowCap / 2), Math.max(0, list.length - rowCap)));
  const visible = list.slice(scrollStart, scrollStart + rowCap);

  // Build clickable filter pills + sort pill for current tab
  const rawAll = getUnfilteredRawForTab(state, tabId);
  const filterDefs = TAB_FILTERS[tabId] || [];
  const activeFilter = state.tabFilter?.[tabId] || 'all';
  const sortDefs = TAB_SORTS[tabId] || [{ id: 'default', label: 'Default' }];
  const activeSortId = state.tabSort?.[tabId] || sortDefs[0].id;
  const activeSort = sortDefs.find((s) => s.id === activeSortId) || sortDefs[0];

  const sortPillStr = theme.chip(`↕ ${activeSort.label} [s]`, theme.accent2);
  const sortPillW = visibleLength(sortPillStr);

  if (skipFilterPills) {
    // 3-pane Discover: left rail owns category selection, Row 4 shows active view summary + clickable Sort chip
    const capTxt = state.discoverLimit > 0 ? `top ${state.discoverLimit}/cat` : 'unlimited';
    const hideTxt = state.discoverHideInstalled ? ' · avail only' : '';
    const leftSummary = ` ${theme.muted(`${list.length} item${list.length === 1 ? '' : 's'} · ${capTxt}${hideTxt}`)}`;
    const toolGap = Math.max(1, innerW - visibleLength(leftSummary) - sortPillW - 1);
    content.push(truncateVisible(leftSummary, Math.max(4, innerW - sortPillW - 2)) + ' '.repeat(toolGap) + sortPillStr + ' ');
    if (hitMap) hitMap.sortPill = null;
  } else {
    const maxPillsW = Math.max(10, innerW - sortPillW - 3);
    const pillParts = [];
    let pillCol = colOffset + 3; // 1-based: col 1 left border, col 2 leading space, col 3 first pill
    if (hitMap) {
      hitMap.filterPills = [];
      hitMap.sortPill = null;
    }
    for (const f of filterDefs) {
      const cnt = applyTabCategoryFilter(tabId, rawAll, f.id).length;
      const labelText = `${f.label} ${cnt}`;
      const rendered = f.id === activeFilter ? theme.tabActive(` ${labelText} `) : theme.chip(labelText, theme.subtle);
      const pw = visibleLength(rendered);
      if (pillCol - (colOffset + 3) + pw > maxPillsW && pillParts.length > 0) break;
      if (hitMap) {
        hitMap.filterPills.push({ tabId, filterId: f.id, row: 4, startCol: pillCol, endCol: pillCol + pw - 1 });
      }
      pillParts.push(rendered);
      pillCol += pw + 1;
    }
    const leftPills = ' ' + pillParts.join(' ');
    const toolGap = Math.max(1, innerW - visibleLength(leftPills) - sortPillW - 1);
    content.push(truncateVisible(leftPills, Math.max(4, innerW - sortPillW - 2)) + ' '.repeat(toolGap) + sortPillStr + ' ');
  }

  if (hitMap) {
    hitMap.sortPill = { tabId, row: 4, startCol: colOffset + Math.max(2, width - sortPillW - 1), endCol: colOffset + width - 1 };
    if (visible.length > 0) {
      // Row 1: chrome, Row 2: tabs, Row 3: top border, Row 4: filter/sort bar, Row 5: col header, Row 6: rule, Row 7+: data rows
      for (let i = 0; i < visible.length; i++) {
        hitMap.rows.push({
          idx: scrollStart + i,
          row: 7 + i,
          startCol: colOffset + 2,
          endCol: colOffset + width - 1,
        });
      }
    }
  }

  if (tabId === 'installed') {
    const showSource = innerW >= 74;
    const typeW = 7;
    const verW = 10;
    const latW = 10;
    const stW = 10;
    const nameW = Math.min(20, Math.max(13, innerW - 3 - typeW - verW - latW - stW - (showSource ? 16 : 0)));
    const srcW = Math.max(8, innerW - 3 - typeW - nameW - verW - latW - stW);

    content.push(
      '   ' +
        padRight(theme.muted('TYPE'), typeW) +
        padRight(theme.muted('NAME'), nameW) +
        padRight(theme.muted('LOCAL'), verW) +
        padRight(theme.muted('LATEST'), latW) +
        padRight(theme.muted('STATUS'), stW) +
        (showSource ? theme.muted('SOURCE') : '')
    );
    content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

    if (list.length === 0) {
      content.push(`  ${theme.muted(state.filter || activeFilter !== 'all' ? 'No matching installed items.' : 'No harnesses detected. Press [2] to browse Discover.')}`);
    } else {
      for (let i = 0; i < visible.length; i++) {
        const idx = scrollStart + i;
        const h = visible[i];
        const isSel = idx === sel;
        const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';

        if (h.itemKind === 'app') {
          const typeCol = padRight(theme.ok(`${icons.desktop} APP`), typeW);
          const archTag = h.archMismatch ? theme.warn(` ${h.arch}!`) : '';
          const nameCol = padRight((isSel ? c.bold(theme.text(h.name)) : theme.text(h.name)) + archTag, nameW);
          const verCol = padRight(theme.subtle(sanitizeText(h.version || '—')), verW);
          const archCol = padRight(h.archMismatch ? theme.warn(h.arch) : theme.muted(sanitizeText(h.arch || '—')), latW);
          const stCol = padRight(h.runtime?.running ? theme.ok(`${icons.run} run`) : theme.info(`${icons.desktop} app`), stW);
          const linkedNote = h.harnessId ? ` · ${h.harnessId}` : '';
          const srcCol = showSource ? padRight(theme.muted(sanitizeText((h.source || '—') + linkedNote)), srcW) : '';
          const line = prefix + typeCol + nameCol + verCol + archCol + stCol + srcCol;
          content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
        } else {
          const typeCol = padRight(
            h.itemKind === 'tui' ? theme.accent(`${icons.cli} TUI`) : theme.accent2(`${icons.cli} CLI`),
            typeW
          );
          const dupTag = h.duplicates?.length ? theme.warn(` +${h.duplicates.length}`) : '';
          const archTag = h.archMismatch ? theme.warn(` ${h.arch}!`) : '';
          const nameCol = padRight((isSel ? c.bold(theme.text(h.name)) : theme.text(h.name)) + dupTag + archTag, nameW);
          const verCol = padRight(theme.subtle(sanitizeText(h.installedVersion || '—')), verW);
          const latText = formatLatestDisplay(h);
          const latCol = padRight(
            h.updateStatus === 'outdated' ? theme.warn(latText) : theme.muted(latText),
            latW
          );
          const stCol = padRight(statusBadge(h.updateStatus), stW);
          const srcCol = showSource ? padRight(theme.muted(sanitizeText(h.source || '—')), srcW) : '';
          const line = prefix + typeCol + nameCol + verCol + latCol + stCol + srcCol;
          content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
        }
      }
    }
  } else if (tabId === 'discover') {
    const showType = activeFilter === 'all' || activeFilter === 'new';
    const typeW = showType ? 6 : 0;
    const starW = innerW >= 46 ? 9 : 0;
    const viaW = innerW >= 52 ? 8 : 0;
    const stW = 8;
    const nameW = Math.max(14, innerW - 3 - typeW - starW - viaW - stW);

    content.push(
      '   ' +
        (showType ? padRight(theme.muted('TYPE'), typeW) : '') +
        padRight(theme.muted('NAME'), nameW) +
        (starW ? padRight(theme.muted('STARS'), starW) : '') +
        (viaW ? padRight(theme.muted('VIA'), viaW) : '') +
        theme.muted('STATE')
    );
    content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

    if (list.length === 0) {
      content.push(`  ${theme.muted('No matching Discover items.')}`);
    } else {
      for (let i = 0; i < visible.length; i++) {
        const idx = scrollStart + i;
        const h = visible[i];
        const isSel = idx === sel;
        const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
        const kindBadge =
          h.discoverKind === 'app'
            ? theme.ok('APP')
            : h.discoverKind === 'tui'
              ? theme.accent('TUI')
              : h.discoverKind === 'utility'
                ? theme.warn('UTIL')
                : h.discoverKind === 'mcp'
                  ? theme.accent2('MCP')
                  : h.discoverKind === 'skill'
                    ? theme.ok('SKL')
                    : h.discoverKind === 'lsp'
                      ? theme.info('LSP')
                      : theme.accent2('CLI');
        const newTag = h.isNew ? theme.accent(' NEW') : '';
        const nameMax = Math.max(8, nameW - 1 - (h.isNew ? 4 : 0));
        const safeName = truncateVisible(sanitizeText(h.name), nameMax);
        const nameCell = (isSel ? c.bold(theme.text(safeName)) : theme.text(safeName)) + newTag;
        const starText = h.stars ? `${icons.star} ${formatStars(h.stars)}` : '—';
        const viaCol = viaW
          ? padRight(truncateVisible(theme.subtle(sanitizeText(h.via || 'web')), viaW - 1), viaW)
          : '';
        const stCol = h.alreadyInstalled
          ? theme.ok(`${icons.check} inst`)
          : h.partialMatch
            ? theme.warn('◐ part')
            : theme.muted('avail');
        const line =
          prefix +
          (showType ? padRight(kindBadge, typeW) : '') +
          padRight(nameCell, nameW) +
          (starW ? padRight(truncateVisible(theme.accent(starText), starW - 1), starW) : '') +
          viaCol +
          stCol;
        content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
      }
    }
  } else if (tabId === 'doctor') {
    const sevW = 10;
    const subW = 12;
    const titleW = Math.max(16, innerW - 3 - sevW - subW);

    content.push(
      '  ' +
        padRight(theme.muted('TYPE'), sevW) +
        padRight(theme.muted('ISSUE / ARTIFACT'), titleW) +
        theme.muted('SIZE / INFO')
    );
    content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

    if (list.length === 0) {
      content.push('');
      content.push(`  ${theme.ok(`${icons.check} All clean — no duplicates, repairs, or leftover backups found.`)}`);
    } else {
      for (let i = 0; i < visible.length; i++) {
        const idx = scrollStart + i;
        const it = visible[i];
        const isSel = idx === sel;
        const sev =
          it.severity === 'ERROR'
            ? theme.err(c.bold(`${icons.error} repair`))
            : it.kind === 'not-in-path'
              ? theme.warn(`${icons.pathOff} path`)
              : it.kind === 'arch-mismatch'
                ? theme.warn(`${icons.warn} arch`)
                : it.severity === 'WARN'
                  ? theme.warn(`${icons.dup} dup`)
                  : it.severity === 'CLEAN'
                    ? theme.accent2(`${icons.old} old`)
                    : theme.muted(`${icons.shim} shim`);
        const prefix = isSel ? theme.accent(`${icons.pointer} `) : '  ';
        const line =
          prefix +
          padRight(sev, sevW) +
          padRight(isSel ? c.bold(theme.text(sanitizeText(it.title))) : theme.text(sanitizeText(it.title)), titleW) +
          theme.muted(sanitizeText(it.subtitle || ''));
        content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
      }
    }
  } else if (tabId === 'wsl') {
    // Tab 4: WSL
    const nameW = 24;
    const stW = 12;
    const verW = 11;

    content.push(
      '  ' +
        padRight(theme.muted('DISTRO / HARNESS'), nameW) +
        padRight(theme.muted('STATE / VER'), stW) +
        padRight(theme.muted('WSL / STAT'), verW) +
        theme.muted('DETAIL')
    );
    content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

    if (!state.wslInfo.available) {
      content.push(`  ${theme.muted(`WSL unavailable: ${sanitizeText(state.wslInfo.error || 'not installed')}`)}`);
    } else if (list.length === 0) {
      content.push(`  ${theme.muted(state.filter ? 'No matching WSL items.' : 'No WSL distributions found.')}`);
    } else {
      for (let i = 0; i < visible.length; i++) {
        const idx = scrollStart + i;
        const row = visible[i];
        const isSel = idx === sel;
        const prefix = isSel ? theme.accent(`${icons.pointer} `) : '  ';
        let line = '';
        if (row.kind === 'distro') {
          const st = row.distro.state === 'Running' ? theme.ok(`${icons.run} run`) : theme.muted(`${icons.stop} stop`);
          let note;
          if (row.scan?.scanned) {
            const age = row.scan.scannedAt ? formatRelativeAge(row.scan.scannedAt) : '';
            note = row.scan.cached
              ? `${row.scan.harnesses.length} cached${age ? ` · ${age}` : ''} · [w] rescan`
              : `${row.scan.harnesses.length} harness(es)${row.distro.state === 'Running' ? ' · [S] stop' : ''}`;
          } else {
            note = row.distro.state === 'Stopped'
              ? 'idle (saves RAM) · [w] scan'
              : '[w] scan · [S] stop';
          }
          line =
            prefix +
            padRight(c.bold(theme.text(row.distro.name)), nameW) +
            padRight(st, stW) +
            padRight(theme.muted(`WSL${row.distro.version}`), verW) +
            theme.subtle(note);
        } else {
          const h = row.harness;
          const hostMatch = state.harnesses.find((x) => x.id === h.id);
          const wslSt = getWslHarnessStatus(h, hostMatch);
          line =
            prefix +
            padRight(theme.subtle('  └─ ') + theme.text(h.name), nameW) +
            padRight(theme.subtle(sanitizeText(h.installedVersion || '—')), stW) +
            padRight(statusBadge(wslSt), verW) +
            theme.muted(sanitizeText(h.activePath));
        }
        content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
      }
    }
  } else {
    // Tab: Ecosystem (MCP Servers, Skills, Auth/Config)
    const kindW = 9;
    const nameW = 24;
    const srcW = 18;
    const showDetail = innerW >= 62;

    content.push(
      '  ' +
        padRight(theme.muted('TYPE'), kindW) +
        padRight(theme.muted('NAME'), nameW) +
        padRight(theme.muted('SOURCE / STATUS'), srcW) +
        (showDetail ? theme.muted('DETAIL') : '')
    );
    content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

    if (list.length === 0) {
      content.push(`  ${theme.muted('No MCP servers, skills, or harness configs found.')}`);
    } else {
      for (let i = 0; i < visible.length; i++) {
        const idx = scrollStart + i;
        const it = visible[i];
        const isSel = idx === sel;
        const prefix = isSel ? theme.accent(`${icons.pointer} `) : '  ';
        const kindBadge =
          it.kind === 'mcp'
            ? it.mcp?.broken
              ? theme.err(`${icons.warn} mcp`)
              : theme.accent2(`${icons.cli} mcp`)
            : it.kind === 'skill'
              ? theme.ok(`${icons.star} skill`)
              : it.kind === 'lsp'
                ? it.lsp?.broken
                  ? theme.err(`${icons.warn} lsp`)
                  : it.lsp?.inPath
                    ? theme.info(`${icons.ok} lsp`)
                    : theme.warn(`${icons.pathOff} lsp`)
                : it.config?.configured
                  ? theme.ok(`${icons.ok} cfg`)
                  : theme.muted(`${icons.avail} cfg`);
        const srcCol =
          it.kind === 'config'
            ? it.config?.configured
              ? theme.ok('configured')
              : theme.muted('not set')
            : theme.subtle(sanitizeText(it.source || '—'));
        const line =
          prefix +
          padRight(kindBadge, kindW) +
          padRight(isSel ? c.bold(theme.text(sanitizeText(it.name))) : theme.text(sanitizeText(it.name)), nameW) +
          padRight(srcCol, srcW) +
          (showDetail ? theme.muted(sanitizeText(it.detail || '')) : '');
        content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
      }
    }
  }

  return renderBox({ title, rightTitle, width, height, content, focused: true });
}

function kvRow(label, value, innerW) {
  const lbl = padRight(theme.muted(label), 10);
  return ' ' + lbl + truncateVisible(value, Math.max(4, innerW - 12));
}

function buildInspectorPanel(state, width, height) {
  const innerW = Math.max(16, width - 2);
  const list = getListForTab(state, state.tab);
  const item = list[state.selected[state.tab]];
  const content = [];

  const tabId = getTabId(state.tab);
  if (!item) {
    content.push(' ' + theme.muted('Select an item to inspect details.'));
    return renderBox({ title: theme.subtle('Inspector'), width, height, content, focused: false });
  }

  const sep = ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2)));

  if (tabId === 'installed' && item.itemKind === 'app') {
    const linked = item.harnessId ? state.harnesses.find((h) => h.id === item.harnessId) : null;
    content.push(` ${c.bold(theme.text(item.name))} ${theme.muted(`· ${item.vendor}`)}`);
    content.push(sep);
    content.push(kvRow('Kind', theme.ok(`${icons.desktop} Desktop App`), innerW));
    content.push(kvRow('Version', theme.text(sanitizeText(item.version || '—')), innerW));
    if (item.arch) {
      const archVal = item.archMismatch
        ? theme.warn(`${icons.warn} ${item.archLabel}`)
        : theme.ok(`${icons.ok} ${item.archLabel}`);
      content.push(kvRow('Arch', archVal, innerW));
    }
    if (item.runtime?.running) {
      content.push(kvRow('Runtime', theme.ok(`${icons.run} running (${formatBytes(item.runtime.ramBytes)})`), innerW));
    }
    content.push(kvRow('Category', theme.subtle(item.category || 'Desktop App'), innerW));
    content.push(kvRow('Source', theme.accent2(sanitizeText(item.source || '—')), innerW));
    if (linked) {
      const cliStatus = linked.installed
        ? theme.ok(`${icons.cli} ${linked.name} v${sanitizeText(linked.installedVersion || '?')}`)
        : theme.muted(`${icons.avail} ${linked.name} (CLI not installed)`);
      content.push(kvRow('CLI', cliStatus, innerW));
    }
    content.push(kvRow('Path', theme.muted(sanitizeText(item.installPath || '—')), innerW));
    if (item.description) {
      content.push('');
      for (const l of wrapText(item.description, innerW - 2).slice(0, 2)) {
        content.push(' ' + theme.subtle(l));
      }
    }
    content.push('');
    content.push(sep);
    const acts = [];
    if (item.launchAction) acts.push(`${theme.keyCap('l')} ${theme.text('launch')}`);
    acts.push(`${theme.keyCap('a')} ${theme.subtle('toggle apps')}`);
    content.push(' ' + acts.join('  '));
  } else if (tabId === 'installed') {
    content.push(` ${c.bold(theme.text(item.name))} ${theme.muted(`· ${item.vendor}`)}`);
    content.push(sep);
    content.push(kvRow('Kind', item.itemKind === 'tui' ? theme.accent(`${icons.cli} Agent TUI`) : theme.accent2(`${icons.cli} CLI Harness`), innerW));
    content.push(kvRow('Status', statusBadge(item.updateStatus), innerW));
    content.push(kvRow('PATH', item.inPath ? theme.ok(`${icons.pathOk} on PATH`) : theme.warn(`${icons.pathOff} missing from PATH`), innerW));
    if (item.arch) {
      const archVal = item.archMismatch
        ? theme.warn(`${icons.warn} ${item.archLabel}`)
        : theme.ok(`${icons.ok} ${item.archLabel} (native)`);
      content.push(kvRow('Arch', archVal, innerW));
    }
    content.push(kvRow('Version', `${theme.text(sanitizeText(item.installedVersion || '—'))} ${theme.muted('→')} ${theme.accent2(formatLatestDisplay(item))}`, innerW));
    content.push(kvRow('Source', theme.subtle(sanitizeText(item.source || '—')), innerW));
    if (state.detectDesktopApps && item.desktopApp) {
      const extra = item.desktopApps?.length > 1 ? ` +${item.desktopApps.length - 1}` : '';
      content.push(
        kvRow('Desktop', theme.ok(`${icons.desktop} ${item.desktopApp.name} v${sanitizeText(item.desktopApp.version || '?')}${extra}`), innerW)
      );
    }
    if (item.runtime?.running) {
      content.push(kvRow('Runtime', theme.ok(`${icons.run} running (${formatBytes(item.runtime.ramBytes)})`), innerW));
    }
    if (item.sizeBytes) content.push(kvRow('Install', theme.subtle(formatBytes(item.sizeBytes)), innerW));
    if (item.dataBytes > 0) {
      const cachePart = item.cacheBytes > 0 ? ` · ${formatBytes(item.cacheBytes)} cache` : '';
      content.push(kvRow('Data', theme.subtle(`${formatBytes(item.dataBytes)}${cachePart}`), innerW));
    }
    if (item.pinnedVersion) {
      content.push(kvRow('Pinned', theme.accent2(`v${item.pinnedVersion} (skipped in update all)`), innerW));
    }
    content.push(kvRow('Path', theme.muted(sanitizeText(item.activePath || '—')), innerW));
    content.push(kvRow('Update', theme.accent2(sanitizeText(item.updateAction?.label || 'Manual')), innerW));

    if (item.healthNote) {
      content.push('');
      for (const l of wrapText(item.healthNote, innerW - 2)) content.push(' ' + theme.err(l));
    }
    if (item.healthDetail) {
      for (const l of wrapText(`Log: ${item.healthDetail}`, innerW - 2).slice(0, 2)) {
        content.push(' ' + theme.warn(l));
      }
    }
    if (item.duplicates?.length) {
      content.push('');
      content.push(` ${theme.warn(`▲ ${item.duplicates.length} duplicate install(s):`)}`);
      for (const d of item.duplicates.slice(0, 2)) {
        content.push(' ' + truncateVisible(theme.muted(`  • ${d.source} (${d.sizeBytes ? formatBytes(d.sizeBytes) : d.reason})`), innerW - 1));
      }
    }
    if (content.length + 2 < height - 2) {
      content.push('');
      content.push(sep);
      const acts = [];
      if (item.health === 'needs-repair') acts.push(`${theme.keyCap('u')} ${theme.text('repair')}`);
      else if (item.updateAction?.cmd) acts.push(`${theme.keyCap('u')} ${theme.text('update')}`);
      if (item.duplicates?.length) acts.push(`${theme.keyCap('x')} ${theme.warn('fix dupes')}`);
      if (!item.inPath && item.addToPathAction) acts.push(`${theme.keyCap('p')} ${theme.warn('add PATH')}`);
      if (item.doctorAction) acts.push(`${theme.keyCap('d')} ${theme.text('doctor')}`);
      if (acts.length) content.push(' ' + acts.join('  '));
    }
  } else if (tabId === 'discover') {
    const kindLabels = {
      cli: 'CLI Harness',
      tui: 'Agent TUI',
      app: 'Desktop App',
      utility: 'Coding Utility',
      mcp: 'MCP Server',
      skill: 'Agent Skill Pack',
      lsp: 'Language Server (LSP)',
    };
    content.push(` ${c.bold(theme.text(item.name))} ${theme.muted(`· ${item.vendor}`)}`);
    content.push(sep);
    content.push(kvRow('Kind', theme.accent2(kindLabels[item.discoverKind] || item.category || 'Tool'), innerW));
    content.push(
      kvRow(
        'Status',
        item.alreadyInstalled
          ? theme.ok(`${icons.check} Installed`)
          : item.partialMatch
            ? theme.warn('◐ Partial pack installed')
            : theme.subtle(`${icons.avail} Available`),
        innerW
      )
    );
    if (item.stars) content.push(kvRow('Stars', theme.accent(`${icons.star} ${formatStars(item.stars)}`), innerW));
    if (item.latestVersion) content.push(kvRow('Latest', theme.accent2(sanitizeText(item.latestVersion)), innerW));
    if (item.addedAt) {
      content.push(kvRow('Added', item.isNew ? theme.accent(`${item.addedAt} · NEW`) : theme.muted(item.addedAt), innerW));
    }
    content.push(kvRow('Category', theme.subtle(item.category || '—'), innerW));
    content.push(kvRow('Via', theme.info(item.via || 'web'), innerW));
    if (item.homepage) content.push(kvRow('Home', theme.muted(item.homepage), innerW));
    content.push('');
    for (const l of wrapText(item.description || '', innerW - 2).slice(0, 4)) {
      content.push(' ' + theme.subtle(l));
    }
    content.push('');
    content.push(' ' + theme.muted('Install command:'));
    for (const l of wrapText(item.defaultInstall?.label || 'Manual', innerW - 3).slice(0, 3)) {
      content.push('  ' + theme.accent2(l));
    }
    if (item.shimOnly) {
      content.push(' ' + theme.warn('○ VS Code shim detected — press [i] to install CLI.'));
    }
    content.push('');
    content.push(sep);
    const dActs = [];
    if (item.defaultInstall?.cmd) dActs.push(`${theme.keyCap('i')} ${theme.ok(item.alreadyInstalled ? 'reinstall' : 'install')}`);
    if (item.homepage) dActs.push(`${theme.keyCap('o')} ${theme.subtle('web')}`);
    dActs.push(`${theme.keyCap('Enter')} ${theme.text('more')}`);
    content.push(' ' + dActs.join(' '));
  } else if (tabId === 'doctor') {
    if (item.kind === 'repair') {
      content.push(` ${c.bold(theme.err(item.harness.name))} ${theme.muted('· repair needed')}`);
      content.push(sep);
      for (const l of wrapText(item.detail, innerW - 2)) content.push(' ' + theme.text(l));
      if (item.harness.healthDetail) {
        content.push('');
        content.push(' ' + theme.muted('Last update.log error:'));
        for (const l of wrapText(item.harness.healthDetail, innerW - 2).slice(0, 3)) {
          content.push(' ' + theme.warn(l));
        }
      }
      content.push('');
      content.push(kvRow('Repair', theme.accent2(item.harness.repairAction?.label || 'manual'), innerW));
      if (item.harness.doctorAction) content.push(kvRow('Doctor', theme.accent2(item.harness.doctorAction.label), innerW));
      content.push('');
      content.push(` ${theme.keyCap('f')} ${theme.text('repair + verify')}  ${theme.keyCap('o')} ${theme.text('native doctor')}`);
    } else if (item.kind === 'not-in-path') {
      content.push(` ${c.bold(theme.warn(item.harness.name))} ${theme.muted('· missing from PATH')}`);
      content.push(sep);
      content.push(kvRow('Binary', theme.subtle(sanitizeText(item.harness.activePath)), innerW));
      content.push(kvRow('Dir', theme.accent2(sanitizeText(item.harness.activeDir)), innerW));
      content.push('');
      for (const l of wrapText('Found on disk, but its directory is not in your Windows PATH.', innerW - 2)) {
        content.push(' ' + theme.subtle(l));
      }
      content.push('');
      content.push(` ${theme.keyCap('p')} ${theme.text('add to User PATH')}`);
    } else if (item.kind === 'duplicate') {
      content.push(` ${c.bold(theme.warn(item.harness.name))} ${theme.muted('· duplicate')}`);
      content.push(sep);
      content.push(kvRow('Kept', theme.ok(sanitizeText(item.harness.source)), innerW));
      content.push(kvRow('Dup', theme.warn(sanitizeText(item.duplicate.source)), innerW));
      content.push(kvRow('Version', theme.subtle(sanitizeText(item.duplicate.version || '—')), innerW));
      if (item.duplicate.sizeBytes) content.push(kvRow('Disk', theme.subtle(formatBytes(item.duplicate.sizeBytes)), innerW));
      content.push(kvRow('Reason', theme.muted(item.duplicate.reason), innerW));
      content.push(kvRow('Path', theme.muted(sanitizeText(item.duplicate.path)), innerW));
      content.push(kvRow('Action', theme.accent2(sanitizeText(item.duplicate.removeAction?.label || 'Manual')), innerW));
      content.push('');
      content.push(` ${theme.keyCap('x')} ${theme.warn('choose kept')}  ${theme.keyCap('d')} ${theme.text('remove')}  ${theme.keyCap('D')} ${theme.text('all')}`);
    } else if (item.kind === 'arch-mismatch') {
      const target = item.harness || item.desktopApp;
      content.push(` ${c.bold(theme.warn(target.name))} ${theme.muted('· architecture mismatch')}`);
      content.push(sep);
      content.push(kvRow('Installed', theme.warn(`${icons.warn} ${target.arch}`), innerW));
      content.push(kvRow('Host OS', theme.ok(target.hostArch), innerW));
      content.push(kvRow('Path', theme.muted(sanitizeText(target.activePath || target.installPath || '—')), innerW));
      content.push('');
      for (const l of wrapText(item.detail, innerW - 2).slice(0, 3)) {
        content.push(' ' + theme.subtle(l));
      }
      if (item.harness?.fixArchAction) {
        content.push('');
        content.push(kvRow('Action', theme.accent2(sanitizeText(item.harness.fixArchAction.label)), innerW));
        if (item.harness.fixArchAction.cmd) {
          content.push('');
          content.push(` ${theme.keyCap('f')} ${theme.text(item.harness.fixArchAction.available ? `reinstall ${target.hostArch}` : 'check update')}`);
        }
      }
    } else if (item.kind === 'artifact') {
      content.push(` ${c.bold(theme.accent2(sanitizeText(item.artifact.name)))}`);
      content.push(sep);
      content.push(kvRow('Type', theme.subtle(item.artifact.type), innerW));
      content.push(kvRow('Size', theme.warn(formatBytes(item.artifact.sizeBytes)), innerW));
      content.push(kvRow('Path', theme.muted(sanitizeText(item.artifact.path)), innerW));
      content.push('');
      content.push(` ${theme.keyCap('c')} ${theme.text('clean .old')}  ${theme.keyCap('C')} ${theme.text('clean all')}`);
    } else {
      content.push(` ${c.bold(theme.text(item.title))}`);
      content.push(sep);
      content.push(kvRow('Path', theme.muted(sanitizeText(item.detail)), innerW));
    }
  } else if (tabId === 'wsl') {
    // Tab 4: WSL Inspector
    if (item.kind === 'distro') {
      content.push(` ${c.bold(theme.text(item.distro.name))} ${theme.muted(`· WSL${item.distro.version}`)}`);
      content.push(sep);
      content.push(kvRow('State', item.distro.state === 'Running' ? theme.ok(`${icons.run} Running`) : theme.muted(`${icons.stop} Stopped`), innerW));
      if (item.scan?.scanned) {
        const age = item.scan.scannedAt ? formatRelativeAge(item.scan.scannedAt) : '';
        content.push(
          kvRow('Scan', theme.subtle(`${item.scan.harnesses.length} harness(es)${item.scan.cached ? ` · cached ${age}` : ' · live'}`), innerW)
        );
      }
      content.push('');
      if (item.distro.state === 'Stopped') {
        for (const l of wrapText('Stopped distros are never auto-woken so WSL2 stays off and RAM stays free. Press [w] to scan live.', innerW - 2)) {
          content.push(' ' + theme.subtle(l));
        }
      } else {
        content.push(' ' + theme.subtle('Distro is running. Press [w] to rescan or [S] to stop & reclaim RAM.'));
      }
      content.push('');
      const wslActs = [`${theme.keyCap('w')} ${theme.text('scan')}`];
      if (item.distro.state === 'Running') wslActs.push(`${theme.keyCap('S')} ${theme.warn('stop distro')}`);
      content.push(' ' + wslActs.join('  '));
    } else {
      const hostMatch = state.harnesses.find((x) => x.id === item.harness.id);
      const wslSt = getWslHarnessStatus(item.harness, hostMatch);
      content.push(` ${c.bold(theme.text(item.harness.name))} ${theme.muted(`· WSL:${item.distro.name}`)}`);
      content.push(sep);
      content.push(kvRow('Status', statusBadge(wslSt), innerW));
      content.push(kvRow('Version', `${theme.text(sanitizeText(item.harness.installedVersion))} ${theme.muted('→')} ${theme.accent2(formatLatestDisplay(hostMatch))}`, innerW));
      content.push(kvRow('Path', theme.muted(sanitizeText(item.harness.activePath)), innerW));
      content.push(kvRow('Update', theme.accent2(sanitizeText(item.harness.updateLabel)), innerW));
      content.push('');
      content.push(` ${theme.keyCap('u')} ${theme.text('update in WSL')}  ${theme.keyCap('Enter')} ${theme.subtle('actions')}`);
    }
  } else {
    // Tab: Ecosystem Inspector (MCP / Skill / Config)
    if (item.kind === 'mcp') {
      const s = item.mcp;
      content.push(` ${c.bold(theme.accent2(sanitizeText(s.name)))} ${theme.muted('· MCP server')}`);
      content.push(sep);
      content.push(kvRow('Tool', theme.text(sanitizeText(s.source)), innerW));
      content.push(kvRow('Transport', theme.subtle(sanitizeText(s.transport)), innerW));
      content.push(kvRow('Target', s.broken ? theme.err(sanitizeText(s.target)) : theme.accent2(sanitizeText(s.target)), innerW));
      if (s.sharedCount > 1) content.push(kvRow('Shared', theme.warn(`configured in ${s.sharedCount} places`), innerW));
      if (s.broken) content.push(kvRow('Health', theme.err('executable path missing on disk'), innerW));
      content.push(kvRow('Config', theme.muted(sanitizeText(s.configPath)), innerW));
    } else if (item.kind === 'skill') {
      const sk = item.skill;
      content.push(` ${c.bold(theme.ok(sanitizeText(sk.name)))} ${theme.muted('· skill')}`);
      content.push(sep);
      content.push(kvRow('Scopes', theme.accent2(sanitizeText(sk.scopes.join(', '))), innerW));
      const allPaths = sk.paths?.length ? sk.paths : [sk.path];
      for (let pi = 0; pi < allPaths.length; pi++) {
        content.push(kvRow(pi === 0 ? 'File' : 'Copy', theme.muted(sanitizeText(allPaths[pi])), innerW));
      }
      if (sk.description) {
        content.push('');
        for (const l of wrapText(sk.description, innerW - 2)) {
          content.push(' ' + theme.subtle(l));
        }
      }
    } else if (item.kind === 'lsp') {
      const l = item.lsp;
      content.push(` ${c.bold(theme.info(sanitizeText(l.name)))} ${theme.muted('· LSP server')}`);
      content.push(sep);
      content.push(kvRow('Language', theme.text(sanitizeText(l.language)), innerW));
      content.push(kvRow('Command', theme.accent2(sanitizeText(l.command)), innerW));
      content.push(
        kvRow(
          'PATH',
          l.broken
            ? theme.err('missing binary on disk')
            : l.inPath
              ? theme.ok(`${icons.pathOk} on PATH`)
              : theme.warn(`${icons.pathOff} ${l.source}`),
          innerW
        )
      );
      if (l.configuredIn?.length) {
        content.push(kvRow('Wired in', theme.ok(l.configuredIn.join(', ')), innerW));
      }
      content.push(kvRow('Path', theme.muted(sanitizeText(l.path)), innerW));
    } else {
      const cfg = item.config;
      content.push(` ${c.bold(theme.text(sanitizeText(cfg.name)))} ${theme.muted('· config')}`);
      content.push(sep);
      content.push(kvRow('Status', cfg.configured ? theme.ok(`${icons.ok} configured`) : theme.muted(`${icons.avail} not configured`), innerW));
      for (const f of cfg.files.length ? cfg.files : [cfg.primaryPath]) {
        content.push(kvRow('Path', theme.muted(sanitizeText(f)), innerW));
      }
    }
    content.push('');
    content.push(` ${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('g')} ${theme.subtle('filter')}  ${theme.keyCap('s')} ${theme.subtle('sort')}  ${theme.keyCap('Enter')} ${theme.text('actions')}`);
  }

  // Scrollable Inspector viewport
  const innerH = Math.max(3, height - 2);
  const maxScroll = Math.max(0, content.length - innerH);
  const scrollOff = Math.max(0, Math.min(state.inspectorScroll || 0, maxScroll));
  const sliced = content.slice(scrollOff, scrollOff + innerH);
  const rightTitle = maxScroll > 0
    ? theme.muted(`${scrollOff + 1}-${Math.min(content.length, scrollOff + innerH)}/${content.length} [ ]`)
    : '';

  return renderBox({ title: theme.subtle('Inspector'), rightTitle, width, height, content: sliced, focused: false });
}

function renderCenteredOverlay(totalW, totalH, modalLines, withMeta = false) {
  const modalH = modalLines.length;
  const modalW = modalLines[0] ? visibleLength(modalLines[0]) : 40;
  const topPad = Math.max(0, Math.floor((totalH - modalH) / 2));
  const leftPadLen = Math.max(0, Math.floor((totalW - modalW) / 2));
  const leftPad = ' '.repeat(leftPadLen);

  const out = [];
  for (let i = 0; i < topPad; i++) out.push('');
  for (const l of modalLines) out.push(leftPad + l);
  while (out.length < totalH) out.push('');
  const sliced = out.slice(0, totalH);
  return withMeta ? { lines: sliced, topPad, leftPad: leftPadLen, modalW, modalH } : sliced;
}

function buildActionMenuModal(menu, totalW) {
  const boxW = Math.min(Math.max(54, totalW - 12), 72);
  const innerW = boxW - 2;
  const content = [''];
  if (menu.subtitle) {
    content.push(' ' + truncateVisible(theme.muted(sanitizeText(menu.subtitle)), innerW - 2));
    content.push('');
  }
  for (let i = 0; i < menu.actions.length; i++) {
    const act = menu.actions[i];
    const isSel = i === menu.selected;
    const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
    const num = theme.accent(`[${i + 1}] `);
    const lbl = isSel ? c.bold(theme.text(act.label)) : theme.text(act.label);
    const hint = act.hint ? `  ${theme.muted(sanitizeText(act.hint))}` : '';
    const line = prefix + num + lbl + hint;
    content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
  }
  content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  content.push(
    ` ${theme.keyCap('↑↓')} / ${theme.keyCap(`1-${menu.actions.length}`)} ${theme.subtle('select')}   ` +
      `${theme.keyCap('Enter')} ${c.bold(theme.ok('Run'))}   ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`
  );
  content.push('');

  return renderBox({
    title: c.bold(theme.accent(`Actions · ${sanitizeText(menu.title)}`)),
    width: boxW,
    height: content.length + 2,
    content,
    focused: true,
  });
}

function buildDedupePickerModal(pk, totalW) {
  const boxW = Math.min(Math.max(64, totalW - 8), 86);
  const innerW = boxW - 2;
  const content = [
    '',
    ' ' + theme.subtle('Choose which installation to KEEP (all other copies will be removed):'),
    '',
  ];

  for (let i = 0; i < pk.copies.length; i++) {
    const cp = pk.copies[i];
    const isSel = i === pk.selected;
    const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
    const roleBadge = cp.role === 'ACTIVE' ? theme.ok('ACTIVE') : theme.warn('DUP   ');
    const sz = cp.sizeBytes ? theme.muted(` (${formatBytes(cp.sizeBytes)})`) : '';
    const line1 =
      prefix +
      theme.accent(`[${i + 1}] `) +
      roleBadge +
      '  ' +
      (isSel ? c.bold(theme.text(sanitizeText(cp.source))) : theme.text(sanitizeText(cp.source))) +
      '  ' +
      theme.subtle(`v${sanitizeText(cp.version || '—')}`) +
      sz;
    const line2 = '       ' + theme.muted(sanitizeText(cp.path));
    content.push(isSel ? paintSelectedRow(line1, innerW) : truncateVisible(line1, innerW));
    content.push(truncateVisible(line2, innerW));
  }

  content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  content.push(
    ` ${theme.keyCap('↑↓')} / ${theme.keyCap(`1-${pk.copies.length}`)} ${theme.subtle('select copy to keep')}   ` +
      `${theme.keyCap('Enter')} ${c.bold(theme.ok('Continue'))}   ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`
  );
  content.push('');

  return renderBox({
    title: c.bold(theme.warn(`Deduplicate · ${pk.harness.name}`)),
    rightTitle: theme.muted(`${pk.copies.length} installs`),
    width: boxW,
    height: content.length + 2,
    content,
    focused: true,
  });
}

function buildConfirmModal(cf, totalW) {
  const boxW = Math.min(Math.max(54, totalW - 10), 78);
  const innerW = boxW - 2;
  const sel = cf.selected === 1 ? 1 : 0; // 0 = Confirm & Run, 1 = Cancel
  const content = [''];
  for (const raw of cf.lines) {
    if (!raw) {
      content.push('');
    } else {
      content.push(' ' + truncateVisible(raw, innerW - 2));
    }
  }
  content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const yesBtn = sel === 0
    ? theme.tabActive(` ${icons.pointer} [y] Confirm & Run `)
    : ` ${theme.keyCap('y')} ${theme.ok('Confirm & Run')} `;
  const noBtn = sel === 1
    ? theme.tabActive(` ${icons.pointer} [n] Cancel `)
    : ` ${theme.keyCap('n')} ${theme.subtle('Cancel')} `;
  content.push(` ${yesBtn}   ${noBtn}   ${theme.muted('←→ / Enter')}`);
  content.push('');
  return renderBox({
    title: c.bold(theme.warn(`Confirm · ${cf.title}`)),
    width: boxW,
    height: content.length + 2,
    content,
    focused: true,
  });
}

function buildThemeModal(tm, totalW, totalH) {
  const boxW = Math.min(Math.max(60, totalW - 10), 82);
  const innerW = boxW - 2;
  const themes = tm.themes || listThemes();
  const sel = Math.max(0, Math.min(tm.selected || 0, themes.length - 1));
  const maxVisible = Math.max(6, Math.min(themes.length, totalH - 8));
  const scrollStart = Math.max(0, Math.min(sel - Math.floor(maxVisible / 2), Math.max(0, themes.length - maxVisible)));
  const visible = themes.slice(scrollStart, scrollStart + maxVisible);

  const content = [
    ` ${theme.subtle('Live preview active — move ↑↓ to try themes, Enter to save, Esc to revert.')}`,
    ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))),
  ];

  const swW = 7;
  const nameW = 24;
  const modeW = 7;
  for (let i = 0; i < visible.length; i++) {
    const idx = scrollStart + i;
    const t = visible[i];
    const isSel = idx === sel;
    const isOrig = t.id === tm.originalThemeId;
    const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
    const swatches = padRight(renderThemeSwatches(t), swW);
    const label = (isSel ? c.bold(theme.text(t.name)) : theme.text(t.name)) + (isOrig ? theme.muted(' ●') : '');
    const modeCol =
      t.mode === 'light'
        ? theme.warn('light')
        : t.mode === 'auto'
          ? theme.info('auto')
          : theme.muted('dark');
    const line =
      prefix +
      swatches +
      padRight(label, nameW) +
      padRight(modeCol, modeW) +
      theme.subtle(t.description || '');
    content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
  }

  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  content.push(
    ` ${theme.keyCap('↑↓')} ${theme.subtle('live preview')}   ${theme.keyCap('Enter')} ${c.bold(theme.ok('Save Theme'))}   ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`
  );

  const active = themes[sel];
  return {
    lines: renderBox({
      title: c.bold(theme.accent(`Theme Selector · ${active?.name || ''}`)),
      rightTitle: theme.muted(`${sel + 1}/${themes.length}`),
      width: boxW,
      height: content.length + 2,
      content,
      focused: true,
    }),
    scrollStart,
    visibleCount: visible.length,
  };
}

function buildProcessesModal(state, totalW, totalH) {
  const boxW = Math.min(Math.max(58, totalW - 10), 78);
  const innerW = boxW - 2;
  const proc = state.processInfo || { totalAiRamBytes: 0, wslVm: { running: false, ramBytes: 0 }, activeProcesses: [] };
  const hostTotal = os.totalmem();
  const hostPct = hostTotal > 0 ? ((proc.totalAiRamBytes / hostTotal) * 100).toFixed(1) : '0.0';
  const wslLine = proc.wslVm?.running
    ? theme.warn(`${formatBytes(proc.wslVm.ramBytes)} running`)
    : theme.muted('stopped (0 B)');

  const content = [
    '',
    ` ${theme.muted('Tracked AI RAM:')}  ${c.bold(theme.info(formatBytes(proc.totalAiRamBytes)))} ${theme.subtle(`of ${formatBytes(hostTotal)} host (${hostPct}%)`)}`,
    ` ${theme.muted('WSL2 VM (vmmem):')} ${wslLine}`,
    '',
    ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))),
    `  ${padRight(theme.muted('PROCESS'), 24)}${padRight(theme.muted('PROCS'), 8)}${padRight(theme.muted('RAM'), 12)}${theme.muted('SHARE')}`,
    ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))),
  ];

  const procs = proc.activeProcesses || [];
  const maxRows = Math.max(4, Math.min(procs.length || 1, totalH - 12));
  if (procs.length === 0) {
    content.push(`  ${theme.muted('No tracked AI harnesses or companion apps currently running.')}`);
  } else {
    const barW = Math.max(6, Math.min(18, innerW - 50));
    const maxRam = Math.max(1, procs[0].ramBytes);
    for (const p of procs.slice(0, maxRows)) {
      const pct = hostTotal > 0 ? `${((p.ramBytes / hostTotal) * 100).toFixed(1)}%` : '';
      const filled = Math.max(1, Math.round((p.ramBytes / maxRam) * barW));
      const bar = theme.accent('█'.repeat(filled)) + theme.border('░'.repeat(Math.max(0, barW - filled)));
      content.push(
        `  ${padRight(theme.text(sanitizeText(p.name)), 24)}${padRight(theme.subtle(String(p.pidCount)), 8)}${padRight(theme.ok(formatBytes(p.ramBytes)), 12)}${bar} ${theme.muted(pct)}`
      );
    }
  }

  content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const wslHint = IS_WIN && proc.wslVm?.running ? `   ${theme.keyCap('S')} ${theme.warn('stop WSL2')}` : '';
  content.push(
    ` ${theme.keyCap('r')} ${theme.text('refresh')}   ${theme.keyCap('s')} ${theme.subtle('sort Installed by RAM')}${wslHint}   ${theme.keyCap('Esc')} ${theme.subtle('close')}`
  );
  content.push('');

  return renderBox({
    title: c.bold(theme.info('Live AI Processes & RAM')),
    rightTitle: theme.muted(`${procs.length} active`),
    width: boxW,
    height: content.length + 2,
    content,
    focused: true,
  });
}

function buildHelpModal(totalW, state = null) {
  const boxW = Math.min(Math.max(58, totalW - 8), 76);
  const verStr = `v${state?.appVersion || getAppVersion()}`;
  const upHint = state?.selfUpdate?.updateAvailable ? ` → v${state.selfUpdate.latestVersion} available!` : '';
  const rows = [
    '',
    ` ${c.bold(theme.accent(`Harness Manager ${verStr}`))}${upHint ? theme.warn(upHint) : theme.muted(' · github.com/ookla-ariel-ride/harness-manager')}`,
    '',
    ` ${c.bold(theme.accent('Navigation'))}`,
    `   ${theme.keyCap('←→')} / ${theme.keyCap('1-5')} / ${theme.keyCap('Tab')}  Switch tabs (Installed, Discover, Doctor, WSL, Ecosystem)`,
    `   ${theme.keyCap('↑↓')} / ${theme.keyCap('PgUp/Dn')}     Move selection (or ${theme.keyCap('Home')} / ${theme.keyCap('End')}, ${theme.keyCap('j k')})`,
    `   ${theme.keyCap('g')} / ${theme.keyCap('s')} / ${theme.keyCap('/')}         Cycle category filter / Cycle sort / Live search`,
    `   ${theme.keyCap('Enter')} / ${theme.keyCap('[ ]')} / ${theme.keyCap('v')}     Actions menu / Scroll Inspector / Preview notes or SKILL.md`,
    `   ${theme.keyCap('t')} / ${theme.keyCap('P')} / ${theme.keyCap('n')} / ${theme.keyCap('m')}   Theme (${getTheme().name}) / Live RAM / Icons / Mouse`,
    `   ${theme.keyCap('r')} / ${theme.keyCap('?')} / ${theme.keyCap('Esc')}       Refresh / Help / Dismiss notice or filter   ${theme.keyCap('q')} Quit`,
    `   ${theme.keyCap('Mouse')}             Click top chips, tabs, pills, or rows; wheel to scroll`,
    '',
    ` ${c.bold(theme.accent('Installed Tab (CLI · TUI · Desktop Apps)'))}`,
    `   ${theme.keyCap('u')} / ${theme.keyCap('U')}             Update (or repair) selected CLI / Update ALL outdated`,
    `   ${theme.keyCap('l')} / ${theme.keyCap('a')}             Launch selected desktop app / Toggle desktop app detection`,
    `   ${theme.keyCap('x')} / ${theme.keyCap('p')} / ${theme.keyCap('d')}       Fix duplicates / Add off-PATH dir / Run native doctor`,
    '',
    ` ${c.bold(theme.accent('Discover · Doctor · WSL · Ecosystem'))}`,
    `   ${theme.keyCap('i')} / ${theme.keyCap('o')}             Install CLI, App, Utility, MCP, or Skill / Open homepage`,
    `   ${theme.keyCap('f')} / ${theme.keyCap('F')} / ${theme.keyCap('o')}       Repair/fix arch / Repair all / Run native doctor (Doctor)`,
    `   ${theme.keyCap('d')} / ${theme.keyCap('D')} / ${theme.keyCap('c')} / ${theme.keyCap('C')}  Remove dupes / Clean .old (keeps newest) / Purge all`,
    `   ${theme.keyCap('w')} / ${theme.keyCap('S')} / ${theme.keyCap('u')}       Scan WSL distro / Stop WSL (free RAM) / Update WSL CLI`,
    '',
  ];
  return renderBox({
    title: c.bold(theme.accent('Keyboard Shortcuts')),
    rightTitle: theme.muted('Esc to close'),
    width: boxW,
    height: rows.length + 2,
    content: rows,
    focused: true,
  });
}

function renderTextModal(tm, totalW, totalH) {
  const innerH = Math.max(4, totalH - 4);
  const innerW = Math.max(20, totalW - 2);
  const wrapped = [];
  for (const raw of tm.lines || []) {
    if (!raw) {
      wrapped.push('');
    } else {
      for (const w of wrapText(raw, innerW - 3)) wrapped.push(w);
    }
  }
  const maxOff = Math.max(0, wrapped.length - innerH);
  const off = Math.max(0, Math.min(tm.scrollOffset || 0, maxOff));
  const slice = wrapped.slice(off, off + innerH);

  const content = slice.map((l) => ' ' + theme.text(l));
  while (content.length < innerH) content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const openHint = tm.url ? `  ${theme.keyCap('o')} ${theme.accent2('open in browser')}` : '';
  content.push(
    ` ${theme.keyCap('↑↓')} / ${theme.keyCap('PgUp/Dn')} ${theme.subtle('scroll')}${openHint}  ${theme.keyCap('Esc')} ${theme.text('close')}`
  );

  return renderBox({
    title: c.bold(theme.accent(sanitizeText(tm.title))),
    rightTitle: theme.muted(sanitizeText(tm.subtitle || `${off + 1}/${Math.max(1, wrapped.length)}`)),
    width: totalW,
    height: totalH,
    content,
    focused: true,
  });
}

function renderLogModal(m, totalW, totalH, spinIdx) {
  const innerH = Math.max(4, totalH - 4);
  const innerW = Math.max(20, totalW - 2);
  const elapsed = ((Date.now() - m.startedAt) / 1000).toFixed(1);
  const silentSec = Math.floor((Date.now() - (m.lastOutputAt || m.startedAt)) / 1000);

  const rightTitle = m.running
    ? `${theme.accent(SPINNER_FRAMES[spinIdx % SPINNER_FRAMES.length])} ${theme.warn(`running · ${elapsed}s`)}`
    : m.cancelled
      ? theme.warn(`${icons.cancel} cancelled · ${m.finalElapsed || elapsed}s`)
      : m.ok
        ? theme.ok(`${icons.check} done · ${m.finalElapsed || elapsed}s`)
        : theme.err(`${icons.error} failed · ${m.finalElapsed || elapsed}s`);

  // Virtualized scrollback viewport with explicit follow indicator
  const totalLines = m.lines.length;
  const maxOffset = Math.max(0, totalLines - innerH);
  const offset = m.follow ? maxOffset : Math.max(0, Math.min(m.scrollOffset || 0, maxOffset));
  const slice = m.lines.slice(offset, offset + innerH);

  const content = slice.map((l) => ' ' + truncateVisible(l, innerW - 2));
  while (content.length < innerH) content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const quietNote = m.running && silentSec >= 5 ? theme.muted(` (no output for ${silentSec}s — still running)`) : '';
  content.push(
    m.running
      ? ` ${theme.subtle('Streaming live output…')}${quietNote}  ${theme.keyCap('x')} ${theme.err('cancel')}  ${theme.muted(m.follow ? '● follow' : '○ scrolled')}`
      : ` ${theme.keyCap('Enter')} ${theme.text('Return & refresh')}   ${theme.keyCap('↑↓')} ${theme.subtle('Scroll log')}`
  );

  return renderBox({
    title: c.bold(theme.text(m.title)),
    rightTitle,
    width: totalW,
    height: totalH,
    content,
    focused: true,
  });
}

function buildFooter(state, width) {
  if (state.filtering) {
    return truncateVisible(
      ` ${theme.accent2('Filter:')} ${c.bold(theme.text('/' + state.filter + '▌'))}   ${theme.keyCap('Enter')} ${theme.ok('apply')}  ${theme.keyCap('Esc')} ${theme.subtle('clear')}`,
      width
    );
  }
  if (state.showHelp) {
    return truncateVisible(` ${theme.keyCap('Esc')} ${theme.subtle('close help')}`, width);
  }
  if (state.psModal) {
    return truncateVisible(
      ` ${theme.keyCap('r')} ${theme.text('refresh')}  ${theme.keyCap('s')} ${theme.subtle('sort Installed by RAM')}  ${theme.keyCap('Esc')} ${theme.subtle('close')}`,
      width
    );
  }
  if (state.themeModal) {
    return truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('preview theme')}  ${theme.keyCap('Enter')} ${theme.ok('save')}  ${theme.keyCap('Esc')} ${theme.subtle('revert')}`,
      width
    );
  }
  if (state.textModal) {
    return truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('scroll')}  ${state.textModal.url ? `${theme.keyCap('o')} ${theme.accent2('open url')}  ` : ''}${theme.keyCap('Esc')} ${theme.text('close')}`,
      width
    );
  }
  if (state.actionMenu) {
    return truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('select action')}  ${theme.keyCap('Enter')} ${theme.ok('run')}  ${theme.keyCap('Esc')} ${theme.subtle('cancel')}`,
      width
    );
  }
  if (state.picker) {
    return truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('pick kept copy')}  ${theme.keyCap('Enter')} ${theme.ok('continue')}  ${theme.keyCap('Esc')} ${theme.subtle('cancel')}`,
      width
    );
  }
  if (state.confirm) {
    return truncateVisible(
      ` ${theme.keyCap('←→')} ${theme.subtle('choose')}  ${theme.keyCap('Enter')} ${theme.ok('select')}  ${theme.keyCap('y')} ${theme.ok('confirm')}  ${theme.keyCap('n')} ${theme.subtle('cancel')}`,
      width
    );
  }
  if (state.modal) {
    return truncateVisible(
      state.modal.running
        ? ` ${theme.keyCap('x')} ${theme.err('cancel command')}  ${theme.keyCap('↑↓')} ${theme.subtle('scroll')}  ${theme.keyCap('G')} ${theme.subtle('follow')}`
        : ` ${theme.keyCap('Enter')} ${theme.text('done & refresh')}  ${theme.keyCap('↑↓')} ${theme.subtle('scroll')}`,
      width
    );
  }

  // Prioritize persistent error / warning / success notices so they are NEVER truncated behind key hints
  if (state.notice) {
    const n = state.notice;
    const badge =
      n.level === 'error'
        ? theme.err(c.bold(`${icons.error} ERROR:`))
        : n.level === 'warn'
          ? theme.warn(c.bold(`${icons.warn} NOTE:`))
          : n.level === 'ok'
            ? theme.ok(`${icons.check}`)
            : theme.info('·');
    const msgCol = n.level === 'error' ? theme.err : n.level === 'warn' ? theme.warn : theme.text;
    const dismiss = `  ${theme.keyCap('Esc')} ${theme.muted('dismiss')}`;
    const maxMsgW = Math.max(12, width - visibleLength(badge) - visibleLength(dismiss) - 3);
    return ' ' + badge + ' ' + truncateVisible(msgCol(sanitizeText(n.text)), maxMsgW) + dismiss;
  }

  const tabId = getTabId(state.tab);
  let pairs;
  if (tabId === 'installed') {
    const cur = getListForTab(state, state.tab)[state.selected[state.tab]];
    pairs = [['←→', 'tabs'], ['g', 'filter'], ['s', 'sort'], ['Enter', 'actions']];
    if (cur?.itemKind === 'app') {
      pairs.push(['l', 'launch'], ['a', 'toggle apps']);
    } else {
      pairs.push(['u', cur?.health === 'needs-repair' ? 'repair' : 'update']);
      if (cur?.duplicates?.length) pairs.push(['x', 'dupes']);
      if (cur && !cur.inPath && cur.addToPathAction) pairs.push(['p', 'PATH']);
    }
    pairs.push(['/', 'search'], ['q', 'quit']);
  } else if (tabId === 'discover') {
    pairs = [['←→', 'tabs'], ['g', 'category'], ['s', 'sort'], ['H', 'hide inst'], ['L', 'limit'], ['i', 'install'], ['/', 'search'], ['q', 'quit']];
  } else if (tabId === 'doctor') {
    pairs = [['←→', 'tabs'], ['g', 'filter'], ['s', 'sort'], ['f', 'fix'], ['c', 'clean'], ['C', 'purge'], ['q', 'quit']];
  } else if (tabId === 'wsl') {
    pairs = [['←→', 'tabs'], ['g', 'filter'], ['s', 'sort'], ['w', 'scan'], ['S', 'stop WSL'], ['q', 'quit']];
  } else {
    pairs = [['←→', 'tabs'], ['g', 'filter'], ['s', 'sort'], ['v', 'preview'], ['/', 'search'], ['q', 'quit']];
  }

  const hintBar = pairs.map(([k, lbl]) => `${theme.keyCap(k)} ${theme.subtle(lbl)}`).join('  ');
  const status = state.statusMessage ? `  ${theme.accent('·')} ${theme.subtle(sanitizeText(state.statusMessage))}` : '';
  return truncateVisible(' ' + hintBar + status, width);
}

export async function runTui(opts = {}) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('Interactive TUI requires a TTY terminal. Use `hm status` for non-interactive output.');
    process.exitCode = 1;
    return;
  }

  const cfg = loadConfig();
  const iconRes = resolveIconMode(cfg.icons, opts.iconOverride || null);
  setIconMode(iconRes.mode);
  setTheme(opts.themeOverride || process.env.HM_THEME || cfg.theme);
  const wslScans = new Map();
  const cachedWsl = loadWslCache();
  for (const [name, entry] of Object.entries(cachedWsl)) {
    if (entry?.scanned) wslScans.set(name, { ...entry, cached: true });
  }

  const state = {
    tab: 0,
    selected: TABS.map(() => 0),
    selectedKey: TABS.map(() => null),
    loading: true,
    busy: false,
    spinIdx: 0,
    statusMessage: 'Scanning installed harnesses…',
    harnesses: [],
    artifacts: [],
    wslInfo: { available: false, distros: [] },
    wslScans,
    detectDesktopApps: Boolean(cfg.detectDesktopApps),
    desktopInfo: { apps: [], installed: [], appxAvailable: false },
    processInfo: null,
    ecosystem: { configs: [], mcpServers: [], skills: [], lsps: [] },
    discoverCatalog: [],
    discoverLimit: typeof cfg.discoverLimitPerCategory === 'number' ? cfg.discoverLimitPerCategory : 10,
    discoverHideInstalled: false,
    tabFilter: { installed: 'all', discover: 'all', doctor: 'all', wsl: 'all', ecosystem: 'all' },
    tabSort: { installed: 'default', discover: 'popular', doctor: 'severity', wsl: 'default', ecosystem: 'type' },
    inspectorScroll: 0,
    notice: null,
    iconInfo: iconRes,
    mouseEnabled: opts.mouseOverride ?? Boolean(cfg.mouse ?? true),
    filter: '',
    filtering: false,
    modal: null,
    textModal: null,
    themeModal: null,
    psModal: false,
    appVersion: getAppVersion(),
    selfUpdate: null,
    confirm: null,
    picker: null,
    actionMenu: null,
    showHelp: false,
  };

  let exited = false;
  let spinTimer = null;
  let refreshReqId = 0;
  let lastHitMap = { tabs: [], topChips: [], selfUpdateBtn: null, filterPills: [], sortPill: null, rows: [], modalItems: [], helpBtn: null, themeBtn: null, confirmBtns: null };
  let lastClick = { tab: -1, idx: -1, ts: 0 };

  const applyMouseMode = (enabled) => {
    process.stdout.write(enabled ? '\x1b[?1000h\x1b[?1006h' : '\x1b[?1000l\x1b[?1006l');
  };

  const enterAltScreen = () => {
    process.stdout.write('\x1b[?1049h\x1b[?25l');
    if (state.mouseEnabled) applyMouseMode(true);
  };

  const exitAltScreen = () => {
    if (exited) return;
    exited = true;
    if (spinTimer) {
      clearInterval(spinTimer);
      spinTimer = null;
    }
    try {
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
    } catch {}
    process.stdout.write('\x1b[?1000l\x1b[?1006l\x1b[?25h\x1b[?1049l');
  };

  function syncSelection(tab = state.tab) {
    const list = getListForTab(state, tab);
    if (list.length === 0) {
      state.selected[tab] = 0;
      state.selectedKey[tab] = null;
      return;
    }
    const wantKey = state.selectedKey[tab];
    if (wantKey) {
      const found = list.findIndex((it) => itemKey(tab, it) === wantKey);
      if (found >= 0) {
        state.selected[tab] = found;
        return;
      }
    }
    state.selected[tab] = Math.max(0, Math.min(state.selected[tab], list.length - 1));
    state.selectedKey[tab] = itemKey(tab, list[state.selected[tab]]);
  }

  function setSelection(tab, nextIdx) {
    const list = getListForTab(state, tab);
    if (list.length === 0) {
      state.selected[tab] = 0;
      state.selectedKey[tab] = null;
      return;
    }
    const clamped = Math.max(0, Math.min(nextIdx, list.length - 1));
    if (state.selected[tab] !== clamped) state.inspectorScroll = 0;
    state.selected[tab] = clamped;
    state.selectedKey[tab] = itemKey(tab, list[clamped]);
  }

  function updateSpinnerLifecycle() {
    const needsSpin = state.loading || state.busy || Boolean(state.modal?.running);
    if (needsSpin && !spinTimer) {
      spinTimer = setInterval(() => {
        state.spinIdx = (state.spinIdx + 1) % SPINNER_FRAMES.length;
        render();
      }, 90);
    } else if (!needsSpin && spinTimer) {
      clearInterval(spinTimer);
      spinTimer = null;
    }
  }

  function render() {
    if (exited) return;
    for (let t = 0; t < TABS.length; t++) syncSelection(t);
    updateSpinnerLifecycle();
    const cols = process.stdout.columns || 110;
    const rows = process.stdout.rows || 30;
    const nextHitMap = {};
    const frame = renderFrame(state, cols, rows, nextHitMap);
    lastHitMap = nextHitMap;
    // Atomic synchronized output to eliminate flicker in Windows Terminal
    process.stdout.write('\x1b[?2026h\x1b[H\x1b[2J' + frame + '\x1b[?2026l');
  }

  async function refreshAll(forceOnline = false) {
    const reqId = ++refreshReqId;
    state.loading = state.harnesses.length === 0;
    state.busy = true;
    state.statusMessage = forceOnline ? 'Refreshing online versions…' : 'Scanning harnesses…';
    render();

    const [{ harnesses, artifacts }, wslInfo, desktopInfo, processInfo] = await Promise.all([
      scanHostHarnesses(),
      listWslDistros(),
      state.detectDesktopApps ? scanDesktopApps() : Promise.resolve({ apps: [], installed: [], appxAvailable: false }),
      scanRunningProcesses(),
    ]);
    if (reqId !== refreshReqId) return;

    attachDesktopApps(harnesses, state.detectDesktopApps ? desktopInfo : null);
    attachProcessInfo(harnesses, desktopInfo, processInfo);
    attachDiskFootprints(harnesses);
    state.harnesses = harnesses;
    state.artifacts = artifacts;
    state.wslInfo = wslInfo;
    state.desktopInfo = desktopInfo;
    state.processInfo = processInfo;
    state.ecosystem = scanEcosystem();
    state.discoverCatalog = buildDiscoverCatalog(state);
    state.loading = false;
    state.statusMessage = 'Checking latest versions…';
    render();

    await Promise.all([
      checkLatestVersions(state.harnesses, { force: forceOnline }),
      checkSelfUpdate({ force: forceOnline }).then((su) => {
        if (reqId === refreshReqId) state.selfUpdate = su;
      }),
      refreshRemoteRegistry({ force: forceOnline }).catch(() => {}),
    ]);
    if (reqId !== refreshReqId) return;
    state.discoverCatalog = buildDiscoverCatalog(state);

    // Auto-scan only WSL distros that are ALREADY running (never auto-wake stopped distros).
    // When forceOnline is true (e.g. manual [r] or after closing a WSL update modal), rescan running distros too.
    for (const d of state.wslInfo.distros || []) {
      const existing = state.wslScans.get(d.name);
      if (d.state === 'Running' && (forceOnline || !existing || existing.cached)) {
        const res = await scanWslDistro(d.name);
        if (reqId !== refreshReqId) return;
        state.wslScans.set(d.name, res);
      }
    }

    state.busy = false;
    state.statusMessage = '';
    render();
  }

  async function runInModal(title, fn) {
    const controller = new AbortController();
    const now = Date.now();
    state.modal = {
      title,
      lines: [],
      running: true,
      done: false,
      ok: false,
      cancelled: false,
      startedAt: now,
      lastOutputAt: now,
      finalElapsed: null,
      follow: true,
      scrollOffset: 0,
      controller,
    };
    render();

    const onLine = (line, isErr, meta = {}) => {
      const clean = sanitizeText(line);
      const styled = isErr ? theme.err(clean) : theme.text(clean);
      state.modal.lastOutputAt = Date.now();
      if (meta.replace && state.modal.lines.length > 0) {
        state.modal.lines[state.modal.lines.length - 1] = styled;
      } else {
        state.modal.lines.push(styled);
        if (state.modal.lines.length > 600) state.modal.lines.shift();
      }
      render();
    };

    const res = await fn(onLine, controller.signal);
    state.modal.running = false;
    state.modal.done = true;
    state.modal.cancelled = Boolean(res?.cancelled || controller.signal.aborted);
    state.modal.ok = Boolean(res?.ok) && !state.modal.cancelled;
    state.modal.finalElapsed = ((Date.now() - state.modal.startedAt) / 1000).toFixed(1);
    render();
  }

  function openDedupePicker(harness) {
    if (!harness || !harness.duplicates?.length) {
      state.statusMessage = harness ? `${harness.name} has no duplicate installs` : 'No harness selected';
      render();
      return;
    }
    const copies = [
      {
        role: 'ACTIVE',
        source: harness.source,
        version: harness.installedVersion,
        path: harness.activePath,
        sizeBytes: harness.sizeBytes,
        removeAction: harness.removeAction,
      },
      ...harness.duplicates.map((d) => ({
        role: 'DUPLICATE',
        source: d.source,
        version: d.version || 'unknown',
        path: d.path,
        sizeBytes: d.sizeBytes,
        removeAction: d.removeAction,
      })),
    ];
    state.picker = { harness, copies, selected: 0 };
    render();
  }

  async function openReleaseNotesModal(harness) {
    if (!harness) return;
    state.busy = true;
    state.statusMessage = `Fetching release notes for ${harness.name}…`;
    render();
    const notes = await fetchReleaseNotes(harness);
    state.busy = false;
    state.statusMessage = '';
    const headerLines = [
      `Source:    ${notes.source}`,
      `Version:   ${notes.version}${notes.publishedAt ? `  (published ${notes.publishedAt})` : ''}`,
      notes.url ? `URL:       ${notes.url}` : '',
      '',
    ].filter((l, i) => l !== '' || i === 3);
    state.textModal = {
      title: `Release Notes · ${harness.name}`,
      subtitle: notes.version || '',
      url: notes.url || null,
      scrollOffset: 0,
      lines: [...headerLines, ...String(notes.body || '').split(/\r?\n/)],
    };
    render();
  }

  function openSessionsMenu(harness) {
    const sessions = scanRecentSessions(9, harness?.id || null);
    if (sessions.length === 0) {
      state.statusMessage = `No recent local sessions found for ${harness?.name || 'harnesses'}`;
      render();
      return;
    }
    state.actionMenu = {
      title: `Recent Sessions · ${harness?.name || 'All'}`,
      subtitle: 'Select a session to resume in a new terminal tab',
      selected: 0,
      actions: sessions.map((s) => ({
        label: s.title,
        hint: `${formatRelativeAge(s.mtimeMs)} · ${s.resumeLabel.slice(0, 26)}`,
        run: () => {
          const res = openSessionInTerminal(s);
          state.statusMessage = res.ok ? `Opened session (${s.resumeLabel})` : `Failed: ${res.error}`;
          render();
        },
      })),
    };
    render();
  }

  function setNotice(level, text) {
    state.notice = text ? { level, text: String(text) } : null;
  }

  function showErrorDetails(title, errors, extraHint = null) {
    const lines = [];
    for (const e of errors || []) {
      lines.push(`File:  ${e.path || 'unknown'}`);
      lines.push(`Error: ${e.error || String(e)}`);
      lines.push('');
    }
    if (extraHint) lines.push(extraHint);
    const firstErr = errors?.[0]?.error || 'Operation failed';
    setNotice('error', `${title}: ${firstErr}`);
    state.textModal = {
      title: `Error · ${title}`,
      subtitle: `${(errors || []).length} error(s)`,
      url: null,
      scrollOffset: 0,
      lines,
    };
  }

  function previewEcosystemItem(item) {
    if (!item?.path || !fs.existsSync(item.path)) {
      setNotice('warn', `File does not exist on disk: ${item?.path || 'none'}`);
      render();
      return;
    }
    try {
      const st = fs.statSync(item.path);
      if (st.isDirectory()) {
        const entries = fs.readdirSync(item.path).slice(0, 60);
        state.textModal = {
          title: `${item.name} · directory`,
          subtitle: `${entries.length} entries`,
          url: null,
          scrollOffset: 0,
          lines: [`Path: ${item.path}`, '', ...entries.map((e) => `  • ${e}`)],
        };
        render();
        return;
      }

      const base = path.basename(item.path).toLowerCase();
      // Never dump raw credential/auth files — display safe allowlisted metadata only
      if (item.kind !== 'skill' && /(?:^|\W)(?:auth|oauth|cred|token|secret|key)(?:s|_creds)?\.(?:json|yaml|yml|toml|env)$/i.test(base)) {
        let topKeys = [];
        try {
          if (base.endsWith('.json')) {
            const parsed = JSON.parse(fs.readFileSync(item.path, 'utf8'));
            if (parsed && typeof parsed === 'object') topKeys = Object.keys(parsed);
          }
        } catch {}
        state.textModal = {
          title: `${item.name} · ${path.basename(item.path)} (protected)`,
          subtitle: 'credentials hidden',
          url: null,
          scrollOffset: 0,
          lines: [
            `Path:     ${item.path}`,
            `Size:     ${formatBytes(st.size)}`,
            `Modified: ${new Date(st.mtimeMs).toLocaleString()}`,
            '',
            'This file stores authentication credentials. Raw contents are intentionally suppressed.',
            ...(topKeys.length ? ['', 'Top-level keys present:', ...topKeys.map((k) => `  • ${k}: [REDACTED]`)] : []),
          ],
        };
        render();
        return;
      }

      let raw = fs.readFileSync(item.path, 'utf8');
      if (item.kind !== 'skill') {
        // Redact entire env / headers blocks (catches GITHUB_PAT, OPENAI_*, custom header values, etc.)
        raw = raw.replace(/("(?:env|headers)"\s*:\s*\{)([\s\S]*?)(\})/gi, (_, open, body, close) => {
          const masked = body.replace(/(":\s*)"[^"]*"/g, '$1"[REDACTED]"');
          return open + masked + close;
        });
        // Redact bearer/basic/url credentials & common secret keys
        raw = raw
          .replace(/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
          .replace(/(https?:\/\/)[^/@\s]+@/gi, '$1REDACTED@')
          .replace(
            /((?:api[_-]?key|token|secret|password|passwd|pat|credential|private[_-]?key|authorization|cookie|session[_-]?id)["']?\s*[:=]\s*["']?)([^"'\r\n,}]{4,})/gi,
            '$1[REDACTED]'
          );
      }
      state.textModal = {
        title: `${item.name} · ${path.basename(item.path)}`,
        subtitle: item.kind,
        url: null,
        scrollOffset: 0,
        lines: raw.split(/\r?\n/).slice(0, 400),
      };
      render();
    } catch (err) {
      setNotice('error', `Could not read ${path.basename(item.path)}: ${err.message}`);
      render();
    }
  }

  function confirmFixArch(harness) {
    const act = harness?.fixArchAction;
    if (!act?.cmd) {
      state.statusMessage = act?.note || 'No automated architecture fix available';
      render();
      return;
    }
    state.confirm = {
      title: act.available ? `Fix arch · ${harness.name} (${harness.hostArch})` : `Check update · ${harness.name}`,
      lines: [
        `Installed: ${theme.warn(harness.arch)} on ${theme.ok(harness.hostArch)} host`,
        act.note ? `Note:      ${theme.subtle(act.note)}` : '',
        `Command:   ${theme.accent2(act.label)}`,
      ].filter(Boolean),
      onConfirm: async () => {
        await runInModal(`Fixing arch · ${harness.name}`, (onLine, signal) =>
          fixHarnessArch(harness, onLine, { signal })
        );
      },
    };
    render();
  }

  function confirmAddToPath(harness) {
    if (!harness?.addToPathAction) {
      state.statusMessage = harness ? `${harness.name} is already on PATH` : '';
      render();
      return;
    }
    const dir = harness.addToPathAction.dir;
    state.confirm = {
      title: `Add ${harness.name} to User PATH`,
      lines: [
        `Harness:   ${c.bold(theme.text(harness.name))}`,
        `Directory: ${theme.accent2(dir)}`,
        `Note:      Updates Windows User PATH (open a new terminal to apply everywhere).`,
      ],
      onConfirm: async () => {
        await runInModal(`Adding ${harness.name} to User PATH`, (onLine, signal) =>
          addDirToUserPath(dir, onLine, { signal })
        );
      },
    };
    render();
  }

  async function toggleDesktopDetection() {
    state.detectDesktopApps = !state.detectDesktopApps;
    saveConfig({ detectDesktopApps: state.detectDesktopApps });
    if (state.detectDesktopApps) {
      state.busy = true;
      state.statusMessage = 'Scanning companion desktop apps…';
      render();
      state.desktopInfo = await scanDesktopApps();
      attachDesktopApps(state.harnesses, state.desktopInfo);
      state.busy = false;
      state.statusMessage = `Desktop app detection enabled (${state.desktopInfo.installed.length} found)`;
    } else {
      state.desktopInfo = { apps: [], installed: [], appxAvailable: false };
      attachDesktopApps(state.harnesses, null);
      state.statusMessage = 'Desktop app detection disabled';
    }
    state.discoverCatalog = buildDiscoverCatalog(state);
    render();
  }

  async function scanTargetWslDistro(distroName) {
    if (!distroName) return;
    state.busy = true;
    state.statusMessage = `Scanning WSL ${distroName}…`;
    render();
    const scanRes = await scanWslDistro(distroName);
    state.wslScans.set(distroName, scanRes);
    state.wslInfo = await listWslDistros();
    state.busy = false;
    state.statusMessage = scanRes.error
      ? `WSL scan error: ${scanRes.error}`
      : `Scanned ${distroName}: ${scanRes.harnesses.length} harness(es)`;
    render();
  }

  function confirmStopWsl(distro) {
    const runningDistros = (state.wslInfo.distros || []).filter((d) => d.state === 'Running');
    if (runningDistros.length === 0) {
      state.statusMessage = 'All WSL distros are already stopped';
      render();
      return;
    }
    const targetName = distro?.state === 'Running' ? distro.name : null;
    state.confirm = {
      title: targetName ? `Stop WSL distro · ${targetName}` : 'Shut down WSL2 VM',
      lines: targetName
        ? [
            `Command: ${theme.accent2(`wsl.exe --terminate ${targetName}`)}`,
            `Effect:  Stops ${targetName} (cached harness inventory stays visible in hm).`,
          ]
        : [
            `Command: ${theme.accent2('wsl.exe --shutdown')}`,
            `Effect:  Stops ${runningDistros.length} running distro(s) & WSL2 VM to reclaim RAM.`,
          ],
      onConfirm: async () => {
        state.busy = true;
        state.statusMessage = targetName ? `Stopping ${targetName}…` : 'Shutting down WSL2…';
        render();
        const res = targetName ? await terminateWslDistro(targetName) : await shutdownWsl();
        state.wslInfo = await listWslDistros();
        // Mark cached scans cleanly if distro stopped
        for (const d of state.wslInfo.distros || []) {
          if (d.state === 'Stopped' && state.wslScans.has(d.name)) {
            state.wslScans.set(d.name, { ...state.wslScans.get(d.name), cached: true });
          }
        }
        state.busy = false;
        state.statusMessage = res.ok
          ? (targetName ? `Stopped ${targetName}` : 'WSL2 shut down — RAM freed')
          : `WSL stop failed: ${res.error}`;
        render();
      },
    };
    render();
  }

  function confirmSelfUpdate() {
    const su = state.selfUpdate;
    if (!su?.updateAvailable) {
      setNotice('info', `hm v${state.appVersion} is up to date.`);
      render();
      return;
    }
    if (!su.isGitCheckout) {
      openExternalTarget(su.releaseUrl || HM_RELEASES_URL);
      setNotice('info', `Opened release page: ${su.releaseUrl || HM_RELEASES_URL}`);
      render();
      return;
    }
    state.confirm = {
      title: `Self-update hm (v${su.currentVersion} → v${su.latestVersion})`,
      lines: [
        `Current:  ${theme.subtle(`v${su.currentVersion}`)}`,
        `Latest:   ${theme.ok(`v${su.latestVersion}`)}${su.publishedAt ? theme.muted(` (${su.publishedAt})`) : ''}`,
        `Action:   ${theme.accent2('git fetch --tags origin && git pull --ff-only')}`,
        `Note:     Refuses automatically if uncommitted local edits exist.`,
      ],
      onConfirm: async () => {
        await runInModal(`Self-updating hm → v${su.latestVersion}`, (onLine, signal) =>
          runSelfUpdate(onLine, { signal })
        );
      },
    };
    render();
  }

  function openThemeSelector() {
    const themes = listThemes();
    const curId = getTheme().id;
    const curIdx = Math.max(0, themes.findIndex((t) => t.id === curId));
    state.filtering = false;
    state.themeModal = { themes, selected: curIdx, originalThemeId: curId };
    render();
  }

  function previewThemeIndex(tm, nextIdx) {
    const clamped = Math.max(0, Math.min(nextIdx, tm.themes.length - 1));
    tm.selected = clamped;
    setTheme(tm.themes[clamped].id);
    render();
  }

  function saveSelectedTheme(tm) {
    const chosen = tm.themes[tm.selected];
    if (chosen) {
      setTheme(chosen.id);
      saveConfig({ theme: chosen.id });
      setNotice('ok', `Theme saved: ${chosen.name} (${chosen.id})`);
    }
    state.themeModal = null;
    render();
  }

  function cancelThemeSelector(tm) {
    setTheme(tm.originalThemeId);
    state.themeModal = null;
    state.statusMessage = 'Theme reverted';
    render();
  }

  function openActionMenu() {
    const tabId = getTabId(state.tab);
    const list = getListForTab(state, state.tab);
    const item = list[state.selected[state.tab]];
    if (!item) {
      if (tabId === 'installed' && !state.detectDesktopApps && state.tabFilter?.installed === 'app') {
        toggleDesktopDetection();
      }
      return;
    }

    const actions = [];
    let title = '';
    let subtitle = '';

    if (tabId === 'installed' && item.itemKind === 'app') {
      title = item.name;
      subtitle = `Desktop App · ${item.vendor} · v${item.version || '?'}`;
      if (item.launchAction) {
        actions.push({
          label: `Launch ${item.name}`,
          hint: item.source,
          run: () => {
            const res = launchDesktopApp(item);
            if (res.ok) setNotice('ok', `Launched ${item.name}`);
            else setNotice('error', `Launch failed (${item.name}): ${res.error}`);
            render();
          },
        });
      }
      if (item.installPath) {
        actions.push({
          label: 'Copy install path',
          hint: 'clipboard',
          run: () => {
            copyToClipboard(item.installPath);
            setNotice('ok', `Copied path for ${item.name}`);
            render();
          },
        });
        if (fs.existsSync(item.installPath)) {
          actions.push({
            label: 'Open folder in Explorer',
            hint: path.dirname(item.installPath),
            run: () => {
              openExternalTarget(item.installPath, true);
              state.statusMessage = `Opened folder for ${item.name}`;
              render();
            },
          });
        }
      }
      actions.push({
        label: 'Hide desktop apps (disable detection)',
        hint: 'toggle [a]',
        run: () => toggleDesktopDetection(),
      });
    } else if (tabId === 'installed') {
      title = item.name;
      subtitle = `${item.source || 'installed'} · v${item.installedVersion || '?'}`;
      if (item.health === 'needs-repair') {
        actions.push({
          label: 'Repair & verify',
          hint: item.repairAction?.label || 'repair',
          run: () => runInModal(`Repairing ${item.name}`, (onLine, signal) => repairHostHarness(item, onLine, { runDoctorAfter: true, signal })),
        });
      } else if (item.updateAction?.cmd) {
        actions.push({
          label: 'Update harness',
          hint: item.updateAction.label,
          run: () => runInModal(`Updating ${item.name}`, (onLine, signal) => updateHostHarness(item, onLine, { signal })),
        });
      }
      if (item.duplicates?.length) {
        actions.push({
          label: `Fix duplicates (${item.duplicates.length + 1} copies)`,
          hint: 'pick copy to keep',
          run: () => openDedupePicker(item),
        });
      }
      if (!item.inPath && item.addToPathAction) {
        actions.push({
          label: 'Add to Windows User PATH',
          hint: item.addToPathAction.dir,
          run: () => confirmAddToPath(item),
        });
      }
      if (item.archMismatch && item.fixArchAction?.cmd) {
        actions.push({
          label: item.fixArchAction.available
            ? `Reinstall native ${item.hostArch} build`
            : `Check upstream for native ${item.hostArch}`,
          hint: item.fixArchAction.label,
          run: () => confirmFixArch(item),
        });
      }
      if (item.doctorAction) {
        actions.push({
          label: 'Run native doctor',
          hint: item.doctorAction.label,
          run: () => runInModal(`Running ${item.doctorAction.label}`, (onLine, signal) => runNativeDoctor(item, onLine, { signal })),
        });
      }
      actions.push({
        label: 'Preview release notes / changelog',
        hint: '[v]',
        run: () => openReleaseNotesModal(item),
      });
      actions.push({
        label: 'Browse recent sessions',
        hint: 'resume in new tab',
        run: () => openSessionsMenu(item),
      });
      if (item.cacheBytes > 0) {
        actions.push({
          label: `Clear cache (${formatBytes(item.cacheBytes)})`,
          hint: `${item.cacheDirs.length} cache dir(s)`,
          run: () => {
            state.confirm = {
              title: `Clear cache · ${item.name}`,
              lines: [
                `Size: ${theme.warn(formatBytes(item.cacheBytes))}`,
                ...item.cacheDirs.slice(0, 4).map((d) => `• ${theme.muted(d)}`),
              ],
              onConfirm: async () => {
                const r = pruneHarnessCache(item);
                if (r.errors?.length) {
                  showErrorDetails(`Cache cleanup · ${item.name}`, r.errors, 'Close the running harness and try again if a file is locked.');
                } else {
                  setNotice('ok', `Cleared ${r.removedCount} cache item(s), freed ${formatBytes(r.freedBytes)}`);
                }
                await refreshAll(false);
              },
            };
            render();
          },
        });
      }
      actions.push({
        label: item.pinnedVersion ? `Unpin version (currently v${item.pinnedVersion})` : `Pin current version (v${item.installedVersion || '?'})`,
        hint: 'config.json',
        run: async () => {
          const curCfg = loadConfig();
          const pins = { ...(curCfg.pinnedVersions || {}) };
          if (item.pinnedVersion) {
            delete pins[item.id];
            state.statusMessage = `Unpinned ${item.name}`;
          } else {
            pins[item.id] = item.installedVersion || 'current';
            state.statusMessage = `Pinned ${item.name} at v${pins[item.id]}`;
          }
          saveConfig({ pinnedVersions: pins });
          await refreshAll(false);
        },
      });
      if (state.detectDesktopApps && item.desktopApp?.launchAction) {
        actions.push({
          label: `Launch ${item.desktopApp.name}`,
          hint: `v${item.desktopApp.version || '?'}`,
          run: () => {
            const res = launchDesktopApp(item.desktopApp);
            state.statusMessage = res.ok ? `Launched ${item.desktopApp.name}` : `Launch failed: ${res.error}`;
            render();
          },
        });
      }
      if (item.activePath) {
        actions.push({
          label: 'Copy binary path',
          hint: 'clipboard',
          run: () => {
            copyToClipboard(item.activePath);
            state.statusMessage = `Copied path for ${item.name}`;
            render();
          },
        });
        actions.push({
          label: 'Open folder in Explorer',
          hint: path.dirname(item.activePath),
          run: () => {
            openExternalTarget(item.activePath, true);
            state.statusMessage = `Opened folder for ${item.name}`;
            render();
          },
        });
      }
      if (!state.detectDesktopApps) {
        actions.push({
          label: 'Show companion desktop apps',
          hint: 'toggle [a]',
          run: () => toggleDesktopDetection(),
        });
      }
    } else if (tabId === 'discover') {
      title = item.name;
      subtitle = `${item.vendor} · ${item.category}`;
      if (item.defaultInstall?.cmd) {
        actions.push({
          label: 'Install harness',
          hint: item.defaultInstall.label,
          run: () => {
            state.confirm = {
              title: `Install ${item.name}`,
              lines: [
                `Harness: ${c.bold(theme.text(item.name))} (${item.vendor})`,
                `Command: ${theme.accent2(item.defaultInstall.label)}`,
              ],
              onConfirm: () => runInModal(`Installing ${item.name}`, (onLine, signal) => installDiscoverHarness(item, onLine, { signal })),
            };
            render();
          },
        });
      }
      if (item.defaultInstall?.label) {
        actions.push({
          label: 'Copy install command',
          hint: 'clipboard',
          run: () => {
            copyToClipboard(item.defaultInstall.label);
            state.statusMessage = `Copied install command for ${item.name}`;
            render();
          },
        });
      }
      if (item.homepage) {
        actions.push({
          label: 'Open homepage in browser',
          hint: item.homepage,
          run: () => {
            openExternalTarget(item.homepage);
            state.statusMessage = `Opened ${item.homepage}`;
            render();
          },
        });
      }
    } else if (tabId === 'doctor') {
      title = item.title;
      subtitle = item.detail || item.kind;
      if (item.kind === 'repair' && item.harness) {
        actions.push({
          label: 'Repair & verify',
          hint: item.harness.repairAction?.label || 'repair',
          run: () => runInModal(`Repairing ${item.harness.name}`, (onLine, signal) => repairHostHarness(item.harness, onLine, { runDoctorAfter: true, signal })),
        });
      }
      if (item.kind === 'not-in-path' && item.harness) {
        actions.push({
          label: 'Add directory to User PATH',
          hint: item.harness.activeDir,
          run: () => confirmAddToPath(item.harness),
        });
      }
      if (item.kind === 'arch-mismatch' && item.harness?.fixArchAction?.cmd) {
        actions.push({
          label: item.harness.fixArchAction.available
            ? `Reinstall native ${item.harness.hostArch} build`
            : `Check upstream for native ${item.harness.hostArch}`,
          hint: item.harness.fixArchAction.label,
          run: () => confirmFixArch(item.harness),
        });
      }
      if (item.kind === 'duplicate' && item.harness) {
        actions.push({
          label: 'Choose which copy to keep (Dedupe Picker)',
          hint: `${item.harness.duplicates.length + 1} copies`,
          run: () => openDedupePicker(item.harness),
        });
        if (item.duplicate?.removeAction) {
          actions.push({
            label: 'Remove this duplicate copy',
            hint: item.duplicate.removeAction.label,
            run: () => {
              const dup = item.duplicate;
              state.confirm = {
                title: `Remove duplicate ${item.harness.name}`,
                lines: [
                  `Kept:    ${theme.ok(item.harness.source)} (${item.harness.activePath})`,
                  `Remove:  ${theme.warn(dup.source)} (${dup.sizeBytes ? formatBytes(dup.sizeBytes) : dup.path})`,
                  `Action:  ${theme.accent2(dup.removeAction.label)}`,
                ],
                onConfirm: () => runInModal(`Removing duplicate ${item.harness.name}`, (onLine, signal) => removeInstallAction(dup.removeAction, onLine, { signal })),
              };
              render();
            },
          });
        }
      }
      if (item.harness?.doctorAction) {
        actions.push({
          label: 'Run native doctor',
          hint: item.harness.doctorAction.label,
          run: () => runInModal(`Running ${item.harness.doctorAction.label}`, (onLine, signal) => runNativeDoctor(item.harness, onLine, { signal })),
        });
      }
      if (item.kind === 'artifact' && item.artifact) {
        actions.push({
          label: 'Delete this artifact',
          hint: formatBytes(item.artifact.sizeBytes),
          run: () => {
            const art = item.artifact;
            state.confirm = {
              title: `Clean ${art.name}`,
              lines: [`Path: ${theme.muted(art.path)}`, `Size: ${theme.warn(formatBytes(art.sizeBytes))}`],
              onConfirm: async () => {
                const res = cleanLeftoverArtifacts([art], { includeDirs: true });
                if (res.errors?.length) {
                  showErrorDetails(
                    `Delete ${art.name}`,
                    res.errors,
                    'If this is an .old executable (EBUSY/EPERM), close any running process using it and try again.'
                  );
                } else {
                  setNotice('ok', `Removed ${res.removedCount} artifact(s), freed ${formatBytes(res.freedBytes)}`);
                }
                await refreshAll(false);
              },
            };
            render();
          },
        });
      }
      const copyTarget = item.duplicate?.path || item.artifact?.path || item.harness?.activePath;
      if (copyTarget) {
        actions.push({
          label: 'Copy path',
          hint: 'clipboard',
          run: () => {
            copyToClipboard(copyTarget);
            state.statusMessage = 'Copied path to clipboard';
            render();
          },
        });
      }
    } else if (tabId === 'wsl') {
      if (item.kind === 'distro') {
        title = item.distro.name;
        subtitle = `WSL${item.distro.version} · ${item.distro.state}`;
        actions.push({
          label: item.distro.state === 'Stopped' ? 'Wake & scan distro' : 'Rescan distro',
          hint: 'live Linux probe',
          run: () => scanTargetWslDistro(item.distro.name),
        });
        if (item.distro.state === 'Running') {
          actions.push({
            label: `Terminate ${item.distro.name}`,
            hint: 'free RAM',
            run: () => confirmStopWsl(item.distro),
          });
          actions.push({
            label: 'Shut down entire WSL2 VM',
            hint: 'wsl --shutdown',
            run: () => confirmStopWsl(null),
          });
        }
      } else {
        title = `${item.harness.name} (${item.distro.name})`;
        subtitle = `v${item.harness.installedVersion} · ${item.harness.activePath}`;
        actions.push({
          label: 'Update harness in WSL',
          hint: item.harness.updateLabel,
          run: () => runInModal(`Updating ${item.harness.name} in WSL (${item.distro.name})`, (onLine, signal) => updateWslHarness(item.harness, onLine, { signal })),
        });
        actions.push({
          label: 'Copy WSL binary path',
          hint: 'clipboard',
          run: () => {
            copyToClipboard(item.harness.activePath);
            state.statusMessage = `Copied ${item.harness.activePath}`;
            render();
          },
        });
      }
    } else {
      title = item.name;
      subtitle = `${item.kind} · ${item.source}`;
      if (item.path && fs.existsSync(item.path)) {
        actions.push({
          label: item.kind === 'skill' ? 'Preview SKILL.md' : 'Preview config (secrets redacted)',
          hint: '[v]',
          run: () => previewEcosystemItem(item),
        });
      }
      if (item.path) {
        actions.push({
          label: 'Copy path to clipboard',
          hint: item.path,
          run: () => {
            copyToClipboard(item.path);
            setNotice('ok', `Copied ${item.path}`);
            render();
          },
        });
        if (fs.existsSync(item.path)) {
          actions.push({
            label: 'Open location in file manager',
            hint: path.dirname(item.path),
            run: () => {
              openExternalTarget(item.path, true);
              setNotice('info', `Opened ${path.basename(item.path)}`);
              render();
            },
          });
        }
      }
    }

    if (actions.length === 0) return;
    state.actionMenu = { title, subtitle, actions, selected: 0 };
    render();
  }

  function confirmDedupeSelection(pk) {
    const keep = pk.copies[pk.selected];
    const toRemove = pk.copies.filter((_, i) => i !== pk.selected);
    const hName = pk.harness.name;
    state.picker = null;
    state.confirm = {
      title: `Deduplicate ${hName}`,
      lines: [
        `KEEP:   ${theme.ok(keep.source)} (${keep.path})`,
        '',
        ...toRemove.map(
          (r) =>
            `REMOVE: ${theme.warn(r.source)} → ${theme.accent2(r.removeAction?.label || 'Manual')}`
        ),
      ],
      onConfirm: async () => {
        await runInModal(`Deduplicating ${hName}`, async (onLine, signal) => {
          let allOk = true;
          for (const r of toRemove) {
            if (signal.aborted) return { ok: false, cancelled: true };
            onLine(`\n=== Removing ${r.source} ===`, false);
            const res = await removeInstallAction(r.removeAction, onLine, { signal });
            if (!res.ok) allOk = false;
            if (res.cancelled) return { ok: false, cancelled: true };
            if (res.ok && r.removeAction?.type === 'local-npm-dir' && r.removeAction.binDir) {
              const targetNorm = r.removeAction.binDir.replace(/\\+$/, '').toLowerCase();
              process.env.PATH = (process.env.PATH || '')
                .split(';')
                .filter((p) => p && p.trim().replace(/\\+$/, '').toLowerCase() !== targetNorm)
                .join(';');
            }
          }
          return { ok: allOk };
        });
      },
    };
    render();
  }

  async function handleMouse(ev) {
    if (!state.mouseEnabled || ev.release) return;
    const { btn, col, row } = ev;
    const isWheelUp = btn === 64;
    const isWheelDown = btn === 65;
    const isLeftClick = (btn & 3) === 0 && btn < 64;

    // 1. Live output modal scroll / dismiss
    if (state.modal) {
      const m = state.modal;
      const bodyH = Math.max(4, (process.stdout.rows || 30) - 7);
      const maxOff = Math.max(0, m.lines.length - bodyH);
      if (isWheelUp) {
        m.follow = false;
        m.scrollOffset = Math.max(0, (m.scrollOffset || maxOff) - 3);
        render();
      } else if (isWheelDown) {
        const next = Math.min(maxOff, (m.scrollOffset || 0) + 3);
        m.scrollOffset = next;
        if (next >= maxOff) m.follow = true;
        render();
      }
      return;
    }

    // 2. Help overlay, Live RAM modal, Theme Selector, & Text preview modal
    if (state.showHelp) {
      if (isLeftClick) {
        state.showHelp = false;
        render();
      }
      return;
    }
    if (state.psModal) {
      if (isLeftClick) {
        state.psModal = false;
        render();
      }
      return;
    }
    if (state.themeModal) {
      const tm = state.themeModal;
      if (isWheelUp) {
        previewThemeIndex(tm, tm.selected - 1);
        return;
      }
      if (isWheelDown) {
        previewThemeIndex(tm, tm.selected + 1);
        return;
      }
      if (isLeftClick) {
        const hit = (lastHitMap.modalItems || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        if (hit && tm.themes[hit.idx]) {
          if (tm.selected === hit.idx) {
            saveSelectedTheme(tm);
          } else {
            previewThemeIndex(tm, hit.idx);
          }
        } else {
          cancelThemeSelector(tm);
        }
      }
      return;
    }
    if (state.textModal) {
      if (isWheelUp) {
        state.textModal.scrollOffset = Math.max(0, (state.textModal.scrollOffset || 0) - 3);
        render();
      } else if (isWheelDown) {
        state.textModal.scrollOffset = (state.textModal.scrollOffset || 0) + 3;
        render();
      }
      return;
    }

    // 3. Confirm modal click on Yes / No buttons
    if (state.confirm) {
      const cb = lastHitMap.confirmBtns;
      if (isLeftClick && cb && row === cb.row) {
        if (col >= cb.yesStart && col <= cb.yesEnd) {
          const fn = state.confirm.onConfirm;
          state.confirm = null;
          await fn();
        } else if (col >= cb.noStart && col <= cb.noEnd) {
          state.confirm = null;
          state.statusMessage = 'Cancelled';
          render();
        }
      }
      return;
    }

    // 4. Action Palette mouse select / click-to-run / wheel
    if (state.actionMenu) {
      const menu = state.actionMenu;
      if (isWheelUp) {
        menu.selected = Math.max(0, menu.selected - 1);
        render();
        return;
      }
      if (isWheelDown) {
        menu.selected = Math.min(menu.actions.length - 1, menu.selected + 1);
        render();
        return;
      }
      if (isLeftClick) {
        const hit = (lastHitMap.modalItems || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        if (hit && menu.actions[hit.idx]) {
          const chosen = menu.actions[hit.idx];
          state.actionMenu = null;
          await chosen.run();
        } else {
          state.actionMenu = null;
          render();
        }
      }
      return;
    }

    // 5. Dedupe Picker mouse select / click-selected to continue / wheel
    if (state.picker) {
      const pk = state.picker;
      if (isWheelUp) {
        pk.selected = Math.max(0, pk.selected - 1);
        render();
        return;
      }
      if (isWheelDown) {
        pk.selected = Math.min(pk.copies.length - 1, pk.selected + 1);
        render();
        return;
      }
      if (isLeftClick) {
        const hit = (lastHitMap.modalItems || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        if (hit && hit.idx < pk.copies.length) {
          if (pk.selected === hit.idx) {
            confirmDedupeSelection(pk);
          } else {
            pk.selected = hit.idx;
            render();
          }
        } else {
          state.picker = null;
          state.statusMessage = 'Cancelled';
          render();
        }
      }
      return;
    }

    // 6. Main view wheel scrolling (scroll Inspector when hovering over it, otherwise scroll Master list)
    const insp = lastHitMap.inspectorBounds;
    const overInspector = insp && col >= insp.startCol && col <= insp.endCol && row >= insp.startRow && row <= insp.endRow;
    if (isWheelUp) {
      if (overInspector) {
        state.inspectorScroll = Math.max(0, (state.inspectorScroll || 0) - 2);
      } else {
        setSelection(state.tab, state.selected[state.tab] - 1);
      }
      render();
      return;
    }
    if (isWheelDown) {
      if (overInspector) {
        state.inspectorScroll = (state.inspectorScroll || 0) + 2;
      } else {
        setSelection(state.tab, state.selected[state.tab] + 1);
      }
      render();
      return;
    }

    if (!isLeftClick) return;

    // 7. Top-bar clickable chips (Self-Update, Updates, Doctor, WSL, AI RAM), Tab strip, Theme & Help buttons
    if (
      lastHitMap.selfUpdateBtn &&
      row === lastHitMap.selfUpdateBtn.row &&
      col >= lastHitMap.selfUpdateBtn.startCol &&
      col <= lastHitMap.selfUpdateBtn.endCol
    ) {
      confirmSelfUpdate();
      return;
    }
    const chipHit = (lastHitMap.topChips || []).find((ch) => row === ch.row && col >= ch.startCol && col <= ch.endCol);
    if (chipHit) {
      state.filtering = false;
      if (chipHit.id === 'ram') {
        state.psModal = true;
      } else if (chipHit.id === 'updates') {
        const instIdx = TABS.findIndex((t) => t.id === 'installed');
        if (instIdx >= 0) {
          state.tab = instIdx;
          state.tabFilter.installed = 'updates';
          state.selected[instIdx] = 0;
          state.selectedKey[instIdx] = null;
        }
      } else if (chipHit.id === 'installed') {
        const instIdx = TABS.findIndex((t) => t.id === 'installed');
        if (instIdx >= 0) {
          state.tab = instIdx;
          state.tabFilter.installed = 'all';
        }
      } else if (chipHit.id === 'doctor') {
        const docIdx = TABS.findIndex((t) => t.id === 'doctor');
        if (docIdx >= 0) state.tab = docIdx;
      } else if (chipHit.id === 'wsl') {
        const wslIdx = TABS.findIndex((t) => t.id === 'wsl');
        if (wslIdx >= 0) state.tab = wslIdx;
      }
      state.inspectorScroll = 0;
      render();
      return;
    }
    if (lastHitMap.themeBtn && row === lastHitMap.themeBtn.row && col >= lastHitMap.themeBtn.startCol && col <= lastHitMap.themeBtn.endCol) {
      openThemeSelector();
      return;
    }
    if (lastHitMap.helpBtn && row === lastHitMap.helpBtn.row && col >= lastHitMap.helpBtn.startCol && col <= lastHitMap.helpBtn.endCol) {
      state.showHelp = true;
      render();
      return;
    }
    const tabHit = (lastHitMap.tabs || []).find((t) => row === t.row && col >= t.startCol && col <= t.endCol);
    if (tabHit) {
      state.tab = tabHit.tabIdx;
      state.inspectorScroll = 0;
      state.filtering = false;
      render();
      return;
    }

    // 7b. Universal filter pills, Discover sidebar toggles, & sort pill click
    if (
      lastHitMap.discoverHideBtn &&
      row === lastHitMap.discoverHideBtn.row &&
      col >= lastHitMap.discoverHideBtn.startCol &&
      col <= lastHitMap.discoverHideBtn.endCol
    ) {
      state.discoverHideInstalled = !state.discoverHideInstalled;
      state.selected[state.tab] = 0;
      state.selectedKey[state.tab] = null;
      state.inspectorScroll = 0;
      state.statusMessage = state.discoverHideInstalled ? 'Showing available items only' : 'Showing all Discover items';
      render();
      return;
    }
    if (
      lastHitMap.discoverLimitBtn &&
      row === lastHitMap.discoverLimitBtn.row &&
      col >= lastHitMap.discoverLimitBtn.startCol &&
      col <= lastHitMap.discoverLimitBtn.endCol
    ) {
      const steps = [10, 20, 0];
      const curIdx = steps.indexOf(state.discoverLimit);
      state.discoverLimit = steps[(curIdx + 1) % steps.length];
      saveConfig({ discoverLimitPerCategory: state.discoverLimit });
      state.selected[state.tab] = 0;
      state.selectedKey[state.tab] = null;
      state.statusMessage = state.discoverLimit > 0 ? `Discover cap: top ${state.discoverLimit} per category` : 'Discover cap: showing all items';
      render();
      return;
    }
    const pillHit = (lastHitMap.filterPills || []).find((p) => row === p.row && col >= p.startCol && col <= p.endCol);
    if (pillHit) {
      state.tabFilter[pillHit.tabId] = pillHit.filterId;
      state.selected[state.tab] = 0;
      state.selectedKey[state.tab] = null;
      state.inspectorScroll = 0;
      render();
      return;
    }
    const sortHit = lastHitMap.sortPill;
    if (sortHit && row === sortHit.row && col >= sortHit.startCol && col <= sortHit.endCol) {
      const sortDefs = TAB_SORTS[sortHit.tabId] || [{ id: 'default', label: 'Default' }];
      const curIdx = sortDefs.findIndex((s) => s.id === (state.tabSort[sortHit.tabId] || sortDefs[0].id));
      const nextSort = sortDefs[(curIdx + 1) % sortDefs.length];
      state.tabSort[sortHit.tabId] = nextSort.id;
      state.inspectorScroll = 0;
      state.statusMessage = `Sorted by ${nextSort.label}`;
      render();
      return;
    }

    // 8. Master list row click (single click selects, double click opens Action Palette)
    const rowHit = (lastHitMap.rows || []).find((r) => row === r.row && col >= r.startCol && col <= r.endCol);
    if (rowHit) {
      const now = Date.now();
      const isDoubleClick = lastClick.tab === state.tab && lastClick.idx === rowHit.idx && now - lastClick.ts < 450;
      lastClick = { tab: state.tab, idx: rowHit.idx, ts: now };
      setSelection(state.tab, rowHit.idx);
      state.filtering = false;
      if (isDoubleClick) {
        openActionMenu();
      } else {
        render();
      }
    }
  }

  // Lifecycle guards (ensure clean terminal restoration on exit/signal/error)
  enterAltScreen();
  const keyStream = createInputDemuxer(process.stdin, (ev) => {
    handleMouse(ev).catch((err) => {
      setNotice('error', `Mouse error: ${err?.message || err}`);
      render();
    });
  });
  readline.emitKeypressEvents(keyStream);
  process.stdin.setRawMode(true);
  process.stdin.resume();

  process.stdout.on('resize', render);
  process.on('SIGINT', () => {
    exitAltScreen();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    exitAltScreen();
    process.exit(0);
  });
  process.on('uncaughtException', (err) => {
    exitAltScreen();
    console.error(err);
    process.exit(1);
  });

  keyStream.on('keypress', async (str, key) => {
    try {
      await handleKeypress(str, key);
    } catch (err) {
      setNotice('error', err?.message || String(err));
      render();
    }
  });

  async function handleKeypress(str, key) {
    if (key?.ctrl && key.name === 'c') {
      // If a command is currently running inside the modal, cancel just that command first
      if (state.modal?.running && state.modal.controller) {
        state.modal.controller.abort();
        render();
        return;
      }
      exitAltScreen();
      process.exit(0);
    }

    // Live filter typing mode
    if (state.filtering) {
      if (key?.name === 'escape') {
        state.filter = '';
        state.filtering = false;
        state.statusMessage = 'Filter cleared';
        render();
        return;
      }
      if (isEnterKey(key, str)) {
        state.filtering = false;
        render();
        return;
      }
      if (key?.name === 'backspace') {
        state.filter = state.filter.slice(0, -1);
        render();
        return;
      }
      if (str && str.length === 1 && str >= ' ' && str !== '\x7f' && !key?.ctrl && !key?.meta) {
        state.filter += str;
        render();
      }
      return;
    }

    // Help overlay
    if (state.showHelp) {
      if (str === '?' || key?.name === 'escape' || str === 'q' || isEnterKey(key, str)) {
        state.showHelp = false;
        render();
      }
      return;
    }

    // Live Processes & RAM modal
    if (state.psModal) {
      if (key?.name === 'escape' || str === 'q' || str === 'P' || isEnterKey(key, str)) {
        state.psModal = false;
        render();
        return;
      }
      if (str === 'r') {
        state.processInfo = await scanRunningProcesses();
        attachProcessInfo(state.harnesses, state.desktopInfo, state.processInfo);
        render();
        return;
      }
      if (str === 's') {
        const instIdx = TABS.findIndex((t) => t.id === 'installed');
        if (instIdx >= 0) {
          state.tab = instIdx;
          state.tabSort.installed = 'ram';
        }
        state.psModal = false;
        render();
        return;
      }
      if (str === 'S' && IS_WIN) {
        state.psModal = false;
        confirmStopWsl(null);
        return;
      }
      return;
    }

    // Live-preview Theme Selector overlay
    if (state.themeModal) {
      const tm = state.themeModal;
      if (key?.name === 'escape' || str === 'q' || str === 't') {
        cancelThemeSelector(tm);
        return;
      }
      if (isUpKey(key) || isLeftKey(key) || str === 'k') {
        previewThemeIndex(tm, tm.selected - 1);
        return;
      }
      if (isDownKey(key) || isRightKey(key) || str === 'j') {
        previewThemeIndex(tm, tm.selected + 1);
        return;
      }
      if (key?.name === 'pageup') {
        previewThemeIndex(tm, tm.selected - 6);
        return;
      }
      if (key?.name === 'pagedown') {
        previewThemeIndex(tm, tm.selected + 6);
        return;
      }
      if (key?.name === 'home') {
        previewThemeIndex(tm, 0);
        return;
      }
      if (key?.name === 'end') {
        previewThemeIndex(tm, tm.themes.length - 1);
        return;
      }
      if (isEnterKey(key, str) || key?.name === 'space') {
        saveSelectedTheme(tm);
      }
      return;
    }

    // Text preview modal (release notes / changelog)
    if (state.textModal) {
      const tm = state.textModal;
      if (key?.name === 'escape' || str === 'q' || isEnterKey(key, str)) {
        state.textModal = null;
        render();
        return;
      }
      if (str === 'o' && tm.url) {
        openExternalTarget(tm.url);
        state.statusMessage = `Opened ${tm.url}`;
        render();
        return;
      }
      if (isUpKey(key) || str === 'k') {
        tm.scrollOffset = Math.max(0, (tm.scrollOffset || 0) - 1);
        render();
        return;
      }
      if (isDownKey(key) || str === 'j') {
        tm.scrollOffset = (tm.scrollOffset || 0) + 1;
        render();
        return;
      }
      if (key?.name === 'pageup') {
        tm.scrollOffset = Math.max(0, (tm.scrollOffset || 0) - 8);
        render();
        return;
      }
      if (key?.name === 'pagedown') {
        tm.scrollOffset = (tm.scrollOffset || 0) + 8;
        render();
        return;
      }
      if (key?.name === 'home') {
        tm.scrollOffset = 0;
        render();
        return;
      }
      return;
    }

    // Contextual Action Palette overlay
    if (state.actionMenu) {
      const menu = state.actionMenu;
      if (key?.name === 'escape' || str === 'q') {
        state.actionMenu = null;
        render();
        return;
      }
      if (isUpKey(key) || isLeftKey(key) || str === 'k') {
        menu.selected = Math.max(0, menu.selected - 1);
        render();
        return;
      }
      if (isDownKey(key) || isRightKey(key) || str === 'j') {
        menu.selected = Math.min(menu.actions.length - 1, menu.selected + 1);
        render();
        return;
      }
      if (key?.name === 'tab') {
        menu.selected = (menu.selected + (key.shift ? menu.actions.length - 1 : 1)) % menu.actions.length;
        render();
        return;
      }
      if (key?.name === 'home') {
        menu.selected = 0;
        render();
        return;
      }
      if (key?.name === 'end') {
        menu.selected = menu.actions.length - 1;
        render();
        return;
      }
      if (str && /^[1-9]$/.test(str)) {
        const idx = Number(str) - 1;
        if (idx < menu.actions.length) {
          const chosen = menu.actions[idx];
          state.actionMenu = null;
          await chosen.run();
        }
        return;
      }
      if (isEnterKey(key, str) || key?.name === 'space') {
        const chosen = menu.actions[menu.selected];
        state.actionMenu = null;
        if (chosen) await chosen.run();
        return;
      }
      return;
    }

    // Dedupe Picker overlay
    if (state.picker) {
      const pk = state.picker;
      if (key?.name === 'escape' || str === 'q') {
        state.picker = null;
        state.statusMessage = 'Cancelled';
        render();
        return;
      }
      if (isUpKey(key) || isLeftKey(key) || str === 'k') {
        pk.selected = Math.max(0, pk.selected - 1);
        render();
        return;
      }
      if (isDownKey(key) || isRightKey(key) || str === 'j') {
        pk.selected = Math.min(pk.copies.length - 1, pk.selected + 1);
        render();
        return;
      }
      if (key?.name === 'tab') {
        pk.selected = (pk.selected + (key.shift ? pk.copies.length - 1 : 1)) % pk.copies.length;
        render();
        return;
      }
      if (key?.name === 'home') {
        pk.selected = 0;
        render();
        return;
      }
      if (key?.name === 'end') {
        pk.selected = pk.copies.length - 1;
        render();
        return;
      }
      if (str && /^[1-9]$/.test(str)) {
        const idx = Number(str) - 1;
        if (idx < pk.copies.length) {
          pk.selected = idx;
          render();
        }
        return;
      }
      if (isEnterKey(key, str) || key?.name === 'space') {
        confirmDedupeSelection(pk);
      }
      return;
    }

    // Confirmation overlay (supports ←→ / ↑↓ / Tab + Enter as well as y / n / Esc)
    if (state.confirm) {
      const cf = state.confirm;
      if (typeof cf.selected !== 'number') cf.selected = 0;
      if (isLeftKey(key) || isUpKey(key) || str === 'h' || str === 'k') {
        cf.selected = 0;
        render();
        return;
      }
      if (isRightKey(key) || isDownKey(key) || str === 'l' || str === 'j') {
        cf.selected = 1;
        render();
        return;
      }
      if (key?.name === 'tab') {
        cf.selected = cf.selected === 0 ? 1 : 0;
        render();
        return;
      }
      if (str === 'y' || str === 'Y' || ((isEnterKey(key, str) || key?.name === 'space') && cf.selected === 0)) {
        const fn = cf.onConfirm;
        state.confirm = null;
        await fn();
        return;
      }
      if (str === 'n' || str === 'N' || key?.name === 'escape' || ((isEnterKey(key, str) || key?.name === 'space') && cf.selected === 1)) {
        state.confirm = null;
        state.statusMessage = 'Cancelled';
        render();
        return;
      }
      return;
    }

    // Live output modal
    if (state.modal) {
      const m = state.modal;
      const bodyH = Math.max(4, (process.stdout.rows || 30) - 7);
      const maxOff = Math.max(0, m.lines.length - bodyH);
      if (m.running && (str === 'x' || str === 'X')) {
        m.controller?.abort();
        render();
        return;
      }
      if (isUpKey(key) || str === 'k') {
        m.follow = false;
        m.scrollOffset = Math.max(0, (m.scrollOffset || maxOff) - 1);
        render();
        return;
      }
      if (isDownKey(key) || str === 'j') {
        const next = Math.min(maxOff, (m.scrollOffset || 0) + 1);
        m.scrollOffset = next;
        if (next >= maxOff) m.follow = true;
        render();
        return;
      }
      if (key?.name === 'pageup') {
        m.follow = false;
        m.scrollOffset = Math.max(0, (m.scrollOffset || maxOff) - Math.max(4, Math.floor(bodyH / 2)));
        render();
        return;
      }
      if (key?.name === 'pagedown') {
        const next = Math.min(maxOff, (m.scrollOffset || 0) + Math.max(4, Math.floor(bodyH / 2)));
        m.scrollOffset = next;
        if (next >= maxOff) m.follow = true;
        render();
        return;
      }
      if (key?.name === 'home') {
        m.follow = false;
        m.scrollOffset = 0;
        render();
        return;
      }
      if (str === 'G' || key?.name === 'end') {
        m.follow = true;
        m.scrollOffset = maxOff;
        render();
        return;
      }
      if (!m.running && (isEnterKey(key, str) || key?.name === 'escape' || key?.name === 'space')) {
        state.modal = null;
        await refreshAll(true);
      }
      return;
    }

    // Global navigation
    if (str === 'q') {
      exitAltScreen();
      process.exit(0);
    }
    if (key?.name === 'escape' && state.notice) {
      state.notice = null;
      render();
      return;
    }
    if (key?.name === 'escape' && state.filter) {
      state.filter = '';
      state.statusMessage = 'Filter cleared';
      render();
      return;
    }
    if (str === '/') {
      state.filtering = true;
      render();
      return;
    }
    if (str === '?') {
      state.showHelp = true;
      render();
      return;
    }
    if (isEnterKey(key, str)) {
      openActionMenu();
      return;
    }
    if (str && /^[1-9]$/.test(str)) {
      const idx = Number(str) - 1;
      if (idx < TABS.length) {
        state.tab = idx;
        render();
      }
      return;
    }
    if (key?.name === 'tab' || isRightKey(key)) {
      state.tab = (state.tab + (key?.shift ? TABS.length - 1 : 1)) % TABS.length;
      render();
      return;
    }
    if (isLeftKey(key)) {
      state.tab = (state.tab + TABS.length - 1) % TABS.length;
      render();
      return;
    }

    if (isUpKey(key) || str === 'k') {
      setSelection(state.tab, state.selected[state.tab] - 1);
      render();
      return;
    }
    if (isDownKey(key) || str === 'j') {
      setSelection(state.tab, state.selected[state.tab] + 1);
      render();
      return;
    }
    if (key?.name === 'pageup') {
      setSelection(state.tab, state.selected[state.tab] - 8);
      render();
      return;
    }
    if (key?.name === 'pagedown') {
      setSelection(state.tab, state.selected[state.tab] + 8);
      render();
      return;
    }
    if (key?.name === 'home') {
      setSelection(state.tab, 0);
      render();
      return;
    }
    if (key?.name === 'end') {
      setSelection(state.tab, getListForTab(state, state.tab).length - 1);
      render();
      return;
    }
    if (str === '[') {
      state.inspectorScroll = Math.max(0, (state.inspectorScroll || 0) - 2);
      render();
      return;
    }
    if (str === ']') {
      state.inspectorScroll = (state.inspectorScroll || 0) + 2;
      render();
      return;
    }
    if (str === 'v') {
      const tid = getTabId(state.tab);
      const cur = getListForTab(state, state.tab)[state.selected[state.tab]];
      if (tid === 'installed' && cur?.itemKind === 'app') {
        state.statusMessage = `${cur.name} is a desktop app (no CLI release notes) — press [l] to launch`;
        render();
      } else if (tid === 'discover' && cur && cur.discoverKind !== 'cli' && cur.discoverKind !== 'tui') {
        state.statusMessage = `Press [o] to open ${cur.name} homepage or [i] to install`;
        render();
      } else if ((tid === 'installed' || tid === 'discover') && cur) {
        await openReleaseNotesModal(cur);
      } else if (tid === 'ecosystem' && cur) {
        previewEcosystemItem(cur);
      }
      return;
    }
    if (str === 't') {
      openThemeSelector();
      return;
    }
    if (str === 'P') {
      state.filtering = false;
      state.psModal = true;
      render();
      return;
    }
    if (str === 'g' || (str === 'e' && getTabId(state.tab) === 'ecosystem')) {
      const tid = getTabId(state.tab);
      const filterDefs = TAB_FILTERS[tid] || [];
      if (filterDefs.length > 1) {
        const curIdx = filterDefs.findIndex((f) => f.id === (state.tabFilter[tid] || 'all'));
        const nextFilter = filterDefs[(curIdx + 1) % filterDefs.length];
        state.tabFilter[tid] = nextFilter.id;
        state.selected[state.tab] = 0;
        state.selectedKey[state.tab] = null;
        state.inspectorScroll = 0;
        state.statusMessage = `Filter: ${nextFilter.label}`;
        render();
      }
      return;
    }
    if (str === 's') {
      const tid = getTabId(state.tab);
      const sortDefs = TAB_SORTS[tid] || [];
      if (sortDefs.length > 1) {
        const curIdx = sortDefs.findIndex((s) => s.id === (state.tabSort[tid] || sortDefs[0].id));
        const nextSort = sortDefs[(curIdx + 1) % sortDefs.length];
        state.tabSort[tid] = nextSort.id;
        state.inspectorScroll = 0;
        state.statusMessage = `Sort: ${nextSort.label}`;
        render();
      }
      return;
    }
    if (str === 'r') {
      await refreshAll(true);
      return;
    }
    if (str === 'n') {
      const nextMode = getIconMode() === 'nerd' ? 'unicode' : 'nerd';
      setIconMode(nextMode);
      saveConfig({ icons: nextMode });
      state.iconInfo = { ...state.iconInfo, mode: nextMode, setting: nextMode };
      const fontHint = nextMode === 'nerd' && state.iconInfo?.detection?.terminalFont
        ? ` (${state.iconInfo.detection.terminalFont})`
        : '';
      state.statusMessage = `Icons: ${nextMode === 'nerd' ? 'Nerd Font' : 'Unicode'}${fontHint}`;
      render();
      return;
    }
    if (str === 'm') {
      state.mouseEnabled = !state.mouseEnabled;
      applyMouseMode(state.mouseEnabled);
      saveConfig({ mouse: state.mouseEnabled });
      state.statusMessage = state.mouseEnabled
        ? 'Mouse clicks & wheel ON (Shift+drag to copy text)'
        : 'Mouse tracking OFF (native terminal selection active)';
      render();
      return;
    }

    const activeTabId = getTabId(state.tab);

    // Tab: Installed (unified CLI · TUI · Desktop Apps)
    if (activeTabId === 'installed') {
      const item = getListForTab(state, state.tab)[state.selected[state.tab]];
      if (str === 'a' || str === 'A') {
        await toggleDesktopDetection();
        return;
      }
      if (str === 'l' && item) {
        const appTarget = item.itemKind === 'app' ? item : state.detectDesktopApps ? item.desktopApp : null;
        if (appTarget?.launchAction) {
          const res = launchDesktopApp(appTarget);
          if (res.ok) setNotice('ok', `Launched ${appTarget.name}`);
          else setNotice('error', `Launch failed (${appTarget.name}): ${res.error}`);
        } else {
          state.statusMessage = `${item.name} has no launchable desktop app`;
        }
        render();
        return;
      }
      if (str === 'u' && item) {
        if (item.itemKind === 'app') {
          state.statusMessage = `${item.name} updates via its desktop app or Store — press [l] to launch`;
          render();
          return;
        }
        if (item.health === 'needs-repair') {
          await runInModal(`Repairing ${item.name}`, (onLine, signal) =>
            repairHostHarness(item, onLine, { runDoctorAfter: true, signal })
          );
        } else {
          await runInModal(`Updating ${item.name}`, (onLine, signal) => updateHostHarness(item, onLine, { signal }));
        }
        return;
      }
      if (str === 'x' && item) {
        if (item.itemKind === 'app') {
          state.statusMessage = `${item.name} is a desktop app (no CLI duplicates)`;
          render();
          return;
        }
        openDedupePicker(item);
        return;
      }
      if (str === 'p' && item) {
        if (item.itemKind === 'app') {
          state.statusMessage = `${item.name} is a desktop app (not managed via PATH)`;
          render();
          return;
        }
        confirmAddToPath(item);
        return;
      }
      if (str === 'd' && item) {
        if (item.itemKind === 'app') {
          state.statusMessage = `${item.name} is a desktop app (no native CLI doctor)`;
          render();
          return;
        }
        if (item.doctorAction) {
          await runInModal(`Running ${item.doctorAction.label}`, (onLine, signal) =>
            runNativeDoctor(item, onLine, { signal })
          );
        } else {
          state.statusMessage = `${item.name} has no native doctor command`;
          render();
        }
        return;
      }
      if (str === 'U') {
        const targets = getInstalledList(state).filter(
          (h) => !h.ignored && !h.pinnedVersion && h.updateStatus === 'outdated' && h.updateAction?.cmd
        );
        if (targets.length === 0) {
          state.statusMessage = 'All updatable harnesses are up to date';
          render();
          return;
        }
        await runInModal(`Updating ${targets.length} harness(es)`, async (onLine, signal) => {
          let allOk = true;
          for (const h of targets) {
            if (signal.aborted) return { ok: false, cancelled: true };
            onLine(`\n=== ${h.name} (${h.installedVersion} → ${h.latestVersion}) ===`, false);
            const r = await updateHostHarness(h, onLine, { signal });
            if (!r.ok) allOk = false;
            if (r.cancelled) return { ok: false, cancelled: true };
          }
          return { ok: allOk };
        });
        return;
      }
    }

    // Tab: Discover (CLIs, TUIs, Desktop Apps, Utilities, MCP servers, Skills packs, LSPs)
    if (activeTabId === 'discover') {
      if (str === 'H' || str === 'h') {
        state.discoverHideInstalled = !state.discoverHideInstalled;
        state.selected[state.tab] = 0;
        state.selectedKey[state.tab] = null;
        state.inspectorScroll = 0;
        state.statusMessage = state.discoverHideInstalled ? 'Showing available items only' : 'Showing all Discover items';
        render();
        return;
      }
      if (str === 'L') {
        const steps = [10, 20, 0];
        const curIdx = steps.indexOf(state.discoverLimit);
        state.discoverLimit = steps[(curIdx + 1) % steps.length];
        saveConfig({ discoverLimitPerCategory: state.discoverLimit });
        state.selected[state.tab] = 0;
        state.selectedKey[state.tab] = null;
        state.statusMessage = state.discoverLimit > 0 ? `Discover cap: top ${state.discoverLimit} per category` : 'Discover cap: showing all items';
        render();
        return;
      }
      const item = getListForTab(state, state.tab)[state.selected[state.tab]];
      if (str === 'o' && item?.homepage) {
        openExternalTarget(item.homepage);
        setNotice('info', `Opened ${item.homepage}`);
        render();
        return;
      }
      if (str === 'i' && item) {
        if (!item.defaultInstall?.cmd) {
          if (item.homepage) {
            openExternalTarget(item.homepage);
            setNotice('info', `Opened download page for ${item.name} (${item.homepage})`);
          } else {
            setNotice('warn', `${item.name} requires manual installation`);
          }
          render();
          return;
        }
        state.confirm = {
          title: `Install ${item.name}`,
          lines: [
            `Item:    ${c.bold(theme.text(item.name))} (${item.vendor} · ${item.category})`,
            `Command: ${theme.accent2(item.defaultInstall.label)}`,
          ],
          onConfirm: async () => {
            await runInModal(`Installing ${item.name}`, (onLine, signal) =>
              installDiscoverHarness(item, onLine, { signal })
            );
          },
        };
        render();
        return;
      }
    }

    // Tab: Doctor & Cleanup
    if (activeTabId === 'doctor') {
      const item = getListForTab(state, state.tab)[state.selected[state.tab]];
      if (str === 'f' && item?.kind === 'arch-mismatch' && item.harness) {
        confirmFixArch(item.harness);
        return;
      }
      if (str === 'f' && item?.kind === 'repair' && item.harness) {
        const h = item.harness;
        state.confirm = {
          title: `Repair ${h.name}`,
          lines: [
            `Harness:  ${c.bold(theme.text(h.name))}`,
            `Command:  ${theme.accent2(h.repairAction?.label || 'manual')}`,
            h.doctorAction ? `Verify:   Runs ${theme.accent2(h.doctorAction.label)} afterward` : '',
            h.healthDetail ? `Log hint: ${theme.warn(h.healthDetail)}` : '',
          ].filter(Boolean),
          onConfirm: async () => {
            await runInModal(`Repairing ${h.name}`, (onLine, signal) =>
              repairHostHarness(h, onLine, { runDoctorAfter: true, signal })
            );
          },
        };
        render();
        return;
      }
      if (str === 'F') {
        const broken = state.harnesses.filter((h) => h.installed && h.health === 'needs-repair' && h.repairAction?.cmd);
        if (broken.length === 0) {
          state.statusMessage = 'No broken harnesses need repair';
          render();
          return;
        }
        state.confirm = {
          title: `Repair ${broken.length} harness(es)`,
          lines: broken.map((h) => `• ${c.bold(theme.text(h.name))} → ${theme.accent2(h.repairAction.label)}`),
          onConfirm: async () => {
            await runInModal(`Repairing ${broken.length} harness(es)`, async (onLine, signal) => {
              let allOk = true;
              for (const h of broken) {
                if (signal.aborted) return { ok: false, cancelled: true };
                const r = await repairHostHarness(h, onLine, { runDoctorAfter: true, signal });
                if (!r.ok) allOk = false;
                if (r.cancelled) return { ok: false, cancelled: true };
              }
              return { ok: allOk };
            });
          },
        };
        render();
        return;
      }
      if (str === 'o') {
        if (item?.harness?.doctorAction) {
          const h = item.harness;
          await runInModal(`Running ${h.doctorAction.label}`, (onLine, signal) =>
            runNativeDoctor(h, onLine, { signal })
          );
        } else {
          state.statusMessage = 'Selected item has no native doctor command';
          render();
        }
        return;
      }
      if (str === 'x' && item?.harness?.duplicates?.length) {
        openDedupePicker(item.harness);
        return;
      }
      if (str === 'p' && item?.harness && !item.harness.inPath) {
        confirmAddToPath(item.harness);
        return;
      }
      if (str === 'd' && item?.kind === 'duplicate' && item.duplicate?.removeAction) {
        const dup = item.duplicate;
        state.confirm = {
          title: `Remove duplicate ${item.harness.name}`,
          lines: [
            `Kept:    ${theme.ok(item.harness.source)} (${item.harness.activePath})`,
            `Remove:  ${theme.warn(dup.source)} (${dup.sizeBytes ? formatBytes(dup.sizeBytes) : dup.path})`,
            `Action:  ${theme.accent2(dup.removeAction.label)}`,
          ],
          onConfirm: async () => {
            await runInModal(`Removing duplicate ${item.harness.name}`, (onLine, signal) =>
              removeInstallAction(dup.removeAction, onLine, { signal })
            );
          },
        };
        render();
        return;
      }
      if (str === 'D' && item?.harness) {
        const target = item.harness;
        const removable = (target.duplicates || []).filter((d) => d.removeAction);
        if (removable.length > 0) {
          state.confirm = {
            title: `Deduplicate ${target.name} (${removable.length} copies)`,
            lines: [
              `Kept: ${theme.ok(target.source)} (${target.activePath})`,
              '',
              ...removable.map((d) => `• ${theme.warn(d.source)} → ${theme.accent2(d.removeAction.label)}`),
            ],
            onConfirm: async () => {
              await runInModal(`Deduplicating ${target.name}`, async (onLine, signal) => {
                let allOk = true;
                for (const d of removable) {
                  if (signal.aborted) return { ok: false, cancelled: true };
                  onLine(`\n=== Removing ${d.source} ===`, false);
                  const r = await removeInstallAction(d.removeAction, onLine, { signal });
                  if (!r.ok) allOk = false;
                  if (r.cancelled) return { ok: false, cancelled: true };
                }
                return { ok: allOk };
              });
            },
          };
          render();
        }
        return;
      }
      if (str === 'c' || str === 'C') {
        const includeDirs = str === 'C';
        const keepLatestOld = !includeDirs && Boolean(loadConfig().keepLatestOldBackup);
        const candidates = state.artifacts.filter((a) => includeDirs || !a.isDirectory);
        if (candidates.length === 0) {
          state.statusMessage = 'No matching artifacts to clean';
          render();
          return;
        }
        const totalSize = candidates.reduce((n, a) => n + (a.sizeBytes || 0), 0);
        state.confirm = {
          title: includeDirs
            ? `Purge all ${candidates.length} artifact(s) (${formatBytes(totalSize)})`
            : `Clean .old backups (${keepLatestOld ? 'keeps 1 newest per binary' : 'all'})`,
          lines: [
            ...candidates.slice(0, 6).map((a) => `• ${theme.accent2(a.name)} (${formatBytes(a.sizeBytes)})`),
            keepLatestOld ? theme.muted('Smart retention ON: keeps newest .old per binary for rollback (use [C] to purge all).') : '',
          ].filter(Boolean),
          onConfirm: async () => {
            const res = cleanLeftoverArtifacts(state.artifacts, { includeDirs, keepLatestOld });
            if (res.errors?.length) {
              showErrorDetails(
                'Clean artifacts',
                res.errors,
                'Locked .old binaries (EBUSY/EPERM) cannot be deleted while an old process still holds them.'
              );
            } else if (res.removedCount === 0 && res.keptCount > 0) {
              setNotice(
                'warn',
                `Kept ${res.keptCount} newest .old backup for rollback — press [C] or Enter→Delete to remove it.`
              );
            } else {
              const keptNote = res.keptCount ? ` (kept ${res.keptCount} latest for rollback)` : '';
              setNotice('ok', `Cleaned ${res.removedCount} artifact(s), freed ${formatBytes(res.freedBytes)}${keptNote}`);
            }
            await refreshAll(false);
          },
        };
        render();
        return;
      }
    }

    // Tab: WSL (Windows only)
    if (activeTabId === 'wsl') {
      const rows = getListForTab(state, state.tab);
      const cur = rows[state.selected[state.tab]];
      if (str === 'w') {
        const targetDistro = cur?.distro?.name || state.wslInfo.distros?.[0]?.name;
        if (targetDistro) await scanTargetWslDistro(targetDistro);
        return;
      }
      if (str === 'S') {
        confirmStopWsl(cur?.distro || null);
        return;
      }
      if (str === 'u' && cur?.kind === 'wsl-harness') {
        await runInModal(`Updating ${cur.harness.name} in WSL (${cur.distro.name})`, (onLine, signal) =>
          updateWslHarness(cur.harness, onLine, { signal })
        );
      }
    }
  }

  await refreshAll(false);
}

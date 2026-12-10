// Global searchable Command Palette (Issue #6, plus #5 self-update & #14 Discover refresh entries)
// Zero runtime dependencies, 100% pure rendering, NO_COLOR-safe, strict tui-design text-field input rules.

import { IS_WIN } from '../platform.js';
import { DEFAULT_CONFIG, resolveEffectiveUi } from '../config.js';
import {
  c,
  theme,
  BOX,
  icons,
  padRight,
  truncateVisible,
  visibleLength,
  stripAnsi,
  paintSelectedRow,
  renderBox,
  highlightMatchedText,
  sanitizeText,
  getTheme,
  getIconMode,
  getUiGlyphs,
} from '../ansi.js';
import { isEnterKey, isUpKey, isDownKey } from './input.js';

const BOUNDARY_PREV_RE = /[\s\-_/:.([·→>]/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const MAX_PASTE_QUERY_LEN = 256;

function isWordBoundary(rawText, idx) {
  if (idx <= 0) return true;
  const prev = rawText[idx - 1];
  const cur = rawText[idx];
  if (BOUNDARY_PREV_RE.test(prev)) return true;
  // camelCase transition (e.g. "selfUpdate" -> 'U')
  if (prev >= 'a' && prev <= 'z' && cur >= 'A' && cur <= 'Z') return true;
  return false;
}

/**
 * Fast zero-dependency case-insensitive fuzzy scorer.
 * Strict tier ordering:
 *   exact match (1000) > exact prefix (700..800) > word-boundary substring (450..600)
 *   > inner substring (250..400) > ordered fuzzy subsequence (1..240) > no match (null).
 */
export function fuzzyScore(query, text) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return 0;

  const rawText = String(text ?? '');
  if (!rawText) return null;
  const t = rawText.toLowerCase();
  if (q.length > t.length) return null;

  // 1. Exact match
  if (t === q) return 1000;

  // 2. Exact prefix
  if (t.startsWith(q)) {
    return 800 - Math.min(100, (t.length - q.length) * 0.5);
  }

  // 3. Word-boundary substring (check all substring occurrences for a boundary hit)
  let searchFrom = 0;
  let firstSubIdx = -1;
  while (searchFrom <= t.length - q.length) {
    const idx = t.indexOf(q, searchFrom);
    if (idx === -1) break;
    if (firstSubIdx === -1) firstSubIdx = idx;
    if (isWordBoundary(rawText, idx)) {
      return 600 - Math.min(100, idx * 1.5) - Math.min(50, (t.length - q.length) * 0.25);
    }
    searchFrom = idx + 1;
  }

  // 4. Plain contiguous substring
  if (firstSubIdx !== -1) {
    return 400 - Math.min(100, firstSubIdx * 1.5) - Math.min(50, (t.length - q.length) * 0.25);
  }

  // 5. Ordered fuzzy subsequence match
  let qi = 0;
  let prevMatchIdx = -1;
  let firstMatchIdx = -1;
  let consecutive = 0;
  let boundaryHits = 0;
  let totalGaps = 0;

  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] !== q[qi]) continue;
    if (firstMatchIdx === -1) firstMatchIdx = ti;
    if (prevMatchIdx !== -1) {
      const gap = ti - prevMatchIdx - 1;
      if (gap === 0) {
        consecutive++;
      } else {
        totalGaps += gap;
      }
    }
    if (isWordBoundary(rawText, ti)) {
      boundaryHits++;
    }
    prevMatchIdx = ti;
    qi++;
  }

  if (qi < q.length) return null;

  const span = prevMatchIdx - firstMatchIdx + 1;
  const densityBonus = Math.round((q.length / Math.max(1, span)) * 40);
  const score =
    80 +
    densityBonus +
    consecutive * 14 +
    boundaryHits * 16 -
    Math.min(50, firstMatchIdx * 1.2) -
    Math.min(60, totalGaps * 1.5) -
    Math.min(25, (t.length - q.length) * 0.2);

  return Math.max(1, Math.min(240, Math.round(score * 100) / 100));
}

function matchSingleQueryPositions(q, rawText, t) {
  if (!q || !rawText || q.length > t.length) return null;

  // 1. Exact match & 2. Exact prefix
  if (t === q || t.startsWith(q)) {
    const res = [];
    for (let i = 0; i < q.length && i < rawText.length; i++) res.push(i);
    return res;
  }

  // 3. Word-boundary substring (check all substring occurrences for a boundary hit)
  let searchFrom = 0;
  let firstSubIdx = -1;
  while (searchFrom <= t.length - q.length) {
    const idx = t.indexOf(q, searchFrom);
    if (idx === -1) break;
    if (firstSubIdx === -1) firstSubIdx = idx;
    if (isWordBoundary(rawText, idx)) {
      const res = [];
      for (let i = 0; i < q.length && idx + i < rawText.length; i++) res.push(idx + i);
      return res;
    }
    searchFrom = idx + 1;
  }

  // 4. Plain contiguous inner substring
  if (firstSubIdx !== -1) {
    const res = [];
    for (let i = 0; i < q.length && firstSubIdx + i < rawText.length; i++) res.push(firstSubIdx + i);
    return res;
  }

  // 5. Ordered fuzzy subsequence
  let qi = 0;
  const res = [];
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] !== q[qi]) continue;
    if (ti < rawText.length) res.push(ti);
    qi++;
  }
  if (qi === q.length) return res;

  return null;
}

/**
 * Find sorted unique 0-based UTF-16 character indices in `text` matching `query`.
 * Mirrors `fuzzyScore()` tiers: exact -> prefix -> word-boundary substring ->
 * inner substring -> ordered fuzzy subsequence -> multi-word space-separated token fallback.
 */
export function fuzzyMatchPositions(query, text) {
  const q = String(query ?? '').trim().toLowerCase();
  const rawText = String(text ?? '');
  if (!q || !rawText) return [];
  const t = rawText.toLowerCase();

  const direct = matchSingleQueryPositions(q, rawText, t);
  if (direct !== null) return direct;

  // 6. Multi-word space-separated token fallback (union of matched indices per token)
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    const union = new Set();
    for (const tok of tokens) {
      const tokPos = matchSingleQueryPositions(tok, rawText, t);
      if (tokPos) {
        for (const idx of tokPos) union.add(idx);
      }
    }
    if (union.size > 0) {
      return Array.from(union).sort((a, b) => a - b);
    }
  }

  return [];
}

function scoreItemAgainstQuery(item, q) {
  const labelScore = item.label ? fuzzyScore(q, item.label) : null;
  const secondaryFields = [
    { text: item.category, weight: 0.7 },
    { text: item.hint, weight: 0.68 },
    { text: item.badge, weight: 0.65 },
  ];

  const kws = Array.isArray(item.keywords)
    ? item.keywords
    : typeof item.keywords === 'string'
      ? [item.keywords]
      : [];
  for (const kw of kws) {
    secondaryFields.push({ text: kw, weight: 0.72 });
  }

  let bestSecondary = null;
  for (const f of secondaryFields) {
    if (!f.text) continue;
    const s = fuzzyScore(q, f.text);
    if (s !== null) {
      const weighted = s * f.weight;
      if (bestSecondary === null || weighted > bestSecondary) bestSecondary = weighted;
    }
  }

  let best = null;
  if (labelScore !== null) {
    // Label matches always outrank keyword-only matches; exact keyword match adds a small tie-break boost
    best = labelScore * 1.15 + 180 + (bestSecondary !== null ? bestSecondary * 0.05 : 0);
  } else if (bestSecondary !== null) {
    best = bestSecondary;
  }

  // Multi-word AND fallback across all searchable fields (supports out-of-order tokens like "mcp eco")
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    const allFields = [
      { text: item.label, weight: 1.15, bonus: 120 },
      ...secondaryFields.map((f) => ({ text: f.text, weight: f.weight, bonus: 0 })),
    ];
    let tokenSum = 0;
    let allMatched = true;
    for (const tok of tokens) {
      let tokBest = null;
      for (const f of allFields) {
        if (!f.text) continue;
        const s = fuzzyScore(tok, f.text);
        if (s !== null) {
          const weighted = s * f.weight + f.bonus;
          if (tokBest === null || weighted > tokBest) tokBest = weighted;
        }
      }
      if (tokBest === null) {
        allMatched = false;
        break;
      }
      tokenSum += tokBest;
    }
    if (allMatched) {
      const multiScore = (tokenSum / tokens.length) * 0.92;
      if (best === null || multiScore > best) best = multiScore;
    }
  }

  return best;
}

/**
 * Filter and rank palette items using fuzzyScore across label, category, keywords, and hint.
 */
export function filterPaletteItems(items, query) {
  const list = Array.isArray(items) ? items : [];
  const q = String(query ?? '').trim();
  if (!q) return list.slice();

  const scored = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item) continue;
    const score = scoreItemAgainstQuery(item, q);
    if (score !== null) {
      scored.push({ item, score, idx: i });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return scored.map((entry) => entry.item);
}

/**
 * Create initial state for the Command Palette modal.
 */
export function createCommandPaletteState() {
  return {
    query: '',
    selected: 0,
    scrollStart: 0,
  };
}

/**
 * Build the full searchable command registry across all tabs, sub-views, modals, and actions.
 */
export function buildCommandPaletteItems(state = {}, actions = {}) {
  const s = state || {};
  const act = actions || {};
  const isWin = s.platform !== undefined ? s.platform === 'win32' : IS_WIN;

  const wslDistros = Array.isArray(s.wslInfo?.distros) ? s.wslInfo.distros : [];
  const wslAvailable = Boolean(s.wslInfo?.available) || wslDistros.length > 0;
  const wslRunningCount = wslDistros.filter((d) => d?.state === 'Running').length;

  const selfUpdateAvail = Boolean(s.selfUpdate?.updateAvailable && s.selfUpdate?.latestVersion);
  const selfUpdateVer = selfUpdateAvail ? sanitizeText(String(s.selfUpdate.latestVersion)).replace(/^v/i, '') : null;

  const activeProcsCount = Array.isArray(s.processInfo?.activeProcesses)
    ? s.processInfo.activeProcesses.length
    : 0;
  const currentThemeName = sanitizeText(s.themeName || getTheme?.()?.name || '');
  const currentIconMode = sanitizeText(s.iconInfo?.mode || getIconMode?.() || '');
  const arrowR = getUiGlyphs().arrowR;
  const effectiveUi =
    s.effectiveUi && typeof s.effectiveUi === 'object'
      ? s.effectiveUi
      : resolveEffectiveUi(s.config || DEFAULT_CONFIG, s.sessionUiOverrides || {});
  const visibleTabIds = Array.isArray(effectiveUi.visibleTabIds) ? effectiveUi.visibleTabIds : ['installed', 'discover'];
  const tabHintFor = (tabId) => {
    const idx = visibleTabIds.indexOf(tabId);
    return idx >= 0 ? String(idx + 1) : 'open';
  };
  const selectTabAction = (tabId, filterId) => {
    if (typeof act.onSelectTabId === 'function') {
      return act.onSelectTabId(tabId, filterId);
    }
    return act.switchTab?.(tabId, filterId);
  };

  const items = [
    // ── Navigation ──
    {
      id: 'nav:installed',
      category: 'Navigation',
      label: 'Switch to Installed',
      hint: tabHintFor('installed'),
      keywords: ['installed', 'tab', 'cli', 'tui', 'apps', 'harnesses', 'home', '1'],
      run: () => selectTabAction('installed'),
    },
    {
      id: 'nav:discover',
      category: 'Navigation',
      label: 'Switch to Discover',
      hint: tabHintFor('discover'),
      keywords: ['discover', 'tab', 'catalog', 'store', 'browse', 'install', 'new', '2'],
      ...(!visibleTabIds.includes('discover') ? { badge: 'hidden', badgeTone: 'muted' } : {}),
      run: () => selectTabAction('discover'),
    },
    {
      id: 'nav:doctor',
      category: 'Navigation',
      label: 'Switch to Doctor',
      hint: tabHintFor('doctor'),
      keywords: ['doctor', 'tab', 'health', 'repair', 'fix', 'duplicates', 'path', 'diagnostics', '3'],
      ...(!visibleTabIds.includes('doctor') ? { badge: 'hidden', badgeTone: 'muted' } : {}),
      run: () => selectTabAction('doctor'),
    },
    {
      id: 'nav:ecosystem',
      category: 'Navigation',
      label: 'Switch to Ecosystem',
      hint: tabHintFor('ecosystem'),
      keywords: ['ecosystem', 'tab', 'mcp', 'skills', 'lsp', 'configs', 'auth', 'rules', 'instructions', '4'],
      ...(!visibleTabIds.includes('ecosystem') ? { badge: 'hidden', badgeTone: 'muted' } : {}),
      run: () => selectTabAction('ecosystem'),
    },
  ];

  if (isWin && wslAvailable) {
    const wslBadge =
      wslRunningCount > 0
        ? `${wslRunningCount} running`
        : wslDistros.length > 0
          ? `${wslDistros.length} distros`
          : undefined;
    items.push({
      id: 'nav:installed-wsl',
      category: 'Navigation',
      label: `Installed ${arrowR} WSL`,
      hint: 'WSL',
      keywords: ['wsl', 'wsl2', 'linux', 'ubuntu', 'distro', 'distros', 'installed', 'windows', 'jump'],
      ...(wslBadge ? { badge: wslBadge, badgeTone: wslRunningCount > 0 ? 'ok' : 'muted' } : {}),
      run: () => (act.jumpToWsl ? act.jumpToWsl() : act.switchTab?.('installed', 'wsl')),
    });
  }

  // Ecosystem sub-view jumps
  items.push(
    {
      id: 'nav:ecosystem-mcp',
      category: 'Navigation',
      label: `Ecosystem ${arrowR} MCP Servers`,
      hint: 'Ecosystem',
      keywords: ['ecosystem', 'mcp', 'model context protocol', 'servers', 'tools', 'jump'],
      run: () => (act.jumpToEcosystem ? act.jumpToEcosystem('mcp') : act.switchTab?.('ecosystem', 'mcp')),
    },
    {
      id: 'nav:ecosystem-skills',
      category: 'Navigation',
      label: `Ecosystem ${arrowR} Skills`,
      hint: 'Ecosystem',
      keywords: ['ecosystem', 'skills', 'skill.md', 'prompts', 'agents', 'jump'],
      run: () => (act.jumpToEcosystem ? act.jumpToEcosystem('skill') : act.switchTab?.('ecosystem', 'skill')),
    },
    {
      id: 'nav:ecosystem-lsp',
      category: 'Navigation',
      label: `Ecosystem ${arrowR} LSP`,
      hint: 'Ecosystem',
      keywords: ['ecosystem', 'lsp', 'language server', 'ide', 'diagnostics', 'jump'],
      run: () => (act.jumpToEcosystem ? act.jumpToEcosystem('lsp') : act.switchTab?.('ecosystem', 'lsp')),
    },
    {
      id: 'nav:ecosystem-configs',
      category: 'Navigation',
      label: `Ecosystem ${arrowR} Configs & Auth`,
      hint: 'Ecosystem',
      keywords: ['ecosystem', 'configs', 'config', 'auth', 'credentials', 'settings', 'json', 'toml', 'jump'],
      run: () => (act.jumpToEcosystem ? act.jumpToEcosystem('config') : act.switchTab?.('ecosystem', 'config')),
    },
    {
      id: 'nav:ecosystem-rules',
      category: 'Navigation',
      label: `Ecosystem ${arrowR} Rules & Instructions`,
      hint: 'Ecosystem',
      keywords: ['ecosystem', 'rules', 'instructions', 'claude.md', 'agents.md', 'cursorrules', 'copilot', 'memory', 'jump'],
      run: () => (act.jumpToEcosystem ? act.jumpToEcosystem('rule') : act.switchTab?.('ecosystem', 'rule')),
    },

    // ── Modals & Views ──
    {
      id: 'view:toggle-view-mode',
      category: 'Views',
      label: 'Toggle Simple / Full View',
      hint: 'V',
      keywords: ['view', 'mode', 'simple', 'full', 'preset', 'layout', 'chrome', 'toggle', 'inspector'],
      badge: effectiveUi.viewMode === 'full' ? 'Full' : 'Simple',
      badgeTone: 'muted',
      run: () => act.toggleViewMode?.(),
    },
    {
      id: 'view:settings',
      category: 'Views',
      label: 'Open Preferences',
      hint: 'P',
      keywords: ['preferences', 'settings', 'config', 'options', 'modal', 'comma', 'prefs', 'p'],
      run: () => act.openSettings?.(),
    },
    {
      id: 'view:inspect-details',
      category: 'Views',
      label: 'Inspect Selected Item Details',
      hint: 'Space',
      keywords: ['detail', 'details', 'inspect', 'inspector', 'popup', 'info', 'space', 'i'],
      run: () => act.openDetailPopup?.(),
    },
    {
      id: 'view:welcome',
      category: 'Views',
      label: "Show Welcome & What's New",
      hint: 'welcome',
      keywords: ['welcome', 'whats new', "what's new", 'changelog', 'onboarding', 'setup', 'release', 'notes'],
      run: () => act.openWelcome?.(),
    },
    {
      id: 'view:about',
      category: 'Views',
      label: 'About harness-mgr',
      hint: 'about',
      keywords: ['about', 'version', 'license', 'info', 'paths', 'system', 'runtime', 'homepage'],
      run: () => act.openAbout?.(),
    },
    {
      id: 'view:theme',
      category: 'Views',
      label: 'Open Theme Selector',
      hint: 't',
      keywords: ['theme', 'colors', 'palette', 'dark', 'light', 'appearance', 'skin', 'modal'],
      ...(currentThemeName ? { badge: currentThemeName, badgeTone: 'muted' } : {}),
      run: () => act.openTheme?.(),
    },
    {
      id: 'view:processes',
      category: 'Views',
      label: 'Open Live Processes & RAM',
      hint: 'M',
      keywords: ['processes', 'ram', 'memory', 'ps', 'live', 'activity', 'monitor', 'vmmem', 'modal', 'm'],
      ...(activeProcsCount > 0 ? { badge: `${activeProcsCount} active`, badgeTone: 'ok' } : {}),
      run: () => act.openProcesses?.(),
    },
    {
      id: 'view:notices',
      category: 'Views',
      label: 'Show Activity & Notices',
      hint: 'N',
      keywords: ['notices', 'activity', 'log', 'toast', 'toasts', 'history', 'errors', 'warnings', 'messages', 'n'],
      ...(Array.isArray(s.noticeHistory) && s.noticeHistory.length > 0
        ? { badge: String(s.noticeHistory.length), badgeTone: 'muted' }
        : {}),
      run: () => act.openNotices?.(),
    },
    {
      id: 'view:backups',
      category: 'Views',
      label: 'Backups & Restore',
      hint: 'backup',
      keywords: ['backup', 'backups', 'restore', 'snapshot', 'snapshots', 'rollback', 'recovery', 'undo', 'modal'],
      run: () => act.openBackups?.(),
    },
    {
      id: 'view:help',
      category: 'Views',
      label: 'Open Keyboard Help',
      hint: '?',
      keywords: ['help', 'shortcuts', 'keybindings', 'keys', 'cheatsheet', 'docs', 'modal'],
      run: () => act.openHelp?.(),
    },

    // ── Actions & Refreshes ──
    // Tiered refresh scopes (#266): the same four scopes as `hm refresh <id>|--local|--versions|--all`.
    {
      id: 'action:refresh-selected',
      category: 'Actions',
      label: 'Refresh: Selected Item',
      hint: 'r',
      keywords: ['refresh', 'reload', 'rescan', 'selected', 'item', 'targeted', 'single', 'probe', 'current'],
      run: () => act.refreshSelected?.(),
    },
    {
      id: 'action:refresh-local',
      category: 'Actions',
      label: 'Refresh: Local Host Only',
      hint: 'offline',
      keywords: ['refresh', 'reload', 'rescan', 'local', 'host', 'offline', 'scan', 'inventory', 'path', 'no network'],
      run: () => act.refreshLocal?.(),
    },
    {
      id: 'action:refresh-versions',
      category: 'Actions',
      label: 'Refresh: Upstream Versions Only',
      hint: 'online',
      keywords: ['refresh', 'sync', 'versions', 'upstream', 'latest', 'online', 'check', 'registry', 'updates'],
      run: () => act.refreshVersions?.(),
    },
    {
      id: 'action:refresh',
      category: 'Actions',
      label: 'Refresh: Everything (Bypass Caches)',
      hint: 'R',
      keywords: ['refresh', 'reload', 'rescan', 'sync', 'versions', 'online', 'check', 'scan', 'everything', 'all', 'full', 'hard', 'bypass', 'cache', 'fresh'],
      run: () => (act.refreshEverything ? act.refreshEverything() : act.refreshAll?.()),
    },
    {
      id: 'action:refresh-discover',
      category: 'Actions',
      label: 'Refresh Discover Catalog',
      hint: 'Discover',
      keywords: ['refresh', 'discover', 'catalog', 'registry', 'remote', 'stars', 'fetch', 'sync'],
      run: () => act.refreshDiscover?.(),
    },
    {
      id: 'action:self-update',
      category: 'Actions',
      label: selfUpdateVer ? `Self-update hm (v${selfUpdateVer})` : 'Self-update hm',
      hint: 'update',
      keywords: ['self-update', 'self', 'update', 'upgrade', 'hm', 'harness-mgr', 'harness-manager', 'release', 'version'],
      ...(selfUpdateVer ? { badge: `v${selfUpdateVer}`, badgeTone: 'warn' } : {}),
      run: () => act.selfUpdate?.(),
    },
    {
      id: 'action:run-all-doctors',
      category: 'Actions',
      label: 'Run All Native Doctors',
      hint: 'Doctor',
      keywords: ['doctor', 'doctors', 'native', 'run', 'all', 'diagnostics', 'health', 'check', 'audit'],
      run: () => act.runAllDoctors?.(),
    },
    {
      id: 'action:copy-doctor-report',
      category: 'Actions',
      label: 'Copy Redacted Doctor Report',
      hint: 'Doctor',
      keywords: ['copy', 'clipboard', 'redacted', 'doctor', 'report', 'diagnostics', 'share', 'bug', 'issue'],
      run: () => act.copyDoctorReport?.(),
    },
    {
      id: 'action:create-backup',
      category: 'Actions',
      label: 'Create Backup Checkpoint',
      hint: 'backup',
      keywords: ['backup', 'checkpoint', 'snapshot', 'create', 'save', 'config', 'skills', 'recovery'],
      run: () => act.createManualBackup?.(),
    },
    {
      id: 'action:report-bug',
      category: 'Actions',
      label: 'Report a Bug / Open GitHub Issue',
      hint: 'bug',
      keywords: ['bug', 'report', 'github', 'issue', 'feedback', 'crash', 'error', 'problem', 'gh'],
      ...(s.config?.bugReportEnabled === false ? { badge: 'disabled', badgeTone: 'muted' } : {}),
      run: () => act.openBugReport?.(),
    },
    {
      id: 'action:send-diagnostics',
      category: 'Actions',
      label: 'Send Full Diagnostics / Create GitHub Issue',
      hint: '! / Ctrl+B',
      keywords: ['diagnostics', 'bundle', 'send', 'bug', 'report', 'github', 'issue', 'doctor', 'guid', 'system'],
      ...(s.config?.bugReportEnabled === false ? { badge: 'disabled', badgeTone: 'muted' } : {}),
      run: () => act.sendFullDiagnostics?.(),
    },
    ...(s.remoteControl?.enabled
      ? [
          {
            id: 'action:remote-info',
            category: 'Actions',
            label: 'Remote Control Connection Info',
            hint: s.remoteControl.isLan ? 'LAN' : 'local',
            keywords: ['remote', 'control', 'debug', 'lan', 'http', 'ipc', 'guid', 'token', 'connect'],
            badge: s.remoteControl.isLan ? 'LAN' : s.remoteControl.readonly ? 'RO' : 'ON',
            badgeTone: s.remoteControl.isLan ? 'warn' : 'ok',
            run: () => act.openRemoteInfo?.(),
          },
        ]
      : []),
    {
      id: 'action:toggle-desktop-apps',
      category: 'Actions',
      label: 'Toggle Companion Desktop Apps',
      hint: 'Installed',
      keywords: ['desktop', 'apps', 'companion', 'gui', 'toggle', 'detect', 'show', 'hide'],
      ...(s.detectDesktopApps !== undefined
        ? { badge: s.detectDesktopApps ? 'ON' : 'OFF', badgeTone: s.detectDesktopApps ? 'ok' : 'muted' }
        : {}),
      run: () => act.toggleDesktopApps?.(),
    },
    {
      id: 'action:toggle-density',
      category: 'Actions',
      label: 'Toggle Row Density',
      hint: 'density',
      keywords: ['density', 'compact', 'comfortable', 'rows', 'spacing', 'toggle'],
      badge: effectiveUi.density === 'compact' ? 'Compact' : 'Comfortable',
      badgeTone: 'muted',
      run: () => act.toggleDensity?.(),
    },
    {
      id: 'action:toggle-reduced-motion',
      category: 'Actions',
      label: 'Toggle Reduced Motion',
      hint: 'motion',
      keywords: ['motion', 'reduced', 'animation', 'spinner', 'accessibility', 'a11y', 'toggle'],
      badge: effectiveUi.reducedMotion ? 'ON' : 'OFF',
      badgeTone: effectiveUi.reducedMotion ? 'ok' : 'muted',
      run: () => act.toggleReducedMotion?.(),
    },
    {
      id: 'action:cycle-icon-mode',
      category: 'Actions',
      label: 'Cycle Icon & Border Set',
      hint: 'n',
      keywords: ['icon', 'icons', 'border', 'borders', 'nerd', 'unicode', 'ascii', 'font', 'glyphs', 'cycle', 'mode'],
      ...(currentIconMode ? { badge: currentIconMode, badgeTone: 'muted' } : {}),
      run: () => act.cycleIconMode?.(),
    },
    {
      id: 'action:toggle-mouse',
      category: 'Actions',
      label: 'Toggle Mouse Support',
      hint: 'm',
      keywords: ['mouse', 'click', 'scroll', 'wheel', 'selection', 'toggle', 'capture'],
      ...(s.mouseEnabled !== undefined
        ? { badge: s.mouseEnabled ? 'ON' : 'OFF', badgeTone: s.mouseEnabled ? 'ok' : 'muted' }
        : {}),
      run: () => act.toggleMouse?.(),
    }
  );

  if (isWin) {
    items.push({
      id: 'action:stop-wsl',
      category: 'Actions',
      label: 'Stop WSL2 to Free RAM',
      hint: 'WSL',
      keywords: ['wsl', 'wsl2', 'stop', 'shutdown', 'vmmem', 'ram', 'memory', 'free', 'windows'],
      ...(s.processInfo?.wslVm?.running ? { badge: 'running', badgeTone: 'warn' } : {}),
      run: () => act.stopWsl?.(),
    });
  }

  return items;
}

function formatCategoryTag(category, compact) {
  const safe = sanitizeText(category || '');
  if (compact) {
    const short =
      safe === 'Navigation' ? 'Nav' : safe === 'Views' ? 'View' : safe === 'Actions' ? 'Act' : safe.slice(0, 4);
    if (safe === 'Navigation') return theme.accent2(short);
    if (safe === 'Views') return theme.info(short);
    return theme.subtle(short);
  }
  if (safe === 'Navigation') return theme.accent2(safe);
  if (safe === 'Views') return theme.info(safe);
  return theme.subtle(safe);
}

function formatItemHint(hint) {
  const safe = sanitizeText(hint || '');
  if (!safe) return '';
  // Single-key shortcuts get keyCap styling; contextual tags get subtle brackets
  if (safe.length <= 2) {
    return `${theme.keyCap(safe)} `;
  }
  return `${theme.muted(`[${safe}]`)} `;
}

function formatItemBadge(item) {
  const safe = sanitizeText(item.badge || '');
  if (!safe) return '';
  if (item.badgeTone === 'warn') {
    return theme.chip(safe, (s) => c.bold(theme.warn(s)));
  }
  if (item.badgeTone === 'ok') {
    return theme.ok(`[${safe}]`);
  }
  return theme.muted(`[${safe}]`);
}

function formatSearchBar(query, innerW) {
  const g = getUiGlyphs();
  const safeQuery = sanitizeText(query);
  const prompt = ` ${theme.accent(':')} `;
  const promptW = visibleLength(prompt);
  const cursor = theme.accent(g.cursor);
  const cursorW = visibleLength(cursor);
  const avail = Math.max(4, innerW - promptW - cursorW - 1);

  if (!safeQuery) {
    const placeholder = theme.muted(` Type a command, tab, or action${g.ellipsis}`);
    return truncateVisible(prompt + cursor + placeholder, innerW);
  }

  let shown = safeQuery;
  if (visibleLength(shown) > avail) {
    // Keep the tail visible so the active cursor stays on screen
    const chars = Array.from(shown);
    let tail = '';
    for (let i = chars.length - 1; i >= 0; i--) {
      const next = chars[i] + tail;
      if (visibleLength(g.ellipsis + next) > avail) break;
      tail = next;
    }
    shown = g.ellipsis + tail;
  }

  return truncateVisible(prompt + c.bold(theme.text(shown)) + cursor, innerW);
}

export function getCommandPaletteMaxVisible(totalH = 24) {
  const safeH = Math.max(6, Math.floor(Number(totalH) || 24));
  const compactChrome = safeH < 8;
  const chromeRows = compactChrome ? 5 : 6; // borders(2) + search(1) + topRule(1) + footer(1) [+ bottomRule(1)]
  const maxListBudget = Math.max(1, safeH - chromeRows);
  return Math.min(14, maxListBudget);
}

/**
 * Pure renderer for the Command Palette overlay modal.
 * Strictly bounded to totalW × totalH and NO_COLOR-safe.
 * Returns { lines, filtered, scrollStart, visibleCount, listStartOffset }.
 */
export function buildCommandPaletteModal(pm, items, totalW, totalH) {
  const safeW = Math.max(6, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(6, Math.floor(Number(totalH) || 24));
  const preferredW = safeW <= 48 ? safeW : Math.min(84, Math.max(54, safeW - 8));
  const boxW = Math.min(safeW, preferredW);
  const innerW = Math.max(4, boxW - 2);
  const g = getUiGlyphs();

  const allItems = Array.isArray(items) ? items : [];
  const query = typeof pm?.query === 'string' ? pm.query : '';
  const filtered = filterPaletteItems(allItems, query);

  const compactChrome = safeH < 8;
  const chromeRows = compactChrome ? 5 : 6; // borders(2) + search(1) + topRule(1) + footer(1) [+ bottomRule(1)]
  const maxListBudget = Math.max(1, safeH - chromeRows);
  const maxVisible = getCommandPaletteMaxVisible(safeH);

  const sel = filtered.length > 0 ? Math.max(0, Math.min(pm?.selected || 0, filtered.length - 1)) : 0;
  let scrollStart = Math.max(
    0,
    Math.min(pm?.scrollStart || 0, Math.max(0, filtered.length - maxVisible))
  );
  if (filtered.length > 0) {
    if (sel < scrollStart) scrollStart = sel;
    if (sel >= scrollStart + maxVisible) scrollStart = sel - maxVisible + 1;
  } else {
    scrollStart = 0;
  }

  const visible = filtered.slice(scrollStart, scrollStart + maxVisible);
  const ruleLine = ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2)));

  const content = [formatSearchBar(query, innerW), ruleLine];

  if (filtered.length === 0) {
    const safeQ = sanitizeText(query);
    const emptyMsg = safeQ
      ? `   No commands matching "${truncateVisible(safeQ, Math.max(6, innerW - 28))}"`
      : '   No commands available.';
    content.push(truncateVisible(theme.muted(emptyMsg), innerW));
    if (maxListBudget >= 2) {
      content.push(
        truncateVisible(theme.subtle('   Try another keyword, press Backspace, or Ctrl+U to clear.'), innerW)
      );
    }
  } else {
    const compactCat = innerW < 54;
    const catW = compactCat ? 6 : 12;

    for (let i = 0; i < visible.length; i++) {
      const idx = scrollStart + i;
      const item = visible[i];
      const isSel = idx === sel;
      const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
      const catCell = padRight(formatCategoryTag(item.category, compactCat), catW);
      const hintStr = formatItemHint(item.hint);
      const hintW = visibleLength(hintStr);
      const badgeStr = formatItemBadge(item);
      const badgeW = badgeStr ? visibleLength(badgeStr) + 1 : 0;

      const leftFixedW = visibleLength(prefix) + catW;
      const labelSpace = Math.max(6, innerW - leftFixedW - hintW);
      const rawLabel = sanitizeText(item.label || '');
      const safeLabel = g.isAscii
        ? rawLabel.replaceAll('→', '->').replaceAll('←', '<-').replaceAll('·', '|').replaceAll('—', '-').replaceAll('…', '...')
        : rawLabel;
      const trimmedQuery = query.trim();
      const baseStyle = isSel ? (s) => c.bold(theme.text(s)) : (s) => theme.text(s);
      const formatLabel = (trimmedLabel) => {
        if (!trimmedQuery) return baseStyle(trimmedLabel);
        const positions = fuzzyMatchPositions(trimmedQuery, trimmedLabel);
        return highlightMatchedText(trimmedLabel, positions, { baseStyle });
      };

      let bodyStr;
      if (badgeStr && labelSpace > badgeW + 6) {
        const trimmedLabel = stripAnsi(truncateVisible(safeLabel, labelSpace - badgeW - 1));
        bodyStr = `${formatLabel(trimmedLabel)} ${badgeStr}`;
      } else {
        const trimmedLabel = stripAnsi(truncateVisible(safeLabel, Math.max(4, labelSpace - 1)));
        bodyStr = formatLabel(trimmedLabel);
      }

      const leftPart = padRight(prefix + catCell + bodyStr, Math.max(0, innerW - hintW));
      const row = hintStr ? leftPart + hintStr : leftPart;
      content.push(isSel ? paintSelectedRow(row, innerW) : truncateVisible(row, innerW));
    }
  }

  if (!compactChrome) {
    content.push(ruleLine);
  }
  const scrollHint =
    filtered.length > maxVisible ? `  ${theme.muted(`${scrollStart + 1}-${scrollStart + visible.length}/${filtered.length}`)}` : '';
  const footerCandidates = [
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('move')}  ` +
      `${theme.keyCap('Enter')} ${c.bold(theme.ok('Run'))}  ` +
      `${theme.keyCap('Ctrl+U')} ${theme.subtle('clear')}  ` +
      `${theme.keyCap('Esc')} ${theme.subtle('close')}${scrollHint}`,
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('move')}  ` +
      `${theme.keyCap('Enter')} ${c.bold(theme.ok('Run'))}  ` +
      `${theme.keyCap('Esc')} ${theme.subtle('close')}${scrollHint}`,
    ` ${theme.keyCap(g.arrowsUD)} ${theme.keyCap('Enter')} ${c.bold(theme.ok('Run'))} ${theme.keyCap('Esc')} ${theme.subtle('close')}`,
  ];
  const footerLine =
    footerCandidates.find((cand) => visibleLength(cand) <= innerW) ||
    footerCandidates[footerCandidates.length - 1];
  content.push(truncateVisible(footerLine, innerW));

  const countText = `${filtered.length} / ${allItems.length}`;
  const rightTitle = filtered.length === 0 ? theme.warn(countText) : theme.muted(countText);

  const lines = renderBox({
    title: c.bold(theme.accent('Command Palette')),
    rightTitle,
    width: boxW,
    height: Math.min(safeH, content.length + 2),
    content,
    focused: true,
    scrollbar: { offset: scrollStart, visible: maxVisible, total: filtered.length },
  });

  return {
    lines,
    filtered,
    scrollStart,
    visibleCount: visible.length,
    listStartOffset: 3, // line 0: top border, line 1: search input, line 2: divider, line 3: first item
  };
}

function moveSelection(pm, listLength, nextIdx, maxVisible = 14) {
  if (listLength <= 0) {
    pm.selected = 0;
    pm.scrollStart = 0;
    return;
  }
  const sel = Math.max(0, Math.min(nextIdx, listLength - 1));
  pm.selected = sel;
  const cap = Math.max(1, Math.min(listLength, Math.floor(Number(maxVisible) || 14)));
  let start = Math.max(0, Math.min(pm.scrollStart || 0, Math.max(0, listLength - cap)));
  if (sel < start) start = sel;
  if (sel >= start + cap) start = sel - cap + 1;
  pm.scrollStart = Math.max(0, Math.min(start, Math.max(0, listLength - cap)));
}

export function scrollCommandPalette(pm, listLength, delta, opts = {}) {
  if (!pm) return;
  const maxVisible = Number.isFinite(opts?.maxVisible)
    ? opts.maxVisible
    : getCommandPaletteMaxVisible(opts?.totalH);
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  moveSelection(pm, listLength, (pm.selected || 0) + step, maxVisible);
}

/**
 * Handle keypress events inside the Command Palette modal.
 * Strictly enforces tui-design text-field rules: printable characters (including q, j, k, /, :)
 * ALWAYS edit pm.query and NEVER trigger global shortcuts.
 */
export function handleCommandPaletteKey(pm, filtered, str, key, callbacks = {}) {
  const list = Array.isArray(filtered) ? filtered : [];
  const k = key || {};
  const cb = callbacks || {};
  const pageSize = Math.max(1, Number(cb.pageSize) || 6);
  const maxVisible = Number.isFinite(cb.maxVisible)
    ? cb.maxVisible
    : getCommandPaletteMaxVisible(cb.totalH);

  // Close cleanly on Esc
  if (k.name === 'escape' || str === '\x1b') {
    cb.onClose?.();
    return { handled: true, action: 'close' };
  }

  // Execute selected item and close on Enter
  if (isEnterKey(k, str)) {
    if (list.length === 0) {
      return { handled: true, action: 'noop' };
    }
    const idx = Math.max(0, Math.min(pm.selected || 0, list.length - 1));
    const item = list[idx];
    cb.onClose?.();
    const result = typeof item?.run === 'function' ? item.run() : undefined;
    cb.onExecute?.(item, result);
    return { handled: true, action: 'execute', item, result };
  }

  // Navigation: ↑ / Ctrl+P
  if (isUpKey(k) || (k.ctrl && k.name === 'p')) {
    moveSelection(pm, list.length, (pm.selected || 0) - 1, maxVisible);
    cb.onRender?.();
    return { handled: true, action: 'navigate', selected: pm.selected };
  }

  // Navigation: ↓ / Ctrl+N
  if (isDownKey(k) || (k.ctrl && k.name === 'n')) {
    moveSelection(pm, list.length, (pm.selected || 0) + 1, maxVisible);
    cb.onRender?.();
    return { handled: true, action: 'navigate', selected: pm.selected };
  }

  // Navigation: PageUp / PageDown / Home / End
  if (k.name === 'pageup') {
    moveSelection(pm, list.length, (pm.selected || 0) - pageSize, maxVisible);
    cb.onRender?.();
    return { handled: true, action: 'navigate', selected: pm.selected };
  }
  if (k.name === 'pagedown') {
    moveSelection(pm, list.length, (pm.selected || 0) + pageSize, maxVisible);
    cb.onRender?.();
    return { handled: true, action: 'navigate', selected: pm.selected };
  }
  if (k.name === 'home') {
    moveSelection(pm, list.length, 0, maxVisible);
    cb.onRender?.();
    return { handled: true, action: 'navigate', selected: pm.selected };
  }
  if (k.name === 'end') {
    moveSelection(pm, list.length, Math.max(0, list.length - 1), maxVisible);
    cb.onRender?.();
    return { handled: true, action: 'navigate', selected: pm.selected };
  }

  // Clear query on Ctrl+U
  if (k.ctrl && k.name === 'u') {
    pm.query = '';
    pm.selected = 0;
    pm.scrollStart = 0;
    cb.onRender?.();
    return { handled: true, action: 'clear', query: '' };
  }

  // Delete last character on Backspace
  if (k.name === 'backspace' || str === '\x7f' || str === '\b') {
    const cur = typeof pm.query === 'string' ? pm.query : '';
    if (cur.length > 0) {
      const cps = Array.from(cur);
      cps.pop();
      pm.query = cps.join('');
    }
    pm.selected = 0;
    pm.scrollStart = 0;
    cb.onRender?.();
    return { handled: true, action: 'edit', query: pm.query };
  }

  // Printable text input (including q, j, k, /, :, space, digits, unicode) ALWAYS edits query
  if (typeof str === 'string' && str.length > 0 && !k.ctrl && !k.meta && !CTRL_CHAR_RE.test(str)) {
    pm.query = `${typeof pm.query === 'string' ? pm.query : ''}${str}`;
    pm.selected = 0;
    pm.scrollStart = 0;
    cb.onRender?.();
    return { handled: true, action: 'edit', query: pm.query };
  }

  // Consume all other keys while modal is open so global shortcuts never leak through
  return { handled: true, action: 'noop' };
}

/**
 * Handle bracketed paste into the Command Palette search input.
 * Sanitizes control codes and collapses newlines/tabs into spaces so pasted newlines never submit commands.
 */
export function handleCommandPalettePaste(pm, pastedText) {
  if (!pm || typeof pastedText !== 'string') return false;
  const clean = sanitizeText(pastedText.replace(/[\r\n\t]+/g, ' '));
  if (!clean) return false;
  const cur = typeof pm.query === 'string' ? pm.query : '';
  const combined = cur + clean;
  pm.query = combined.length > MAX_PASTE_QUERY_LEN ? Array.from(combined).slice(0, MAX_PASTE_QUERY_LEN).join('') : combined;
  pm.selected = 0;
  pm.scrollStart = 0;
  return true;
}

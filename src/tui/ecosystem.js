// Modular 3-pane Ecosystem stack explorer (Issue #1)
// 100% pure rendering & data transforms — zero filesystem or network I/O.

import path from 'node:path';
import { memoDerived } from './derived.js';
import {
  c,
  theme,
  BOX,
  getSpinnerFrame,
  padRight,
  createTableRowFormatter,
  truncateVisible,
  visibleLength,
  paintSelectedRow,
  wrapText,
  renderBox,
  sanitizeText,
  icons,
  getIconMode,
  asciiVerbatim,
  getUiGlyphs,
} from '../ansi.js';
import { formatBytes } from '../updater.js';
import {
  buildShellProfileRows,
  renderShellStatus,
  renderShellBadge,
  renderShellInspector,
  buildShellActionMenuEntries,
} from './shell-profiles.js';
import { buildDetailPopupFooter } from './modals.js';
import { fitActionHints } from './hints.js';
import { groupMcpServers, normalizeTransport } from '../ecosystem/mcp.js';
import {
  classifySkillLocations,
  formatSkillLocationBreakdown,
  getRemovableSkillDuplicateCopies,
} from '../ecosystem/shared.js';

export const ECOSYSTEM_SECTIONS = [
  { id: 'all', label: 'All' },
  { id: 'issues', label: 'Issues' },
  { id: 'mcp', label: 'MCP Servers' },
  { id: 'skill', label: 'Skills' },
  { id: 'lsp', label: 'LSP' },
  { id: 'config', label: 'Configs & Auth' },
  { id: 'rule', label: 'Rules & Instructions' },
  { id: 'hook', label: 'Hooks & Plugins', short: 'Hooks' },
  { id: 'shell', label: 'Shell Profiles', short: 'Shell' },
  { id: 'statusline', label: 'Statuslines', short: 'Status' },
];

export const ECOSYSTEM_SORTS = [
  { id: 'type', label: 'Type' },
  { id: 'name', label: 'Name' },
  { id: 'source', label: 'Source' },
  { id: 'status', label: 'Status' },
];

const HARNESS_ORDER = [
  'claude',
  'claude-desktop',
  'codex',
  'opencode',
  'gemini',
  'agy',
  'hermes',
  'cursor',
  'copilot',
  'windsurf',
  'cline',
  'pi',
  'grok',
  'herdr',
  'agents',
];

const HARNESS_LABELS = {
  claude: 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  codex: 'Codex',
  opencode: 'OpenCode',
  gemini: 'Gemini CLI',
  agy: 'Antigravity',
  hermes: 'Hermes',
  cursor: 'Cursor',
  copilot: 'GitHub Copilot',
  windsurf: 'Windsurf',
  cline: 'Cline',
  pi: 'Pi',
  grok: 'Grok',
  herdr: 'Herdr',
  agents: 'Shared Agents',
};

const HARNESS_SHORT = {
  claude: 'claude',
  'claude-desktop': 'c-desk',
  codex: 'codex',
  opencode: 'opencode',
  gemini: 'gemini',
  agy: 'agy',
  hermes: 'hermes',
  cursor: 'cursor',
  copilot: 'copilot',
  windsurf: 'windsurf',
  cline: 'cline',
  pi: 'pi',
  grok: 'grok',
  herdr: 'herdr',
  agents: 'shared',
};

const SOURCE_TO_HARNESS_ID = {
  'claude code': 'claude',
  claude: 'claude',
  'claude desktop': 'claude-desktop',
  'claude-desktop': 'claude-desktop',
  'codex cli': 'codex',
  'openai codex': 'codex',
  'openai codex cli': 'codex',
  codex: 'codex',
  opencode: 'opencode',
  'gemini cli': 'gemini',
  gemini: 'gemini',
  antigravity: 'agy',
  'antigravity cli': 'agy',
  agy: 'agy',
  'hermes agent': 'hermes',
  hermes: 'hermes',
  cursor: 'cursor',
  'cursor ide': 'cursor',
  'cursor-ide': 'cursor',
  copilot: 'copilot',
  'github copilot': 'copilot',
  windsurf: 'windsurf',
  cline: 'cline',
  'pi coding agent': 'pi',
  pi: 'pi',
  'grok build': 'grok',
  grok: 'grok',
  herdr: 'herdr',
  'shared agents': 'agents',
  agents: 'agents',
};

function normalizeHarnessId(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const key = raw.trim().toLowerCase();
  return SOURCE_TO_HARNESS_ID[key] || key.replace(/\s+/g, '-');
}

function formatHarnessLabel(id) {
  if (!id || id === 'all') return 'All Tools';
  return HARNESS_LABELS[id] || sanitizeText(id);
}

function formatHarnessShort(id) {
  if (!id) return '—';
  return HARNESS_SHORT[id] || sanitizeText(id);
}

function inferSkillHarnessIds(scopes = []) {
  const ids = [];
  const add = (id) => {
    if (id && !ids.includes(id)) ids.push(id);
  };
  for (const sc of Array.isArray(scopes) ? scopes : []) {
    const low = String(sc || '').toLowerCase();
    if (low.includes('claude')) add('claude');
    else if (low.includes('antigravity') || low.includes('agy')) add('agy');
    else if (low.includes('hermes')) add('hermes');
    else if (low.includes('codex')) add('codex');
    else if (low.includes('opencode')) add('opencode');
    else if (low.includes('gemini')) add('gemini');
    else if (low.includes('cursor')) add('cursor');
    else if (low.includes('universal') || low.includes('.agents')) add('agents');
  }
  return ids;
}

function compactScopeName(scope) {
  const s = sanitizeText(scope);
  if (!s) return '—';
  const paren = s.indexOf('(');
  return (paren > 0 ? s.slice(0, paren) : s).trim() || s;
}

/**
 * Compact, comma-joined skill scope label. Scopes such as `Workspace (.agents)` and `Workspace (.claude)`
 * shorten to the same name, so repeats are dropped (first occurrence keeps its position) (#365).
 */
export function formatCompactScopes(scopes, fallback = 'Universal') {
  const seen = new Set();
  const labels = [];
  for (const scope of Array.isArray(scopes) ? scopes : []) {
    const label = compactScopeName(scope);
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    labels.push(label);
  }
  return labels.join(', ') || fallback;
}

export function formatSkillVersionTag(raw) {
  if (typeof raw !== 'string') return '';
  const clean = sanitizeText(raw).trim().slice(0, 64);
  if (!clean) return '';
  return /^\d/.test(clean) ? `v${clean}` : clean;
}

function formatSkillVersion(sk) {
  const raw = sk?.version || sk?.installedVersion || null;
  return formatSkillVersionTag(raw);
}

function formatLspVersion(l) {
  const raw = l?.version || null;
  return formatSkillVersionTag(raw);
}

export function resolveSkillDuplicateStatus(itemOrEntry, hasMultiCopies = false) {
  const entry = itemOrEntry?.skill || itemOrEntry?.rule || itemOrEntry || {};
  const explicit = itemOrEntry?.duplicateStatus || entry?.duplicateStatus || null;
  if (
    explicit === 'override' ||
    explicit === 'identical' ||
    explicit === 'unverified' ||
    explicit === 'unique'
  ) {
    return explicit;
  }
  if (entry?.isOverride || itemOrEntry?.isOverride) return 'override';
  if (
    entry?.isIdenticalDuplicate ||
    entry?.isDuplicate ||
    itemOrEntry?.isIdenticalDuplicate ||
    itemOrEntry?.isDuplicate
  ) {
    return 'identical';
  }
  const explicitPhysCount =
    typeof entry?.physicalCopyCount === 'number'
      ? entry.physicalCopyCount
      : typeof itemOrEntry?.physicalCopyCount === 'number'
        ? itemOrEntry.physicalCopyCount
        : null;
  if (explicitPhysCount !== null && explicitPhysCount <= 1) {
    return 'unique';
  }
  const rawCopyHashes =
    Array.isArray(entry?.copyHashes) && entry.copyHashes.length > 1
      ? entry.copyHashes
      : Array.isArray(itemOrEntry?.copyHashes) && itemOrEntry.copyHashes.length > 1
        ? itemOrEntry.copyHashes
        : null;
  const copyHashes = rawCopyHashes ? rawCopyHashes.filter((c) => !c?.isDanglingSymlink) : null;
  if (copyHashes && copyHashes.length > 1) {
    const distinctHashes = new Set();
    for (const h of copyHashes) {
      if (typeof h?.hash === 'string' && h.hash.trim()) {
        distinctHashes.add(h.hash.trim());
      }
    }
    if (distinctHashes.size > 1) return 'override';
  }
  const multi =
    Boolean(hasMultiCopies) ||
    (Array.isArray(entry?.paths) && entry.paths.length > 1 && explicitPhysCount === null) ||
    (Array.isArray(itemOrEntry?.paths) && itemOrEntry.paths.length > 1 && explicitPhysCount === null) ||
    (Array.isArray(entry?.scopes) && entry.scopes.length > 1 && explicitPhysCount === null) ||
    (Array.isArray(itemOrEntry?.scopes) && itemOrEntry.scopes.length > 1 && explicitPhysCount === null) ||
    Boolean(copyHashes && copyHashes.length > 1);
  if (multi) return 'identical';
  return 'unique';
}

function formatShortDate(modifiedAt, mtimeMs) {
  if (typeof modifiedAt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(modifiedAt)) {
    return modifiedAt.slice(0, 10);
  }
  if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
    try {
      return new Date(mtimeMs).toISOString().slice(0, 10);
    } catch {
      return '—';
    }
  }
  return '—';
}

function formatDateTime(modifiedAt, mtimeMs) {
  if (typeof modifiedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(modifiedAt)) {
    return modifiedAt.slice(0, 16).replace('T', ' ');
  }
  if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
    try {
      return new Date(mtimeMs).toISOString().slice(0, 16).replace('T', ' ');
    } catch {
      return '—';
    }
  }
  return '—';
}

function getInstalledHarnessIdSet(state) {
  const set = new Set();
  for (const h of state?.harnesses || []) {
    if (h && h.installed !== false && h.id) {
      const norm = normalizeHarnessId(h.id);
      if (norm) set.add(norm);
    }
  }
  for (const d of state?.desktopInfo?.installed || state?.desktopApps || []) {
    if (d && d.installed !== false && d.id) {
      const norm = normalizeHarnessId(d.id);
      if (norm) set.add(norm);
    }
  }
  return set;
}

function isMcpEntryDisabled(entry) {
  return Boolean(entry && (entry.disabled === true || entry.enabled === false || entry.status === 'disabled'));
}

/**
 * Returns ordered list of harnesses available for the `[b]` harness pivot filter:
 * `['all', ...detectedHarnessIds]`.
 */
export function getEcosystemHarnesses(state) {
  const eco = state?.ecosystem || {};
  const detected = new Set();
  const installedSet = getInstalledHarnessIdSet(state);

  const add = (raw) => {
    const id = normalizeHarnessId(raw);
    if (id && id !== 'unknown') detected.add(id);
  };

  for (const cfg of eco.configs || []) {
    if (cfg?.id && (cfg.configured || installedSet.has(normalizeHarnessId(cfg.id)))) {
      add(cfg.id);
    }
  }
  for (const s of eco.mcpServers || []) {
    add(s?.harnessId || s?.source);
  }
  for (const g of eco.mcpGroups || []) {
    for (const h of g?.harnesses || []) add(h);
    for (const h of g?.missingHarnesses || []) add(h);
  }
  for (const sk of eco.skills || []) {
    for (const h of inferSkillHarnessIds(sk?.scopes)) add(h);
  }
  for (const l of eco.lsps || []) {
    for (const src of l?.configuredIn || []) add(src);
  }
  for (const r of eco.rules || []) {
    add(r?.harnessId);
    if (typeof r?.harness === 'string' && r.harness.toLowerCase().includes('antigravity')) {
      add('agy');
    }
  }
  for (const h of eco.hooks || []) {
    add(h?.harness);
  }

  const ordered = [];
  for (const id of HARNESS_ORDER) {
    if (detected.has(id)) {
      ordered.push(id);
      detected.delete(id);
    }
  }
  const rest = [...detected].sort((a, b) => a.localeCompare(b));
  return ['all', ...ordered, ...rest];
}

function buildBaseEcosystemRows(state) {
  return memoDerived('ecosystemBaseRows', state, [], () => computeBaseEcosystemRows(state));
}

function computeBaseEcosystemRows(state) {
  const eco = state?.ecosystem || {};
  const groupedMcp = Boolean(state?.ecosystemGroupedMcp);
  const hideUnconfigured = Boolean(state?.ecosystemHideUnconfigured);
  const pivot = state?.ecosystemHarnessPivot && state.ecosystemHarnessPivot !== 'all'
    ? normalizeHarnessId(state.ecosystemHarnessPivot)
    : null;
  const installedSet = getInstalledHarnessIdSet(state);

  const rows = [];

  // 1. MCP Servers (grouped sync matrix or flat individual rows)
  if (groupedMcp) {
    const groups = Array.isArray(eco.mcpGroups)
      ? eco.mcpGroups
      : Array.isArray(eco.mcpServers)
        ? groupMcpServers(eco.mcpServers)
        : [];
    for (const g of groups) {
      const harnesses = Array.isArray(g.harnesses) ? g.harnesses.map(normalizeHarnessId).filter(Boolean) : [];
      const missing = Array.isArray(g.missingHarnesses)
        ? g.missingHarnesses.map(normalizeHarnessId).filter(Boolean)
        : [];
      const entries = Array.isArray(g.entries) ? g.entries : [];
      const isDisabled = g.status === 'disabled' || (g.status == null && entries.length > 0 && entries.every(isMcpEntryDisabled));
      const brokenCount = isDisabled
        ? 0
        : Number.isFinite(g.brokenCount)
          ? g.brokenCount
          : entries.filter(
              (e) =>
                !isMcpEntryDisabled(e) &&
                (e?.broken || e?.commandMissing || e?.urlMissing || e?.status === 'broken')
            ).length;
      const transportMismatch = isDisabled
        ? false
        : typeof g.transportMismatch === 'boolean'
          ? g.transportMismatch
          : entries.length > 0
            ? new Set(
                entries
                  .filter((e) => !isMcpEntryDisabled(e))
                  .map((e) => normalizeTransport(e?.transport))
              ).size > 1
            : Array.isArray(g.transports) && new Set(g.transports.map((t) => normalizeTransport(t))).size > 1;
      const hasIssue =
        !isDisabled &&
        Boolean(g.hasIssues || brokenCount > 0 || transportMismatch || g.status === 'broken' || g.status === 'mismatch');
      const issueReason = brokenCount > 0
        ? `${brokenCount} broken`
        : transportMismatch
          ? 'transport mismatch'
          : hasIssue
            ? 'status mismatch'
            : null;
      const totalTools = harnesses.length + missing.length;
      const coverage = totalTools > 0 ? `${harnesses.length}/${totalTools} tools` : `${harnesses.length} tool(s)`;
      rows.push({
        key: `mcp-group:${g.canonicalName || g.displayName || 'unknown'}`,
        kind: 'mcp-group',
        name: g.displayName || g.canonicalName || 'unknown',
        harnessId: harnesses.length === 1 ? harnesses[0] : harnesses[0] || null,
        harnessIds: harnesses,
        hasIssue,
        issueReason,
        isDisabled,
        transportMismatch,
        statusRank: brokenCount > 0 ? 0 : hasIssue ? 1 : isDisabled ? 4 : 3,
        path: entries[0]?.configPath || null,
        isAuth: false,
        source: harnesses.length > 0 ? harnesses.map(formatHarnessShort).join(', ') : 'none',
        subtitle: `${g.transport || 'stdio'} · ${coverage}`,
        detail: isDisabled ? 'disabled' : issueReason || (missing.length > 0 ? `missing in ${missing.length}` : 'synced'),
        mcpGroup: g,
      });
    }
  } else {
    for (const s of eco.mcpServers || []) {
      const hId = normalizeHarnessId(s.harnessId || s.source) || 'unknown';
      const isDisabled = isMcpEntryDisabled(s);
      const hasIssue = !isDisabled && Boolean(s.broken || s.commandMissing || s.urlMissing || s.status === 'broken');
      const issueReason = !hasIssue
        ? null
        : s.urlMissing
          ? 'missing URL'
          : s.malformedCommand
            ? 'invalid command'
            : 'missing cmd';
      const projPart = typeof s.projectPath === 'string' ? s.projectPath : '';
      rows.push({
        key: `mcp:${hId}:${s.name || 'unknown'}:${s.configPath || ''}:${projPart}`,
        kind: 'mcp',
        name: s.name || 'unknown',
        harnessId: hId,
        harnessIds: hId !== 'unknown' ? [hId] : [],
        hasIssue,
        issueReason,
        isDisabled,
        statusRank: hasIssue ? 0 : isDisabled ? 4 : 3,
        path: s.configPath || null,
        isAuth: false,
        source: s.source || formatHarnessLabel(hId),
        subtitle: s.transport || 'stdio',
        detail: s.target || s.command || s.url || '—',
        mcp: s,
      });
    }
  }

  // 2. Skills
  for (const sk of eco.skills || []) {
    const scopes = Array.isArray(sk.scopes) ? sk.scopes : [];
    const paths = Array.isArray(sk.paths) && sk.paths.length > 0 ? sk.paths : sk.path ? [sk.path] : [];
    const hIds = inferSkillHarnessIds(scopes);
    const locInfo = classifySkillLocations(sk);
    const hasDangling = Boolean(sk.hasDanglingSymlink || locInfo.danglingCount > 0);
    const hasMultiCopies = locInfo.physicalCopyCount > 1;
    const dupStatus = resolveSkillDuplicateStatus(sk, hasMultiCopies);
    const isIdenticalDup = dupStatus === 'identical';
    const isOverride = dupStatus === 'override';
    const compactScopes = formatCompactScopes(scopes);
    const versionLabel = formatSkillVersion(sk);
    const hasIssue = isIdenticalDup || hasDangling;
    const issueReason = hasDangling
      ? `broken symlink (${locInfo.danglingCount})`
      : isIdenticalDup
        ? 'dup (identical)'
        : null;
    rows.push({
      key: `skill:${sk.id || sk.name}`,
      kind: 'skill',
      name: sk.name || sk.id || 'unknown',
      harnessId: hIds[0] || 'agents',
      harnessIds: hIds.length ? hIds : ['agents'],
      hasIssue,
      issueReason,
      hasDanglingSymlink: hasDangling,
      danglingCount: locInfo.danglingCount,
      symlinkCount: locInfo.symlinkCount,
      physicalCopyCount: locInfo.physicalCopyCount,
      duplicateStatus: dupStatus,
      versionLabel,
      statusRank: hasDangling ? 0 : isIdenticalDup ? 1 : isOverride ? 2 : 3,
      path: sk.path || paths[0] || null,
      isAuth: false,
      source: compactScopes,
      subtitle: versionLabel ? `${versionLabel} · ${compactScopes}` : compactScopes,
      detail: sk.description || '',
      skill: sk,
    });
  }

  // 3. Language Servers (LSPs)
  for (const l of eco.lsps || []) {
    const isBroken = Boolean(l.broken || l.status === 'broken' || l.status === 'missing');
    const isWsRel = Boolean(l.workspaceRelative || l.status === 'workspace-relative');
    const isOffPath = !isBroken && !isWsRel && !l.inPath;
    const hasIssue = isBroken || isOffPath;
    const issueReason = isBroken ? 'missing bin' : isOffPath ? 'off PATH' : null;
    const configuredIds = (l.configuredIn || []).map(normalizeHarnessId).filter(Boolean);
    const srcLabel = configuredIds.length
      ? (l.configuredIn || []).join(', ')
      : l.language || 'LSP';
    const versionLabel = formatLspVersion(l);
    rows.push({
      key: `lsp:${l.id || l.command || l.name}`,
      kind: 'lsp',
      name: l.name || l.command || 'LSP',
      harnessId: configuredIds[0] || null,
      harnessIds: configuredIds,
      hasIssue,
      issueReason,
      versionLabel,
      statusRank: isBroken ? 0 : isOffPath ? 1 : isWsRel ? 2 : 3,
      path: l.path || l.configPath || null,
      isAuth: false,
      source: srcLabel,
      subtitle: versionLabel ? `${versionLabel} · ${l.language || 'LSP'}` : l.language || 'LSP',
      detail: l.source || (isBroken ? 'missing binary' : l.inPath ? 'on PATH' : 'off PATH'),
      lsp: l,
    });
  }

  // 4. Harness Configs & Auth
  for (const cfg of eco.configs || []) {
    const hId = normalizeHarnessId(cfg.id) || cfg.id || 'unknown';
    const configFiles = Array.isArray(cfg.configFiles) ? cfg.configFiles : [];
    const hasNonAuthSpec = configFiles.some((f) => !f.isAuth);
    const hasConfig = Boolean(cfg.hasConfig ?? configFiles.some((f) => !f.isAuth && f.exists));
    const hasAuth = Boolean(cfg.hasAuth ?? configFiles.some((f) => f.isAuth && f.exists));
    const configured = Boolean(cfg.configured ?? (hasConfig || hasAuth));
    const isInstalled = installedSet.has(hId);

    if (hideUnconfigured && !configured) continue;

    let hasIssue = Boolean(cfg.hasIssue || cfg.issue || cfg.missingConfig);
    let issueReason = typeof cfg.issue === 'string' ? cfg.issue : null;
    if (!hasIssue) {
      if (hasAuth && hasNonAuthSpec && !hasConfig) {
        hasIssue = true;
        issueReason = 'missing cfg';
      } else if (isInstalled && !configured) {
        hasIssue = true;
        issueReason = 'not configured';
      } else if (isInstalled && hasNonAuthSpec && !hasConfig) {
        hasIssue = true;
        issueReason = 'missing cfg';
      }
    } else if (!issueReason) {
      issueReason = 'config issue';
    }

    const existingFiles = configFiles.filter((f) => f.exists);
    const fileCount = existingFiles.length || (Array.isArray(cfg.files) ? cfg.files.length : 0);

    rows.push({
      key: `cfg:${cfg.id}`,
      kind: 'config',
      name: cfg.name || formatHarnessLabel(hId),
      harnessId: hId,
      harnessIds: [hId],
      hasIssue,
      issueReason,
      statusRank: hasIssue ? 1 : configured ? 3 : 4,
      path: cfg.primaryPath || (Array.isArray(cfg.files) ? cfg.files[0] : null) || null,
      isAuth: Boolean(cfg.primaryIsAuth),
      source: formatHarnessLabel(hId),
      subtitle: configured ? `${fileCount} file(s)` : 'not set',
      detail: cfg.primaryPath || '',
      config: cfg,
    });
  }

  // 5. Rules & Instructions
  for (const r of eco.rules || []) {
    const hId = normalizeHarnessId(r.harnessId || r.harness) || 'agents';
    const hIds = [hId];
    if (typeof r.harness === 'string' && r.harness.toLowerCase().includes('antigravity') && !hIds.includes('agy')) {
      hIds.push('agy');
    }
    const copyHashes = Array.isArray(r.copyHashes) ? r.copyHashes : [];
    const dupStatus = resolveSkillDuplicateStatus(r, copyHashes.length > 1);
    const isIdenticalDup = dupStatus === 'identical';
    const isOverride = dupStatus === 'override';
    const isDeprecated = Boolean(r.deprecated);
    const hasIssue = Boolean(r.hasIssue || isIdenticalDup || isDeprecated);
    const ruleSubParts = [r.isLocal ? 'local' : r.scope || 'global'];
    if (isDeprecated) ruleSubParts.push('deprecated');
    if (r.format === 'cursor-mdc') {
      if (r.alwaysApply) ruleSubParts.push('alwaysApply');
      else if (Array.isArray(r.globs) && r.globs.length > 0) ruleSubParts.push(`globs:${r.globs.length}`);
    }
    rows.push({
      key: `rule:${r.id || r.path || r.fileName}`,
      kind: 'rule',
      name: r.fileName || path.basename(r.path || 'RULES.md'),
      harnessId: hId,
      harnessIds: hIds,
      hasIssue,
      issueReason: isDeprecated
        ? r.issueReason || 'deprecated'
        : isIdenticalDup
          ? 'dup (identical)'
          : r.hasIssue
            ? (r.issueReason || 'rule issue')
            : null,
      duplicateStatus: dupStatus,
      statusRank: hasIssue ? 1 : isOverride ? 2 : 3,
      path: r.path || null,
      isAuth: false,
      source: `${r.harness || formatHarnessLabel(hId)} (${r.isLocal ? 'local' : r.scope || 'global'})`,
      subtitle: ruleSubParts.join(' · '),
      detail: r.description || r.path || '',
      rule: r,
    });
  }

  // 6. Hooks, Plugins, Custom Commands, Agents & Statuslines (#83)
  for (const h of eco.hooks || []) {
    // Statuslines have their own section (#667).
    if (h.kind === 'statusline') continue;
    const hId = normalizeHarnessId(h.harness) || 'unknown';
    const hasIssue = Boolean(h.broken);
    const hookKind = h.kind || 'hook';
    const scopeLabel = h.scope || 'Global';
    rows.push({
      key: `hook:${h.id || `${hId}:${hookKind}:${h.name || 'item'}:${h.path || ''}`}`,
      kind: 'hook',
      name: h.name || h.event || hookKind,
      harnessId: hId,
      harnessIds: hId !== 'unknown' ? [hId] : [],
      hasIssue,
      issueReason: hasIssue ? (h.issue || 'broken script') : null,
      statusRank: hasIssue ? 0 : h.enabled === false ? 4 : 3,
      path: h.path || null,
      isAuth: false,
      source: `${formatHarnessLabel(hId)} (${scopeLabel})`,
      subtitle: h.event ? `${hookKind} · ${h.event}` : hookKind,
      detail: h.command || h.path || '',
      hook: h,
    });
  }

  // 7. Shell startup profiles (#668): values never reach state, only names and PATH additions.
  rows.push(...buildShellProfileRows(state?.shellProfiles));
  // 8. Statuslines across Claude Code, Codex, Gemini CLI, OpenCode, and Hermes (#667)
  for (const sl of eco.statuslines || []) {
    if (!sl || typeof sl !== 'object') continue;
    if (hideUnconfigured && !sl.configured) continue;
    const hId = normalizeHarnessId(sl.harness) || 'unknown';
    const hasIssue = Boolean(sl.broken);
    rows.push({
      key: `statusline:${sl.id || `${hId}:${sl.scope}:${sl.key}`}`,
      kind: 'statusline',
      name: sl.key || 'statusline',
      harnessId: hId,
      harnessIds: hId !== 'unknown' ? [hId] : [],
      hasIssue,
      issueReason: hasIssue ? sl.issue || 'broken statusline' : null,
      statusRank: hasIssue ? 0 : sl.configured ? (sl.enabled === false ? 4 : 3) : 5,
      path: sl.path || null,
      isAuth: false,
      source: `${formatHarnessLabel(hId)} (${sl.scope || 'Global'})`,
      subtitle: sl.configured ? (Array.isArray(sl.segments) && sl.segments.length ? sl.segments.join(', ') : sl.format || 'custom') : 'default',
      detail: sl.detail || '',
      statusline: sl,
    });
  }

  // Apply `[b]` harness pivot across ALL sections
  if (pivot) {
    return rows.filter((row) => {
      if (row.harnessId === pivot) return true;
      if (Array.isArray(row.harnessIds) && row.harnessIds.includes(pivot)) return true;
      return false;
    });
  }

  return rows;
}

function filterBySection(rows, sectionId) {
  const sec = sectionId || 'all';
  if (sec === 'all') return rows;
  if (sec === 'issues') return rows.filter((r) => r.hasIssue);
  if (sec === 'mcp') return rows.filter((r) => r.kind === 'mcp' || r.kind === 'mcp-group');
  return rows.filter((r) => r.kind === sec);
}

function matchesEcosystemQuery(row, query) {
  if (!query) return true;
  const q = query.toLowerCase();
  const fields = [
    row.kind,
    row.name,
    row.harnessId,
    ...(row.harnessIds || []),
    row.source,
    row.subtitle,
    row.detail,
    row.issueReason,
    row.path,
  ];
  if (row.mcp) {
    fields.push(row.mcp.transport, row.mcp.target, row.mcp.command, row.mcp.url, row.mcp.projectPath, row.isDisabled ? 'disabled' : null);
  } else if (row.mcpGroup) {
    fields.push(
      row.mcpGroup.canonicalName,
      row.mcpGroup.transport,
      row.mcpGroup.status,
      row.isDisabled ? 'disabled' : null,
      ...(row.mcpGroup.harnesses || []),
      ...(row.mcpGroup.missingHarnesses || [])
    );
  } else if (row.skill) {
    fields.push(
      row.skill.description,
      row.skill.version,
      row.skill.installedVersion,
      row.skill.author,
      row.skill.source,
      row.skill.lockSource,
      row.skill.commit,
      row.skill.duplicateStatus,
      row.hasDanglingSymlink || row.skill.hasDanglingSymlink ? 'broken symlink dangling' : null,
      (row.symlinkCount || row.skill.symlinkCount || 0) > 0 ? 'symlink' : null,
      ...(row.skill.copyHashes || []).map((c) => c?.symlinkTarget),
      ...(row.skill.copyVersions || []),
      ...(row.skill.scopes || [])
    );
  } else if (row.lsp) {
    fields.push(row.lsp.language, row.lsp.command, row.lsp.source, row.lsp.version, row.versionLabel, ...(row.lsp.configuredIn || []));
  } else if (row.config) {
    for (const f of row.config.configFiles || []) {
      fields.push(f.label, f.path);
    }
  } else if (row.rule) {
    fields.push(
      row.rule.fileName,
      row.rule.harness,
      row.rule.scope,
      row.rule.format,
      row.rule.description,
      row.rule.duplicateStatus,
      row.rule.deprecated ? 'deprecated' : null,
      row.rule.isLocal ? 'local' : null,
      row.rule.alwaysApply ? 'alwaysApply' : null,
      ...(Array.isArray(row.rule.globs) ? row.rule.globs : [])
    );
  } else if (row.hook) {
    fields.push(
      row.hook.kind,
      row.hook.event,
      row.hook.harness,
      row.hook.scope,
      row.hook.command,
      row.hook.issue
    );
  }
  return fields.some((v) => v && String(v).toLowerCase().includes(q));
}

function sortEcosystemItems(rows, sortId) {
  const list = [...rows];
  const kindRank = { 'mcp-group': 0, mcp: 0, skill: 1, lsp: 2, config: 3, rule: 4, hook: 5, shell: 6 };
  if (sortId === 'name') {
    list.sort((a, b) => (a.name || '').localeCompare(b.name || '') || (a.key || '').localeCompare(b.key || ''));
  } else if (sortId === 'source') {
    list.sort(
      (a, b) =>
        (a.source || '').localeCompare(b.source || '') ||
        (a.name || '').localeCompare(b.name || '') ||
        (a.key || '').localeCompare(b.key || '')
    );
  } else if (sortId === 'status') {
    list.sort(
      (a, b) =>
        (a.statusRank ?? 5) - (b.statusRank ?? 5) ||
        (kindRank[a.kind] ?? 9) - (kindRank[b.kind] ?? 9) ||
        (a.name || '').localeCompare(b.name || '') ||
        (a.key || '').localeCompare(b.key || '')
    );
  } else {
    list.sort(
      (a, b) =>
        (kindRank[a.kind] ?? 9) - (kindRank[b.kind] ?? 9) ||
        (a.name || '').localeCompare(b.name || '') ||
        (a.source || '').localeCompare(b.source || '') ||
        (a.key || '').localeCompare(b.key || '')
    );
  }
  return list;
}

/**
 * Pure builder returning filtered & sorted Ecosystem rows from `state.ecosystem`.
 */
export function getEcosystemItems(state) {
  const sectionId = state?.tabFilter?.ecosystem || 'all';
  return memoDerived(
    'ecosystemItems',
    state,
    [state?.filter || '', sectionId, state?.tabSort?.ecosystem || ''],
    () => computeEcosystemItems(state, sectionId)
  );
}

function computeEcosystemItems(state, sectionId) {
  const base = buildBaseEcosystemRows(state);
  let items = filterBySection(base, sectionId);

  const q = String(state?.filter || '').trim();
  if (q) {
    items = items.filter((row) => matchesEcosystemQuery(row, q));
  }

  const sortId = state?.tabSort?.ecosystem || 'type';
  return sortEcosystemItems(items, sortId);
}

/**
 * Left Section Rail for 3-pane Ecosystem layout (`W >= 108`).
 */
export function buildEcosystemSectionRail(state, width, height, hitMap = null) {
  const w = Math.max(6, width);
  const h = Math.max(3, height);
  const innerW = Math.max(4, w - 2);
  const innerH = Math.max(1, h - 2);

  const baseRows = buildBaseEcosystemRows(state);
  const activeSection = state?.tabFilter?.ecosystem || 'all';
  const issueCount = baseRows.filter((r) => r.hasIssue).length;

  const sectionIcons = {
    all: icons.star,
    issues: icons.warn,
    mcp: icons.tabEcosystem || icons.cli,
    skill: icons.star,
    lsp: icons.brand,
    config: icons.ok,
    rule: icons.auto,
    hook: icons.shim,
    shell: icons.cli,
    statusline: icons.ok,
  };

  const compactLabels = {
    all: 'All',
    issues: 'Issues',
    mcp: innerW >= 20 ? 'MCP Servers' : 'MCP',
    skill: 'Skills',
    lsp: 'LSP',
    config: innerW >= 22 ? 'Configs & Auth' : 'Configs',
    rule: innerW >= 26 ? 'Rules & Instructions' : innerW >= 19 ? 'Rules & Instr' : 'Rules',
    hook: innerW >= 22 ? 'Hooks & Plugins' : 'Hooks',
    shell: innerW >= 18 ? 'Shell Profiles' : 'Shell',
    statusline: innerW >= 18 ? 'Statuslines' : 'Status',
  };

  if (hitMap) {
    hitMap.filterPills = [];
    hitMap.ecoGroupBtn = null;
    hitMap.ecoHideBtn = null;
    hitMap.ecoPivotBtn = null;
  }

  const content = [];
  for (let i = 0; i < ECOSYSTEM_SECTIONS.length; i++) {
    const sec = ECOSYSTEM_SECTIONS[i];
    if (sec.id === 'mcp' && content.length < innerH) {
      content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
    }
    if (content.length >= innerH) break;

    const cnt = filterBySection(baseRows, sec.id).length;
    const isAct = sec.id === activeSection;
    const prefix = isAct ? theme.accent(`${icons.pointer} `) : '  ';
    const ic = sectionIcons[sec.id] ? `${sectionIcons[sec.id]} ` : '';
    const lblText = compactLabels[sec.id] || sec.label;

    const cntStr =
      sec.id === 'issues' && cnt > 0
        ? c.bold(theme.warn(String(cnt)))
        : isAct
          ? c.bold(theme.accent(String(cnt)))
          : theme.muted(String(cnt));

    const labelStyled = isAct
      ? c.bold(theme.accent(ic + lblText))
      : sec.id === 'issues' && cnt > 0
        ? theme.warn(ic + lblText)
        : theme.subtle(ic + lblText);

    const maxLeftW = Math.max(3, innerW - visibleLength(cntStr) - 2);
    const leftTxt = truncateVisible(prefix + labelStyled, maxLeftW);
    const gap = Math.max(1, innerW - visibleLength(leftTxt) - visibleLength(cntStr) - 1);
    const line = leftTxt + ' '.repeat(gap) + cntStr + ' ';

    const rowIdx = 4 + content.length;
    if (hitMap) {
      hitMap.filterPills.push({
        tabId: 'ecosystem',
        filterId: sec.id,
        row: rowIdx,
        startCol: 2,
        endCol: w - 1,
      });
    }
    content.push(isAct ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
  }

  // Bottom quick controls: [G] Grouped MCP, [H] Hide Unset, [b] Harness Pivot
  const footerRows = 4; // hairline + 3 toggles
  if (innerH - content.length >= footerRows) {
    while (content.length < innerH - footerRows) content.push('');
    content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

    const groupRow = 4 + content.length;
    const groupLbl = state?.ecosystemGroupedMcp
      ? ` ${theme.keyCap('G')} ${theme.ok('MCP matrix')}`
      : ` ${theme.keyCap('G')} ${theme.muted('MCP flat')}`;
    if (hitMap) hitMap.ecoGroupBtn = { row: groupRow, startCol: 2, endCol: w - 1 };
    content.push(truncateVisible(groupLbl, innerW));

    const hideRow = 4 + content.length;
    const hideLbl = state?.ecosystemHideUnconfigured
      ? ` ${theme.keyCap('H')} ${theme.ok('set only')}`
      : ` ${theme.keyCap('H')} ${theme.muted('hide unset')}`;
    if (hitMap) hitMap.ecoHideBtn = { row: hideRow, startCol: 2, endCol: w - 1 };
    content.push(truncateVisible(hideLbl, innerW));

    const pivotId = state?.ecosystemHarnessPivot || 'all';
    const pivotRow = 4 + content.length;
    const pivotLbl = pivotId !== 'all'
      ? ` ${theme.keyCap('b')} ${theme.accent2(formatHarnessShort(pivotId))}`
      : ` ${theme.keyCap('b')} ${theme.muted('all tools')}`;
    if (hitMap) hitMap.ecoPivotBtn = { row: pivotRow, startCol: 2, endCol: w - 1 };
    content.push(truncateVisible(pivotLbl, innerW));
  }

  const rightTitle = issueCount > 0 ? theme.warn(c.bold(`${icons.warn}${issueCount}`)) : '';
  return renderBox({
    title: theme.subtle('Sections'),
    rightTitle,
    width: w,
    height: h,
    content: content.slice(0, innerH),
    focused: false,
    dimInactive: true,
  });
}

function renderMcpMatrixInline(group, maxW) {
  const configured = Array.isArray(group?.harnesses) ? group.harnesses : [];
  const missing = Array.isArray(group?.missingHarnesses) ? group.missingHarnesses : [];
  const entries = Array.isArray(group?.entries) ? group.entries : [];
  const isGroupDisabled = group?.status === 'disabled';
  const total = configured.length + missing.length;
  if (total === 0) return theme.muted('—');

  const isHarnessDisabled = (id) => {
    if (isGroupDisabled) return true;
    const normId = normalizeHarnessId(id);
    if (!normId || entries.length === 0) return false;
    const matching = entries.filter((e) => normalizeHarnessId(e?.harnessId || e?.source) === normId);
    return matching.length > 0 && matching.every(isMcpEntryDisabled);
  };

  // If space permits, show inline checkmarks (`✓claude ✓codex ✗gemini`)
  if (maxW >= 22) {
    const parts = [];
    let used = 0;
    let shown = 0;
    const allTokens = [
      ...configured.map((id) => ({ ok: true, disabled: isHarnessDisabled(id), id })),
      ...missing.map((id) => ({ ok: false, disabled: false, id })),
    ];
    for (const tok of allTokens) {
      const glyph = !tok.ok ? icons.error : tok.disabled ? icons.avail : icons.check;
      const text = `${glyph}${formatHarnessShort(tok.id)}`;
      const styled = tok.ok && !tok.disabled ? theme.ok(text) : theme.muted(text);
      const tw = visibleLength(styled);
      const addW = parts.length > 0 ? tw + 1 : tw;
      if (used + addW > maxW - 4 && parts.length > 0) break;
      parts.push(styled);
      used += addW;
      shown++;
    }
    const rem = allTokens.length - shown;
    if (rem > 0) parts.push(theme.muted(`+${rem}`));
    return parts.join(' ');
  }

  const ratio = `${configured.length}/${total}`;
  const ratioStyled = isGroupDisabled ? theme.muted(ratio) : missing.length === 0 ? theme.ok(ratio) : theme.accent2(ratio);
  const names = configured
    .map((id) => {
      const lbl = formatHarnessShort(id);
      return isHarnessDisabled(id) ? theme.muted(`${icons.avail}${lbl}`) : theme.subtle(lbl);
    })
    .join(theme.muted(','));
  return names ? `${ratioStyled} ${names}` : ratioStyled;
}

function renderRowStatusBadge(row) {
  if (row.kind === 'mcp-group') {
    const g = row.mcpGroup || {};
    if (g.status === 'disabled' || row.isDisabled) {
      return theme.muted(`${icons.avail} disabled`);
    }
    if (g.brokenCount > 0 || g.status === 'broken') {
      return theme.err(c.bold(`${icons.error} ${g.brokenCount || 1} broken`));
    }
    if (row.transportMismatch || g.transportMismatch || g.status === 'mismatch' || row.hasIssue) {
      return theme.warn(`${icons.warn} mismatch`);
    }
    if ((g.missingHarnesses?.length || 0) === 0 && (g.harnesses?.length || 0) > 1) {
      return theme.ok(`${icons.ok} synced`);
    }
    return theme.ok(`${icons.ok} ok`);
  }
  if (row.kind === 'mcp') {
    if (row.isDisabled || isMcpEntryDisabled(row.mcp)) {
      return theme.muted(`${icons.avail} disabled`);
    }
    if (row.hasIssue) {
      return theme.err(c.bold(`${icons.error} ${row.issueReason || 'broken'}`));
    }
    return theme.ok(`${icons.ok} ok`);
  }
  if (row.kind === 'skill') {
    const hasDangling = Boolean(row.hasDanglingSymlink || row.skill?.hasDanglingSymlink || (row.skill?.danglingCount || 0) > 0);
    if (hasDangling) {
      return theme.err(c.bold(`${icons.error} broken symlink`));
    }
    const dupStatus = resolveSkillDuplicateStatus(row, row.hasIssue);
    if (dupStatus === 'identical') {
      return theme.warn(`${icons.dup} dup (identical)`);
    }
    if (dupStatus === 'override') {
      return theme.accent2(`${icons.auto} override (modified)`);
    }
    const symCnt = row.symlinkCount || row.skill?.symlinkCount || 0;
    if (symCnt > 0) {
      return theme.ok(`${icons.ok} ok (+${symCnt} link${symCnt === 1 ? '' : 's'})`);
    }
    return theme.ok(`${icons.ok} ok`);
  }
  if (row.kind === 'lsp') {
    const l = row.lsp || {};
    if (l.broken || l.status === 'broken' || l.status === 'missing') {
      return theme.err(c.bold(`${icons.error} missing`));
    }
    if (l.workspaceRelative || l.status === 'workspace-relative') {
      return theme.info(`${icons.auto} ws-rel`);
    }
    if (l.inPath) {
      return theme.ok(`${icons.pathOk} on PATH`);
    }
    return theme.warn(`${icons.pathOff} off PATH`);
  }
  if (row.kind === 'config') {
    const cfg = row.config || {};
    if (row.hasIssue) {
      return theme.warn(`${icons.warn} ${row.issueReason || 'missing cfg'}`);
    }
    if (cfg.hasAuth && cfg.hasConfig) return theme.ok(`${icons.ok} ready`);
    if (cfg.configured) return theme.ok(`${icons.ok} set`);
    return theme.muted(`${icons.avail} unset`);
  }
  if (row.kind === 'rule') {
    if (row.rule?.deprecated) {
      return theme.warn(`${icons.warn} deprecated`);
    }
    const dupStatus = resolveSkillDuplicateStatus(row, false);
    if (dupStatus === 'identical') {
      return theme.warn(`${icons.dup} dup (identical)`);
    }
    if (dupStatus === 'override') {
      return theme.accent2(`${icons.auto} override (modified)`);
    }
    if (row.rule?.isLocal) {
      return theme.warn(`${icons.ok} local`);
    }
    if (row.rule?.format === 'cursor-mdc' && row.rule?.alwaysApply) {
      return theme.accent2(`${icons.auto} alwaysApply`);
    }
    return row.rule?.scope === 'workspace'
      ? theme.accent2(`${icons.ok} workspace`)
      : theme.subtle(`${icons.ok} global`);
  }
  if (row.kind === 'shell') return renderShellStatus(row);
  if (row.kind === 'hook') {
    const h = row.hook || {};
    if (h.broken || row.hasIssue) {
      return theme.err(c.bold(`${icons.error} broken`));
    }
    if (h.enabled === false) {
      return theme.muted(`${icons.avail} disabled`);
    }
    return theme.ok(`${icons.ok} ${sanitizeText(h.kind || 'ok')}`);
  }
  if (row.kind === 'statusline') {
    const sl = row.statusline || {};
    if (sl.broken || row.hasIssue) return theme.err(c.bold(`${icons.error} broken`));
    if (!sl.configured) return theme.muted(`${icons.avail} default`);
    if (sl.enabled === false) return theme.muted(`${icons.avail} hidden`);
    return theme.ok(`${icons.ok} ${sl.managed ? 'hm' : 'custom'}`);
  }
  return theme.muted('· —');
}

function renderKindBadge(row) {
  if (row.kind === 'mcp-group') {
    const cnt = row.mcpGroup?.harnesses?.length || 0;
    const tag = cnt > 1 ? `mcp×${cnt}` : 'mcp';
    if (row.mcpGroup?.status === 'disabled' || row.isDisabled) {
      return theme.muted(`${icons.avail} ${tag}`);
    }
    return row.hasIssue ? theme.err(`${icons.warn} ${tag}`) : theme.accent2(`${icons.cli} ${tag}`);
  }
  if (row.kind === 'mcp') {
    if (row.isDisabled || isMcpEntryDisabled(row.mcp)) {
      return theme.muted(`${icons.avail} mcp`);
    }
    return row.hasIssue ? theme.err(`${icons.warn} mcp`) : theme.accent2(`${icons.cli} mcp`);
  }
  if (row.kind === 'skill') {
    const hasDangling = Boolean(row.hasDanglingSymlink || row.skill?.hasDanglingSymlink || (row.skill?.danglingCount || 0) > 0);
    if (hasDangling) return theme.err(`${icons.error} skill`);
    const dupStatus = resolveSkillDuplicateStatus(row, row.hasIssue);
    if (dupStatus === 'identical') return theme.warn(`${icons.dup} skill`);
    if (dupStatus === 'override') return theme.accent2(`${icons.auto} skill`);
    return theme.ok(`${icons.star} skill`);
  }
  if (row.kind === 'lsp') {
    const l = row.lsp || {};
    if (l.broken || l.status === 'broken' || l.status === 'missing') {
      return theme.err(`${icons.error} lsp`);
    }
    if (l.workspaceRelative || l.status === 'workspace-relative') {
      return theme.info(`${icons.auto} lsp`);
    }
    return l.inPath ? theme.info(`${icons.ok} lsp`) : theme.warn(`${icons.pathOff} lsp`);
  }
  if (row.kind === 'config') {
    if (row.hasIssue) return theme.warn(`${icons.warn} cfg`);
    return row.config?.configured ? theme.ok(`${icons.ok} cfg`) : theme.muted(`${icons.avail} cfg`);
  }
  if (row.kind === 'rule') {
    if (row.rule?.deprecated) return theme.warn(`${icons.warn} rule`);
    const dupStatus = resolveSkillDuplicateStatus(row, false);
    if (dupStatus === 'identical') return theme.warn(`${icons.dup} rule`);
    if (dupStatus === 'override') return theme.accent2(`${icons.auto} rule`);
    return theme.accent(`${icons.auto} rule`);
  }
  if (row.kind === 'shell') return renderShellBadge(row);
  if (row.kind === 'hook') {
    const k = row.hook?.kind || 'hook';
    const tag = k === 'plugin' ? 'plug' : k === 'command' ? 'cmd' : k === 'agent' ? 'agent' : k === 'statusline' ? 'stat' : 'hook';
    return row.hasIssue ? theme.err(`${icons.warn} ${tag}`) : theme.accent2(`${icons.shim} ${tag}`);
  }
  if (row.kind === 'statusline') {
    return row.hasIssue ? theme.err(`${icons.warn} stat`) : theme.accent(`${icons.ok} stat`);
  }
  return theme.muted('· item');
}

function getSelectedIndex(state, listLength, opts = {}) {
  const raw = typeof opts.selectedIndex === 'number'
    ? opts.selectedIndex
    : Array.isArray(state?.selected)
      ? state.selected[state.tab ?? 0] ?? 0
      : typeof state?.selected === 'number'
        ? state.selected
        : state?.selected?.ecosystem ?? 0;
  if (listLength <= 0) return 0;
  return Math.max(0, Math.min(raw, listLength - 1));
}

/**
 * Center Master Panel for Ecosystem with dynamic per-section columns.
 */
export function buildEcosystemMasterPanel(state, width, height, hitMap = null, opts = {}) {
  const w = Math.max(10, width);
  const h = Math.max(3, height);
  const colOffset = opts.colOffset || 0;
  const skipFilterPills = Boolean(opts.skipFilterPills);
  const innerW = Math.max(8, w - 2);
  const innerH = Math.max(1, h - 2);

  const activeSection = state?.tabFilter?.ecosystem || 'all';
  const groupedMcp = Boolean(state?.ecosystemGroupedMcp);
  const hideUnconfigured = Boolean(state?.ecosystemHideUnconfigured);
  const pivotId = state?.ecosystemHarnessPivot || 'all';
  const activeSecMeta = ECOSYSTEM_SECTIONS.find((s) => s.id === activeSection) || ECOSYSTEM_SECTIONS[0];

  const list = Array.isArray(opts.items) ? opts.items : getEcosystemItems(state);
  const sel = getSelectedIndex(state, list.length, opts);

  const filterBadge = state?.filtering
    ? ` ${theme.accent2(`/${asciiVerbatim(sanitizeText(state.filter || ''))}${getUiGlyphs().cursor}`)}`
    : state?.filter
      ? ` ${theme.accent2(`/${asciiVerbatim(sanitizeText(state.filter))}`)}`
      : '';
  const pivotTitleTag = !skipFilterPills && pivotId !== 'all'
    ? ` ${theme.accent2(`[${formatHarnessShort(pivotId)}]`)}`
    : '';
  const secTitleSuffix = skipFilterPills ? ` · ${activeSecMeta.label}` : '';
  const title = c.bold(theme.accent('Ecosystem' + secTitleSuffix)) + pivotTitleTag + filterBadge;
  const rightTitle = list.length > 0 ? theme.muted(`${sel + 1}/${list.length}`) : theme.muted('0');

  const content = [];

  if (state?.loading) {
    content.push('');
    const sp = theme.accent(
      typeof opts.spinGlyph === 'string' && opts.spinGlyph.length > 0
        ? opts.spinGlyph
        : getSpinnerFrame(state.spinIdx)
    );
    content.push(`  ${sp} ${theme.subtle(sanitizeText(state.statusMessage || 'Scanning ecosystem…'))}`);
    return renderBox({ title, rightTitle, width: w, height: h, content: content.slice(0, innerH), focused: true });
  }

  // Row 4: Toolbar (Summary or Filter Pills + Sort Pill)
  const sortId = state?.tabSort?.ecosystem || 'type';
  const activeSort = ECOSYSTEM_SORTS.find((s) => s.id === sortId) || ECOSYSTEM_SORTS[0];
  const sortPillStr = theme.chip(`${getIconMode() === 'ascii' ? '^v' : '↕'} ${activeSort.label} [s]`, theme.accent2);
  const sortPillW = visibleLength(sortPillStr);

  if (skipFilterPills) {
    const modeParts = [`${list.length} item${list.length === 1 ? '' : 's'}`];
    if (groupedMcp) modeParts.push('MCP: matrix');
    if (hideUnconfigured) modeParts.push('set only');
    if (pivotId !== 'all') modeParts.push(`tool: ${formatHarnessLabel(pivotId)}`);
    const leftSummary = ' ' + theme.muted(modeParts.join(' · '));
    const maxLeft = Math.max(4, innerW - sortPillW - 2);
    const truncLeft = truncateVisible(leftSummary, maxLeft);
    const toolGap = Math.max(1, innerW - visibleLength(truncLeft) - sortPillW - 1);
    content.push(truncLeft + ' '.repeat(toolGap) + sortPillStr + ' ');
  } else {
    const baseRows = buildBaseEcosystemRows(state);
    const shortPillLabels = {
      all: 'All',
      issues: 'Issues',
      mcp: 'MCP',
      skill: 'Skills',
      lsp: 'LSP',
      config: 'Configs',
      rule: 'Rules',
      hook: 'Hooks',
      shell: 'Shell',
      statusline: 'Status',
    };
    const maxPillsW = Math.max(8, innerW - sortPillW - 3);
    const pillParts = [];
    let pillCol = colOffset + 3;
    if (hitMap) {
      hitMap.filterPills = [];
    }
    for (const sec of ECOSYSTEM_SECTIONS) {
      const cnt = filterBySection(baseRows, sec.id).length;
      const lbl = `${shortPillLabels[sec.id] || sec.label} ${cnt}`;
      const rendered = sec.id === activeSection
        ? theme.tabActive(` ${lbl} `)
        : sec.id === 'issues' && cnt > 0
          ? theme.chip(lbl, theme.warn)
          : theme.chip(lbl, theme.subtle);
      const pw = visibleLength(rendered);
      if (pillCol - (colOffset + 3) + pw > maxPillsW && pillParts.length > 0) break;
      if (hitMap) {
        hitMap.filterPills.push({
          tabId: 'ecosystem',
          filterId: sec.id,
          row: 4,
          startCol: pillCol,
          endCol: pillCol + pw - 1,
        });
      }
      pillParts.push(rendered);
      pillCol += pw + 1;
    }
    const leftPills = ' ' + pillParts.join(' ');
    const truncLeft = truncateVisible(leftPills, Math.max(4, innerW - sortPillW - 2));
    const toolGap = Math.max(1, innerW - visibleLength(truncLeft) - sortPillW - 1);
    content.push(truncLeft + ' '.repeat(toolGap) + sortPillStr + ' ');
  }

  // Row viewport calculation (3 chrome rows inside box: toolbar + col header + hairline)
  const rowCap = Math.max(1, innerH - 3);
  const scrollStart = Math.max(0, Math.min(sel - Math.floor(rowCap / 2), Math.max(0, list.length - rowCap)));
  const visible = list.slice(scrollStart, scrollStart + rowCap);

  if (hitMap) {
    hitMap.sortPill = {
      tabId: 'ecosystem',
      row: 4,
      startCol: colOffset + Math.max(2, w - sortPillW - 1),
      endCol: colOffset + w - 1,
    };
    hitMap.rows = [];
    for (let i = 0; i < visible.length; i++) {
      hitMap.rows.push({
        idx: scrollStart + i,
        row: 7 + i,
        startCol: colOffset + 2,
        endCol: colOffset + w - 1,
      });
    }
  }

  // Dynamic Per-Section Table Columns
  const avail = innerW - 2;
  let headerLine = '';
  let renderDataRow;

  if (activeSection === 'mcp' && groupedMcp) {
    // NAME | TRANSPORT | HARNESSES | STATUS
    const cellsW = avail - 3;
    const statusW = Math.min(13, Math.max(9, Math.floor(cellsW * 0.20)));
    const transW = avail >= 52 ? 10 : 7;
    const nameW = Math.min(22, Math.max(11, Math.floor(cellsW * 0.28)));
    const harnessesW = Math.max(6, cellsW - nameW - transW - statusW);

    const formatRow = createTableRowFormatter(avail, [nameW, transW, harnessesW, statusW]);
    headerLine = '  ' + theme.muted(formatRow('NAME', 'TRANSPORT', 'HARNESSES', 'STATUS'));

    renderDataRow = (it, isSel) => {
      const g = it.mcpGroup || {};
      const nameStr = sanitizeText(it.name);
      const transText = sanitizeText(g.transport || 'stdio');
      const transStyled = (it.transportMismatch ?? Boolean(g.transportMismatch)) && !it.isDisabled ? theme.warn(transText) : theme.subtle(transText);
      const matrixCell = renderMcpMatrixInline(g, harnessesW);
      const statusCell = renderRowStatusBadge(it);
      return formatRow(
        isSel ? c.bold(theme.text(nameStr)) : theme.text(nameStr),
        transStyled,
        matrixCell,
        statusCell,
      );
    };
  } else if (activeSection === 'mcp') {
    // NAME | TRANSPORT | HARNESS | TARGET / STATUS
    const transW = avail >= 52 ? 10 : 7;
    const harnessW = Math.min(15, Math.max(9, Math.floor(avail * 0.22)));
    const nameW = Math.min(22, Math.max(11, Math.floor(avail * 0.28)));
    const targetW = Math.max(6, avail - nameW - transW - harnessW);

    const formatRow = createTableRowFormatter(avail, [nameW, transW, harnessW, targetW]);
    headerLine = '  ' + theme.muted(formatRow('NAME', 'TRANSPORT', 'HARNESS', 'TARGET / STATUS'));

    renderDataRow = (it, isSel) => {
      const s = it.mcp || {};
      const nameStr = sanitizeText(it.name);
      const transStr = sanitizeText(s.transport || 'stdio');
      const harnessStr = sanitizeText(s.source || formatHarnessLabel(it.harnessId));
      const targetStr = sanitizeText(s.target || s.command || s.url || '—');
      const isDisabled = Boolean(it.isDisabled || isMcpEntryDisabled(s));
      const targetCell = isDisabled
        ? theme.muted(`${icons.avail} disabled · ${targetStr}`)
        : it.hasIssue
          ? theme.err(`${icons.error} ${targetStr}`)
          : theme.ok(`${icons.ok} `) + theme.muted(targetStr);
      return formatRow(
        isSel ? c.bold(theme.text(nameStr)) : theme.text(nameStr),
        theme.subtle(transStr),
        theme.subtle(harnessStr),
        targetCell,
      );
    };
  } else if (activeSection === 'skill') {
    // SKILL | SCOPES | DESCRIPTION
    const nameW = Math.min(28, Math.max(14, Math.floor(avail * 0.34)));
    const scopesW = Math.min(24, Math.max(12, Math.floor(avail * 0.28)));
    const descW = Math.max(0, avail - nameW - scopesW);

    const formatRow = createTableRowFormatter(avail, [nameW, scopesW, descW]);
    headerLine = '  ' + theme.muted(formatRow('SKILL', 'SCOPES', 'DESCRIPTION'));

    renderDataRow = (it, isSel) => {
      const sk = it.skill || {};
      const nameStr = sanitizeText(it.name);
      const verTag = it.versionLabel || formatSkillVersion(sk);
      const nameStyled = (isSel ? c.bold(theme.text(nameStr)) : theme.text(nameStr)) + (verTag ? ` ${theme.accent2(verTag)}` : '');
      const hasDangling = Boolean(it.hasDanglingSymlink || sk.hasDanglingSymlink || (sk.danglingCount || 0) > 0);
      const symCnt = it.symlinkCount || sk.symlinkCount || 0;
      const dupStatus = resolveSkillDuplicateStatus(it, it.hasIssue);
      const compactScopes = formatCompactScopes(sk.scopes || []);
      const scopeCell = hasDangling
        ? theme.err(c.bold(`${icons.error} broken symlink`))
        : dupStatus === 'identical'
          ? theme.warn(`${icons.dup} dup (identical)`)
          : dupStatus === 'override'
            ? theme.accent2(`${icons.auto} override (modified)`)
            : symCnt > 0
              ? theme.ok(`${icons.ok} +${symCnt} symlink${symCnt === 1 ? '' : 's'}`)
              : theme.accent2(compactScopes);
      const descStr = sanitizeText(sk.description || (hasDangling ? 'Dangling symlink (target missing)' : '—'));
      return formatRow(
        nameStyled,
        scopeCell,
        theme.muted(descStr),
      );
    };
  } else if (activeSection === 'lsp') {
    // SERVER | [VERSION] | [LANGUAGE] | [PATH / CONFIG] | STATUS
    const statusW = Math.min(13, Math.max(10, Math.floor(avail * 0.20)));
    const showPath = avail >= 58;
    const showVerCol = avail >= 38;
    const showLangCol = avail >= 38;
    const verW = showVerCol ? Math.min(12, Math.max(9, Math.floor(avail * 0.16))) : 0;
    const langW = showLangCol ? Math.min(14, Math.max(9, Math.floor(avail * 0.18))) : 0;
    const nameW = showPath
      ? Math.min(22, Math.max(12, Math.floor(avail * 0.24)))
      : Math.max(10, avail - verW - langW - statusW);
    const pathW = showPath ? Math.max(0, avail - nameW - verW - langW - statusW) : 0;

    const formatRow = createTableRowFormatter(avail, [nameW, verW, langW, pathW, statusW]);
    headerLine = '  ' + theme.muted(formatRow('SERVER', 'VERSION', 'LANGUAGE', 'PATH / CONFIG', 'STATUS'));

    renderDataRow = (it, isSel) => {
      const l = it.lsp || {};
      const nameStr = sanitizeText(it.name);
      const verTag = it.versionLabel || formatLspVersion(l);
      const nameStyled =
        (isSel ? c.bold(theme.text(nameStr)) : theme.text(nameStr)) +
        (verW === 0 && verTag ? ` ${theme.accent2(verTag)}` : '');
      const langStr = sanitizeText(l.language || 'LSP');
      const pathText = l.configPath && l.path && l.path !== l.configPath
        ? `${path.basename(l.configPath)} · ${l.path}`
        : l.path || l.configPath || l.command || '—';
      return formatRow(
        nameStyled,
        verTag ? theme.accent2(verTag) : theme.muted('—'),
        theme.subtle(langStr),
        theme.muted(sanitizeText(pathText)),
        renderRowStatusBadge(it),
      );
    };
  } else if (activeSection === 'config') {
    // HARNESS | AUTH | CONFIG | FILES
    const authW = Math.min(11, Math.max(8, Math.floor(avail * 0.18)));
    const cfgW = Math.min(11, Math.max(8, Math.floor(avail * 0.18)));
    const nameW = Math.min(20, Math.max(11, Math.floor(avail * 0.28)));
    const filesW = Math.max(6, avail - nameW - authW - cfgW);

    const formatRow = createTableRowFormatter(avail, [nameW, authW, cfgW, filesW]);
    headerLine = '  ' + theme.muted(formatRow('HARNESS', 'AUTH', 'CONFIG', 'FILES'));

    renderDataRow = (it, isSel) => {
      const cfg = it.config || {};
      const cFiles = Array.isArray(cfg.configFiles) ? cfg.configFiles : [];
      const hasAuthSpec = cFiles.some((f) => f.isAuth);
      const authBadge = cfg.hasAuth
        ? theme.ok(`${icons.ok} auth`)
        : hasAuthSpec
          ? theme.muted(`${icons.avail} none`)
          : theme.muted('· n/a');
      const cfgBadge = cfg.hasConfig
        ? theme.ok(`${icons.ok} set`)
        : it.hasIssue
          ? theme.warn(`${icons.warn} miss`)
          : theme.muted(`${icons.avail} unset`);

      const present = cFiles.filter((f) => f.exists);
      const presentNames = present.length
        ? present.map((f) => (f.isAuth ? `${path.basename(f.path)} [auth]` : path.basename(f.path))).join(', ')
        : (cfg.files || []).map((p) => path.basename(p)).join(', ');
      const filesSummary = present.length
        ? `${present.length}/${cFiles.length || present.length} · ${presentNames}`
        : presentNames || 'none';

      const nameStr = sanitizeText(it.name);
      return formatRow(
        isSel ? c.bold(theme.text(nameStr)) : theme.text(nameStr),
        authBadge,
        cfgBadge,
        theme.muted(sanitizeText(filesSummary)),
      );
    };
  } else if (activeSection === 'rule') {
    // FILE | HARNESS / SCOPE | SIZE | MODIFIED
    const sizeW = 9;
    const modW = avail >= 48 ? 11 : 10;
    const fileW = Math.min(28, Math.max(12, Math.floor(avail * 0.34)));
    const scopeW = Math.max(6, avail - fileW - sizeW - modW);

    const formatRow = createTableRowFormatter(avail, [fileW, scopeW, sizeW, modW]);
    headerLine = '  ' + theme.muted(formatRow('FILE', 'HARNESS / SCOPE', 'SIZE', 'MODIFIED'));

    renderDataRow = (it, isSel) => {
      const r = it.rule || {};
      const fileStr = sanitizeText(r.fileName || it.name);
      const scopeTag = r.scope === 'workspace' ? theme.accent2('workspace') : theme.muted('global');
      const harnessTxt = theme.subtle(sanitizeText(r.harness || formatHarnessLabel(it.harnessId)));
      const sizeStr = formatBytes(r.sizeBytes || 0);
      const modStr = formatShortDate(r.modifiedAt, r.mtimeMs);
      return formatRow(
        isSel ? c.bold(theme.text(fileStr)) : theme.text(fileStr),
        `${harnessTxt} ${theme.muted('·')} ${scopeTag}`,
        theme.subtle(sizeStr),
        theme.muted(modStr),
      );
    };
  } else if (activeSection === 'hook') {
    // NAME | KIND / EVENT | HARNESS / SCOPE | STATUS
    const statusW = Math.min(14, Math.max(10, Math.floor(avail * 0.18)));
    const nameW = Math.min(24, Math.max(12, Math.floor(avail * 0.28)));
    const kindW = Math.min(22, Math.max(10, Math.floor(avail * 0.26)));
    const srcW = Math.max(6, avail - nameW - kindW - statusW);

    const formatRow = createTableRowFormatter(avail, [nameW, kindW, srcW, statusW]);
    headerLine = '  ' + theme.muted(formatRow('NAME', 'KIND / EVENT', 'HARNESS / SCOPE', 'STATUS'));

    renderDataRow = (it, isSel) => {
      const h = it.hook || {};
      const nameStr = sanitizeText(it.name);
      const kindEvent = h.event && h.event !== h.kind ? `${h.kind || 'hook'} · ${h.event}` : h.kind || 'hook';
      const srcStr = sanitizeText(it.source || `${formatHarnessLabel(it.harnessId)} (${h.scope || 'Global'})`);
      return formatRow(
        isSel ? c.bold(theme.text(nameStr)) : theme.text(nameStr),
        theme.subtle(sanitizeText(kindEvent)),
        theme.muted(srcStr),
        renderRowStatusBadge(it),
      );
    };
  } else if (activeSection === 'statusline') {
    // HARNESS / SCOPE | SETTING | VALUE | STATUS
    const statusW = Math.min(14, Math.max(10, Math.floor(avail * 0.18)));
    const srcW = Math.min(24, Math.max(12, Math.floor(avail * 0.28)));
    const keyW = Math.min(26, Math.max(10, Math.floor(avail * 0.24)));
    const valW = Math.max(6, avail - srcW - keyW - statusW);

    const formatRow = createTableRowFormatter(avail, [srcW, keyW, valW, statusW]);
    headerLine = '  ' + theme.muted(formatRow('HARNESS / SCOPE', 'SETTING', 'VALUE', 'STATUS'));

    renderDataRow = (it, isSel) => {
      const sl = it.statusline || {};
      const srcStr = sanitizeText(it.source || formatHarnessLabel(it.harnessId));
      return formatRow(
        isSel ? c.bold(theme.text(srcStr)) : theme.text(srcStr),
        theme.subtle(sanitizeText(it.name)),
        theme.muted(sanitizeText(sl.broken ? sl.issue || sl.detail || '' : sl.detail || '')),
        renderRowStatusBadge(it),
      );
    };
  } else {
    // all / issues: TYPE | NAME | HARNESS / SOURCE | STATUS
    const typeW = 10;
    const statusW = Math.min(23, Math.max(12, Math.floor(avail * 0.27)));
    const nameW = Math.min(22, Math.max(11, Math.floor(avail * 0.27)));
    const srcW = Math.max(6, avail - typeW - nameW - statusW);

    const formatRow = createTableRowFormatter(avail, [typeW, nameW, srcW, statusW]);
    headerLine = '  ' + theme.muted(formatRow('TYPE', 'NAME', 'HARNESS / SOURCE', 'STATUS'));

    renderDataRow = (it, isSel) => {
      const nameStr = sanitizeText(it.name);
      const srcStr = sanitizeText(it.source || '—');
      return formatRow(
        renderKindBadge(it),
        isSel ? c.bold(theme.text(nameStr)) : theme.text(nameStr),
        theme.subtle(srcStr),
        renderRowStatusBadge(it),
      );
    };
  }

  content.push(truncateVisible(headerLine, innerW));
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

  if (list.length === 0) {
    let emptyMsg = 'No ecosystem items found.';
    if (activeSection === 'issues' && !state?.filter) {
      emptyMsg = `${icons.check} No ecosystem issues detected!`;
      content.push(`  ${theme.ok(emptyMsg)}`);
    } else {
      if (activeSection === 'shell') emptyMsg = 'No shell startup profiles detected.';
      if (state?.filter) emptyMsg = `No items matching /${sanitizeText(state.filter)}.`;
      else if (pivotId !== 'all') emptyMsg = `No items wired into ${formatHarnessLabel(pivotId)}.`;
      content.push(`  ${theme.muted(emptyMsg)}`);
    }
  } else {
    for (let i = 0; i < visible.length; i++) {
      const idx = scrollStart + i;
      const it = visible[i];
      const isSel = idx === sel;
      const prefix = isSel ? theme.accent(`${icons.pointer} `) : '  ';
      const line = prefix + renderDataRow(it, isSel);
      content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
    }
  }

  const scrollbar =
    list.length > rowCap
      ? { offset: scrollStart, visible: rowCap, total: list.length }
      : null;

  return renderBox({
    title,
    rightTitle,
    width: w,
    height: h,
    content: content.slice(0, innerH),
    focused: true,
    scrollbar,
  });
}

function kvRow(label, value, innerW) {
  const lblW = Math.min(10, Math.max(6, Math.floor(innerW * 0.30)));
  const lbl = padRight(theme.muted(label), lblW);
  return ' ' + lbl + truncateVisible(value, Math.max(4, innerW - lblW - 2));
}

function pushWrappedField(content, label, text, innerW, colorFn = theme.muted) {
  const clean = sanitizeText(text || '—');
  const lblW = Math.min(10, Math.max(6, Math.floor(innerW * 0.30)));
  const valW = Math.max(6, innerW - lblW - 2);
  const lines = wrapText(clean, valW);
  for (let i = 0; i < lines.length; i++) {
    const prefix = i === 0 ? padRight(theme.muted(label), lblW) : ' '.repeat(lblW);
    content.push(' ' + prefix + colorFn(lines[i]));
  }
}

/** Lockfile revision rows (full commit, origin type, update time) for a skill; omits absent fields. */
export function pushSkillProvenanceFields(content, sk, innerW) {
  if (sk?.commit) pushWrappedField(content, 'Commit', sk.commit, innerW, theme.subtle);
  if (sk?.sourceType) pushWrappedField(content, 'Origin', sk.sourceType, innerW, theme.subtle);
  if (sk?.updatedAt) pushWrappedField(content, 'Updated', sk.updatedAt, innerW, theme.subtle);
}

/**
 * Right Inspector Panel showing rich contextual details for the selected Ecosystem item.
 */
/**
 * One-line duplicate summary for a hook row (#635), or null when the hook is unique.
 *
 * @param {any} h
 * @returns {string | null}
 */
export function formatHookDuplicateNote(h) {
  if (!h || typeof h !== 'object') return null;
  const parts = [];
  if (Number.isInteger(h.sameFileDuplicates) && h.sameFileDuplicates > 1) {
    parts.push(`defined ${h.sameFileDuplicates} times in this file`);
  }
  if (h.duplicateStatus === 'identical' && Array.isArray(h.paths) && h.paths.length > 1) {
    parts.push(`identical copy in ${h.paths.length} config files`);
  }
  return parts.length ? parts.join('; ') : null;
}

export function buildEcosystemInspectorPanel(state, selectedItem, width, height, hitMap = null, opts = {}) {
  const isPopup = Boolean(opts?.isPopup);
  const w = Math.max(10, width);
  const h = Math.max(3, height);
  const innerW = Math.max(8, w - 2);
  const innerH = Math.max(1, h - 2);
  const boxTitle = isPopup ? c.bold(theme.accent('Item Details')) : theme.subtle('Inspector');
  const sep = ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2)));
  const popupFooterLine = buildDetailPopupFooter(innerW);

  const content = [];
  if (!selectedItem) {
    content.push(' ' + theme.muted('Select an item to inspect details.'));
    if (hitMap) hitMap.inspectorMaxScroll = 0;
    if (isPopup) {
      const bodyH = Math.max(1, innerH - 2);
      const sliced = content.slice(0, bodyH);
      while (sliced.length < bodyH) sliced.push('');
      sliced.push(sep, popupFooterLine);
      return renderBox({
        title: boxTitle,
        width: w,
        height: h,
        content: sliced.slice(0, innerH),
        focused: true,
        dimInactive: false,
      });
    }
    return renderBox({
      title: boxTitle,
      width: w,
      height: h,
      content: content.slice(0, innerH),
      focused: false,
      dimInactive: true,
    });
  }

  if (selectedItem.kind === 'mcp-group') {
    const g = selectedItem.mcpGroup || {};
    const entries = Array.isArray(g.entries) ? g.entries : [];
    const harnesses = Array.isArray(g.harnesses) ? g.harnesses : [];
    const missing = Array.isArray(g.missingHarnesses) ? g.missingHarnesses : [];
    const totalTools = harnesses.length + missing.length;

    content.push(` ${c.bold(theme.accent2(sanitizeText(g.displayName || selectedItem.name)))} ${theme.muted('· MCP matrix')}`);
    content.push(sep);
    content.push(kvRow('Canonical', theme.subtle(sanitizeText(g.canonicalName || '—')), innerW));
    content.push(
      kvRow(
        'Transport',
        (selectedItem.transportMismatch ?? Boolean(g.transportMismatch)) && !(g.status === 'disabled' || selectedItem.isDisabled)
          ? theme.warn(`${sanitizeText((g.transports || []).join(', ') || 'mixed')} (mismatch)`)
          : theme.subtle(sanitizeText(g.transport || 'stdio')),
        innerW
      )
    );
    content.push(kvRow('Coverage', theme.text(`${harnesses.length}/${totalTools || harnesses.length} harness(es)`), innerW));
    content.push(kvRow('Status', renderRowStatusBadge(selectedItem), innerW));

    content.push('');
    content.push(' ' + c.bold(theme.subtle('Cross-Harness Sync Matrix')));
    for (const e of entries) {
      const hName = formatHarnessLabel(normalizeHarnessId(e.harnessId || e.source));
      const entryDisabled = isMcpEntryDisabled(e);
      const isBroken = !entryDisabled && Boolean(e.broken || e.commandMissing || e.urlMissing || e.status === 'broken');
      const icon = entryDisabled ? theme.muted(icons.avail) : isBroken ? theme.err(icons.error) : theme.ok(icons.check);
      const tTag = theme.muted(`(${sanitizeText(e.transport || 'stdio')})`);
      const stateTag = entryDisabled
        ? theme.muted('disabled')
        : isBroken
          ? theme.err(e.urlMissing ? 'missing URL' : 'broken')
          : theme.ok('ok');
      const rightMeta = ` ${tTag} · ${stateTag}`;
      const nameBudget = Math.max(6, innerW - 3 - visibleLength(rightMeta));
      const styledName = entryDisabled ? theme.muted(truncateVisible(hName, nameBudget)) : theme.text(truncateVisible(hName, nameBudget));
      content.push(truncateVisible(` ${icon} ${styledName}${rightMeta}`, innerW));
      if (isBroken) {
        content.push(truncateVisible(`   ${theme.err('→ ' + sanitizeText(e.target || e.command || '(missing)'))}`, innerW));
      }
    }
    for (const mId of missing) {
      const hName = formatHarnessLabel(mId);
      content.push(truncateVisible(` ${theme.muted(icons.error)} ${theme.muted(hName)} ${theme.muted('· not configured')}`, innerW));
    }

    const brokenEntries = entries.filter(
      (e) => !isMcpEntryDisabled(e) && (e.broken || e.commandMissing || e.urlMissing || e.status === 'broken')
    );
    if (brokenEntries.length > 0) {
      content.push('');
      content.push(' ' + c.bold(theme.err(`Broken Commands (${brokenEntries.length})`)));
      for (const b of brokenEntries) {
        pushWrappedField(content, formatHarnessShort(normalizeHarnessId(b.harnessId || b.source)), b.configPath || b.target || '—', innerW, theme.err);
      }
    }

    if (!isPopup) {
      content.push('');
      content.push(fitActionHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'G', label: 'flat', style: theme.subtle }, { key: 'X', label: 'uninstall', style: theme.warn }, { key: 'Enter', label: 'actions' }], innerW));
    }
  } else if (selectedItem.kind === 'mcp') {
    const s = selectedItem.mcp || {};
    const entryDisabled = Boolean(selectedItem.isDisabled || isMcpEntryDisabled(s));
    content.push(` ${c.bold(theme.accent2(sanitizeText(s.name || selectedItem.name)))} ${theme.muted('· MCP server')}`);
    content.push(sep);
    content.push(kvRow('Harness', theme.text(sanitizeText(s.source || formatHarnessLabel(selectedItem.harnessId))), innerW));
    content.push(kvRow('Transport', theme.subtle(sanitizeText(s.transport || 'stdio')), innerW));
    content.push(kvRow('Status', renderRowStatusBadge(selectedItem), innerW));
    pushWrappedField(
      content,
      'Target',
      s.target || s.command || s.url || '—',
      innerW,
      entryDisabled ? theme.muted : selectedItem.hasIssue ? theme.err : theme.accent2
    );
    if (s.projectPath) {
      pushWrappedField(content, 'Project', s.projectPath, innerW, theme.subtle);
    }
    if (s.resolvedPath) {
      pushWrappedField(content, 'Resolved', s.resolvedPath, innerW, theme.ok);
    }
    if (s.sharedCount > 1) {
      content.push(kvRow('Shared', theme.accent2(`configured in ${s.sharedCount} places`), innerW));
    }
    if (selectedItem.hasIssue) {
      const reason = s.urlMissing
        ? 'Endpoint URL is missing from config'
        : s.malformedCommand
          ? 'Command entry is malformed in config'
          : 'Executable not found on disk or PATH';
      pushWrappedField(content, 'Issue', reason, innerW, theme.err);
    }
    if (s.configPath) {
      pushWrappedField(content, 'Config', s.configPath, innerW, theme.muted);
    }
    if (!isPopup) {
      content.push('');
      content.push(fitActionHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'G', label: 'matrix', style: theme.subtle }, { key: 'X', label: 'uninstall', style: theme.warn }, { key: 'Enter', label: 'actions' }], innerW));
    }
  } else if (selectedItem.kind === 'config') {
    const cfg = selectedItem.config || {};
    const cFiles = Array.isArray(cfg.configFiles) ? cfg.configFiles : [];
    const hasAuthSpec = cFiles.some((f) => f.isAuth);

    content.push(` ${c.bold(theme.text(sanitizeText(cfg.name || selectedItem.name)))} ${theme.muted('· config & auth')}`);
    content.push(sep);
    content.push(
      kvRow(
        'Auth',
        cfg.hasAuth
          ? theme.ok(`${icons.ok} present (protected)`)
          : hasAuthSpec
            ? theme.muted(`${icons.avail} not set`)
            : theme.muted('· n/a'),
        innerW
      )
    );
    content.push(
      kvRow(
        'Config',
        cfg.hasConfig
          ? theme.ok(`${icons.ok} configured`)
          : selectedItem.hasIssue
            ? theme.warn(`${icons.warn} missing`)
            : theme.muted(`${icons.avail} not set`),
        innerW
      )
    );

    content.push('');
    content.push(' ' + c.bold(theme.subtle('Files')));
    if (cFiles.length > 0) {
      for (const f of cFiles) {
        const icon = f.exists ? theme.ok(icons.check) : theme.muted(icons.avail);
        const protTag = f.isAuth ? ` ${theme.warn('[protected]')}` : '';
        const szTag = f.exists && f.sizeBytes > 0 ? ` ${theme.muted(`(${formatBytes(f.sizeBytes)})`)}` : '';
        const rightTags = protTag + szTag;
        const lblBudget = Math.max(8, innerW - 3 - visibleLength(rightTags));
        const lbl = truncateVisible(sanitizeText(f.label || path.basename(f.path || '')), lblBudget);
        content.push(truncateVisible(` ${icon} ${f.exists ? theme.text(lbl) : theme.muted(lbl)}${rightTags}`, innerW));
        if (f.path) {
          content.push(truncateVisible(`   ${theme.muted(sanitizeText(f.path))}`, innerW));
        }
      }
    } else {
      const fallbackFiles = Array.isArray(cfg.files) && cfg.files.length ? cfg.files : cfg.primaryPath ? [cfg.primaryPath] : [];
      for (const fp of fallbackFiles) {
        pushWrappedField(content, 'Path', fp, innerW, theme.muted);
      }
    }

    if (cFiles.some((f) => f.isAuth)) {
      content.push('');
      for (const l of wrapText('Auth files are protected — raw credentials are never displayed.', Math.max(10, innerW - 2))) {
        content.push(' ' + theme.muted(l));
      }
    }

    if (!isPopup) {
      content.push('');
      content.push(fitActionHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'Enter', label: 'files & actions', short: 'actions' }], innerW));
    }
  } else if (selectedItem.kind === 'lsp') {
    const l = selectedItem.lsp || {};
    const isBroken = Boolean(l.broken || l.status === 'broken' || l.status === 'missing');
    const isWsRel = Boolean(l.workspaceRelative || l.status === 'workspace-relative');
    const isOffPath = !isBroken && !isWsRel && !l.inPath;
    const verTag = selectedItem.versionLabel || formatLspVersion(l);

    content.push(
      ` ${c.bold(theme.info(sanitizeText(l.name || selectedItem.name)))}${verTag ? ` ${theme.accent2(verTag)}` : ''} ${theme.muted('· LSP server')}`
    );
    content.push(sep);
    content.push(kvRow('Status', renderRowStatusBadge(selectedItem), innerW));
    if (verTag) {
      content.push(kvRow('Version', theme.accent2(verTag), innerW));
    }
    content.push(kvRow('Language', theme.text(sanitizeText(l.language || 'LSP')), innerW));
    content.push(kvRow('Command', theme.accent2(sanitizeText(l.command || '—')), innerW));
    pushWrappedField(
      content,
      'Binary',
      isBroken ? '(not found on disk)' : isWsRel ? '(workspace-relative)' : l.path || '—',
      innerW,
      isBroken ? theme.err : isOffPath ? theme.warn : theme.muted
    );
    if (l.configPath) {
      pushWrappedField(content, 'Config', l.configPath, innerW, theme.muted);
    }
    const wiredList = Array.isArray(l.configuredIn) && l.configuredIn.length ? l.configuredIn.join(', ') : 'none';
    const wiredSuffix = l.configKey ? ` (key: ${sanitizeText(l.configKey)})` : '';
    content.push(kvRow('Wiring', l.configuredIn?.length ? theme.ok(sanitizeText(wiredList) + wiredSuffix) : theme.muted('not wired'), innerW));

    if (!isPopup) {
      content.push('');
      if (isOffPath) {
        content.push(fitActionHints([{ key: 'p', label: 'Add binary dir to User PATH', short: 'add PATH', style: theme.warn }, { key: 'Enter', label: 'actions' }], innerW));
      } else if (isBroken) {
        content.push(fitActionHints([{ key: 'i', label: 'Install in Discover', short: 'install', style: theme.accent2 }, { key: 'Enter', label: 'actions' }], innerW));
      } else {
        content.push(fitActionHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'X', label: 'uninstall', style: theme.warn }, { key: 'Enter', label: 'actions' }], innerW));
      }
    }
  } else if (selectedItem.kind === 'skill') {
    const sk = selectedItem.skill || {};
    const scopes = Array.isArray(sk.scopes) ? sk.scopes : [];
    const allPaths = Array.isArray(sk.paths) && sk.paths.length ? sk.paths : sk.path ? [sk.path] : [];
    const locInfo = classifySkillLocations(sk);
    const breakdown = formatSkillLocationBreakdown(sk);
    const copyHashes = locInfo.copyHashes;
    const hasMultiCopies = locInfo.physicalCopyCount > 1;
    const dupStatus = resolveSkillDuplicateStatus(selectedItem, hasMultiCopies);
    const verTag = selectedItem.versionLabel || formatSkillVersion(sk);

    content.push(
      ` ${c.bold(locInfo.danglingCount > 0 && locInfo.physicalCopyCount === 0 ? theme.err(sanitizeText(sk.name || selectedItem.name)) : theme.ok(sanitizeText(sk.name || selectedItem.name)))}${verTag ? ` ${theme.accent2(verTag)}` : ''} ${theme.muted('· skill')}`
    );
    content.push(sep);
    if (sk.versionMismatch && Array.isArray(sk.copyVersions) && sk.copyVersions.length > 1) {
      const versText = sk.copyVersions.map((v) => formatSkillVersionTag(v)).filter(Boolean).join(' vs ');
      content.push(kvRow('Version', theme.warn(`${icons.warn} mismatch (${versText})`), innerW));
    } else if (verTag) {
      content.push(kvRow('Version', theme.accent2(verTag), innerW));
    }
    if (sk.author) {
      content.push(kvRow('Author', theme.subtle(sanitizeText(sk.author)), innerW));
    }
    if (sk.lockSource || sk.source) {
      pushWrappedField(content, 'Source', sk.lockSource || sk.source, innerW, theme.subtle);
    }
    pushSkillProvenanceFields(content, sk, innerW);
    if (sk.contentHash) {
      content.push(kvRow('SHA-256', theme.muted(String(sk.contentHash).slice(0, 12)), innerW));
    }
    pushWrappedField(
      content,
      'Scopes',
      scopes.join(', ') || 'Universal',
      innerW,
      locInfo.danglingCount > 0 ? theme.err : dupStatus === 'identical' ? theme.warn : theme.accent2
    );
    if (locInfo.danglingCount > 0) {
      content.push(
        kvRow(
          'Symlinks',
          theme.err(`${icons.error} ${locInfo.danglingCount} broken symlink${locInfo.danglingCount === 1 ? '' : 's'}`),
          innerW
        )
      );
      for (const l of wrapText('Dangling symlink(s) point to missing targets — remove or relink broken path(s).', Math.max(10, innerW - 2))) {
        content.push(' ' + theme.err(l));
      }
    }
    const removableDupCopies = getRemovableSkillDuplicateCopies(sk);
    if (dupStatus === 'identical') {
      const copyCount = Math.max(locInfo.physicalCopyCount, 2);
      content.push(kvRow('Copies', theme.warn(`${icons.dup} dup (identical)`), innerW));
      const dupMsg =
        removableDupCopies.length === 0 && locInfo.symlinkCount > 0
          ? `Matching SKILL.md across ${copyCount} locations (physical copies); all physical copies are referenced by active symlinks`
          : locInfo.symlinkCount > 0
            ? `Matching SKILL.md across ${copyCount} locations (physical copies); +${locInfo.symlinkCount} symlink${locInfo.symlinkCount === 1 ? '' : 's'} preserved — check companion files before [d]`
            : `Matching SKILL.md across ${copyCount} locations — check companion files before [d]`;
      for (const l of wrapText(dupMsg, Math.max(10, innerW - 2))) {
        content.push(' ' + theme.warn(l));
      }
      if (locInfo.symlinkCount > 0 && breakdown.text) {
        for (const l of wrapText(breakdown.text, Math.max(10, innerW - 2))) {
          content.push(' ' + theme.subtle(l));
        }
      }
    } else if (dupStatus === 'override') {
      content.push(kvRow('Copies', theme.accent2(`${icons.auto} override (modified)`), innerW));
      const ovMsg =
        locInfo.symlinkCount > 0
          ? `Customized override across ${Math.max(locInfo.physicalCopyCount, 2)} physical copies (+${locInfo.symlinkCount} symlink${locInfo.symlinkCount === 1 ? '' : 's'}) — press [v] to view diff`
          : 'Customized override — press [v] to view diff';
      for (const l of wrapText(ovMsg, Math.max(10, innerW - 2))) {
        content.push(' ' + theme.accent2(l));
      }
    } else if (dupStatus === 'unverified') {
      content.push(kvRow('Copies', theme.subtle(`${icons.warn} unverified (${Math.max(locInfo.physicalCopyCount, 2)} copies)`), innerW));
      for (const l of wrapText('Multiple large copies could not be fully hashed — press [v] to inspect.', Math.max(10, innerW - 2))) {
        content.push(' ' + theme.subtle(l));
      }
    } else if (dupStatus === 'unique' && locInfo.physicalCopyCount === 1 && locInfo.symlinkCount > 0) {
      const physCountLabel =
        locInfo.physicalLocations.length > 0
          ? `${locInfo.physicalLocations.length} copy + `
          : '';
      content.push(
        kvRow(
          'Copies',
          theme.ok(`${icons.ok} ${physCountLabel}${locInfo.symlinkCount} symlink${locInfo.symlinkCount === 1 ? '' : 's'}`),
          innerW
        )
      );
      for (const l of wrapText('Valid symlinks share one physical copy (healthy, not a duplicate).', Math.max(10, innerW - 2))) {
        content.push(' ' + theme.ok(l));
      }
    }
    if (copyHashes.length > 0) {
      let physIdx = 0;
      let symIdx = 0;
      let brokenIdx = 0;
      for (const ch of copyHashes) {
        const copyVer = formatSkillVersionTag(ch.version);
        const verSuffix = copyVer ? ` (${copyVer})` : '';
        const shortH = ch.hash ? ` [${String(ch.hash).slice(0, 8)}]` : '';
        if (ch.isDanglingSymlink) {
          brokenIdx++;
          const brokenTag = ch.symlinkTarget
            ? ` [broken symlink -> ${ch.symlinkTarget}]`
            : ' [broken symlink]';
          const lbl = copyHashes.length === 1 ? 'File' : `Broken #${brokenIdx}`;
          pushWrappedField(content, lbl, `${ch.path}${brokenTag}`, innerW, theme.err);
        } else if (ch.isSymlink) {
          symIdx++;
          const symTag = ch.symlinkTarget ? ` [symlink -> ${ch.symlinkTarget}]` : ' [symlink]';
          const lbl = copyHashes.length === 1 ? 'File' : `Link #${symIdx}`;
          pushWrappedField(content, lbl, `${ch.path}${symTag}${verSuffix}${shortH}`, innerW, theme.accent2);
        } else {
          physIdx++;
          const lbl = physIdx === 1 ? 'File' : `Copy #${physIdx}`;
          const copyColor = physIdx === 1 ? theme.muted : dupStatus === 'identical' ? theme.warn : theme.accent2;
          pushWrappedField(content, lbl, `${ch.path}${verSuffix}${shortH}`, innerW, copyColor);
        }
      }
    } else {
      for (let i = 0; i < allPaths.length; i++) {
        const copyColor = i === 0 ? theme.muted : dupStatus === 'identical' ? theme.warn : theme.accent2;
        pushWrappedField(content, i === 0 ? 'File' : `Copy #${i + 1}`, allPaths[i], innerW, copyColor);
      }
    }
    if (sk.description) {
      content.push('');
      for (const l of wrapText(sk.description, Math.max(10, innerW - 2))) {
        content.push(' ' + theme.subtle(l));
      }
    }
    if (!isPopup) {
      content.push('');
      if (dupStatus === 'identical' && removableDupCopies.length > 0) {
        content.push(fitActionHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'd', label: 'rm dup', style: theme.warn }], innerW));
      } else if (dupStatus === 'override') {
        content.push(fitActionHints([{ key: 'f', label: 'resolve', style: theme.accent2 }, { key: 'v', label: 'view diff', short: 'diff', style: theme.accent2 }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'Enter', label: 'actions' }], innerW));
      } else {
        content.push(fitActionHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'X', label: 'uninstall', style: theme.warn }, { key: 'Enter', label: 'actions' }], innerW));
      }
    }
  } else if (selectedItem.kind === 'rule') {
    const r = selectedItem.rule || {};
    const copyHashes = Array.isArray(r.copyHashes) ? r.copyHashes : [];
    const dupStatus = resolveSkillDuplicateStatus(selectedItem, copyHashes.length > 1);
    content.push(` ${c.bold(theme.accent(sanitizeText(r.fileName || selectedItem.name)))} ${theme.muted('· rule')}`);
    content.push(sep);
    content.push(kvRow('Harness', theme.text(sanitizeText(r.harness || formatHarnessLabel(selectedItem.harnessId))), innerW));
    content.push(
      kvRow(
        'Scope',
        r.isLocal
          ? theme.warn('workspace (local)')
          : r.scope === 'workspace'
            ? theme.accent2('workspace')
            : theme.subtle(sanitizeText(r.scope || 'global')),
        innerW
      )
    );
    if (r.format) {
      content.push(kvRow('Format', theme.subtle(sanitizeText(r.format)), innerW));
    }
    if (r.deprecated) {
      pushWrappedField(
        content,
        'Warning',
        r.deprecationNote || 'Legacy .cursorrules is deprecated; migrate to .cursor/rules/*.mdc.',
        innerW,
        theme.warn
      );
    }
    if (r.format === 'cursor-mdc' || r.frontmatter) {
      content.push(kvRow('Always', r.alwaysApply ? theme.accent2('yes') : theme.muted('no'), innerW));
      if (Array.isArray(r.globs) && r.globs.length > 0) {
        pushWrappedField(content, 'Globs', r.globs.join(', '), innerW, theme.subtle);
      }
      if (r.description) {
        pushWrappedField(content, 'Desc', r.description, innerW, theme.text);
      }
    }
    const estTok = typeof r.estimatedTokens === 'number' ? r.estimatedTokens : Math.ceil((r.sizeBytes || 0) / 4);
    content.push(kvRow('Size', theme.text(`${formatBytes(r.sizeBytes || 0)} (~${estTok} tok)`), innerW));
    content.push(kvRow('Modified', theme.subtle(formatDateTime(r.modifiedAt, r.mtimeMs)), innerW));
    if (r.contentHash) {
      content.push(kvRow('SHA-256', theme.muted(String(r.contentHash).slice(0, 12)), innerW));
    }
    if (dupStatus === 'identical' && copyHashes.length > 1) {
      content.push(kvRow('Copies', theme.accent2(`${icons.dup} matching (${copyHashes.length})`), innerW));
      for (const l of wrapText(`Matching content across ${copyHashes.length} harness locations (kept per harness)`, Math.max(10, innerW - 2))) {
        content.push(' ' + theme.muted(l));
      }
    } else if (dupStatus === 'override' && copyHashes.length > 1) {
      content.push(kvRow('Copies', theme.accent2(`${icons.auto} override (modified)`), innerW));
      for (const l of wrapText('Customized override — press [v] to view diff', Math.max(10, innerW - 2))) {
        content.push(' ' + theme.accent2(l));
      }
    }
    pushWrappedField(content, 'Path', r.path || selectedItem.path || '—', innerW, theme.muted);
    if (copyHashes.length > 1) {
      for (let i = 1; i < copyHashes.length; i++) {
        const ch = copyHashes[i];
        const shortH = ch.hash ? ` [${String(ch.hash).slice(0, 8)}]` : '';
        pushWrappedField(
          content,
          `Copy #${i + 1}`,
          `${ch.path} (${ch.scope || 'copy'})${shortH}`,
          innerW,
          dupStatus === 'identical' ? theme.warn : theme.accent2
        );
      }
    }
    if (!isPopup) {
      content.push('');
      if (dupStatus === 'override') {
        content.push(fitActionHints([{ key: 'v', label: 'view diff', short: 'diff', style: theme.accent2 }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'Enter', label: 'actions' }], innerW));
      } else {
        content.push(fitActionHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'Enter', label: 'actions' }], innerW));
      }
    }
  } else if (selectedItem.kind === 'shell') {
    content.push(...renderShellInspector(selectedItem, innerW, { sep, kvRow, isPopup }));
  } else if (selectedItem.kind === 'hook') {
    const h = selectedItem.hook || {};
    const kindLabel = sanitizeText(h.kind || 'hook');
    content.push(` ${c.bold(theme.accent2(sanitizeText(h.name || selectedItem.name)))} ${theme.muted(`· ${kindLabel}`)}`);
    content.push(sep);
    content.push(kvRow('Status', renderRowStatusBadge(selectedItem), innerW));
    content.push(kvRow('Harness', theme.text(formatHarnessLabel(selectedItem.harnessId)), innerW));
    content.push(
      kvRow(
        'Scope',
        h.scope === 'Workspace' ? theme.accent2('Workspace') : theme.subtle(sanitizeText(h.scope || 'Global')),
        innerW
      )
    );
    if (h.event) {
      content.push(kvRow('Event', theme.accent(sanitizeText(h.event)), innerW));
    }
    content.push(kvRow('Enabled', h.enabled === false ? theme.muted('disabled') : theme.ok('enabled'), innerW));
    const dupNote = formatHookDuplicateNote(h);
    if (dupNote) {
      pushWrappedField(content, 'Duplicate', dupNote, innerW, theme.warn);
    }
    if (h.command) {
      pushWrappedField(content, 'Command', h.command, innerW, h.broken ? theme.err : theme.subtle);
    }
    if (h.broken) {
      pushWrappedField(content, 'Warning', h.issue || 'Referenced local hook script not found on disk', innerW, theme.err);
    }
    if (h.path) {
      pushWrappedField(content, 'Path', h.path, innerW, theme.muted);
    }
    if (!isPopup) {
      content.push('');
      content.push(fitActionHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'Enter', label: 'actions' }], innerW));
    }
  }

  if (selectedItem.kind === 'statusline') {
    const sl = selectedItem.statusline || {};
    content.push(` ${c.bold(theme.accent(sanitizeText(sl.key || selectedItem.name)))} ${theme.muted('· statusline')}`);
    content.push(sep);
    content.push(kvRow('Status', renderRowStatusBadge(selectedItem), innerW));
    content.push(kvRow('Harness', theme.text(formatHarnessLabel(selectedItem.harnessId)), innerW));
    content.push(kvRow('Scope', sl.scope === 'Workspace' ? theme.accent2('Workspace') : theme.subtle(sanitizeText(sl.scope || 'Global')), innerW));
    if (Array.isArray(sl.segments) && sl.segments.length) {
      pushWrappedField(content, 'Segments', sl.segments.join(', '), innerW, theme.accent);
    }
    if (sl.command) pushWrappedField(content, 'Command', sl.command, innerW, sl.broken ? theme.err : theme.subtle);
    else if (sl.detail) pushWrappedField(content, 'Value', sl.detail, innerW, theme.subtle);
    if (sl.broken) pushWrappedField(content, 'Warning', sl.issue || 'Referenced statusline script or command not found', innerW, theme.err);
    if (sl.path) pushWrappedField(content, 'Path', sl.path, innerW, theme.muted);
    if (!isPopup) {
      content.push('');
      pushWrappedField(content, 'Sync', 'hm statusline sync --dry-run', innerW, theme.muted);
      content.push(fitActionHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'Enter', label: 'actions' }], innerW));
    }
  }

  // Scrollable Inspector / Popup viewport
  const popupFooterRows = isPopup ? 2 : 0;
  const bodyCap = Math.max(1, innerH - popupFooterRows);
  const maxScroll = Math.max(0, content.length - bodyCap);
  const scrollOff = Math.max(0, Math.min(Math.floor(Number(state?.inspectorScroll) || 0), maxScroll));
  const sliced = content.slice(scrollOff, scrollOff + bodyCap);
  if (isPopup) {
    while (sliced.length < bodyCap) sliced.push('');
    sliced.push(sep, popupFooterLine);
  }
  const rightTitle = maxScroll > 0
    ? theme.muted(`${scrollOff + 1}-${Math.min(content.length, scrollOff + bodyCap)}/${content.length}${isPopup ? '' : ' [ ]'}`)
    : '';

  if (hitMap) hitMap.inspectorMaxScroll = maxScroll;
  const scrollbar =
    maxScroll > 0
      ? { offset: scrollOff, visible: bodyCap, total: content.length }
      : null;

  return renderBox({
    title: boxTitle,
    rightTitle,
    width: w,
    height: h,
    content: sliced.slice(0, innerH),
    focused: isPopup,
    dimInactive: !isPopup,
    scrollbar,
  });
}

/**
 * Pure helper building the Enter Action Palette for any Ecosystem item.
 * Keeps auth files strictly protected/redacted (never offers raw auth content).
 */
export function buildEcosystemActionMenu(item, callbacks = {}) {
  if (!item) return null;
  const cb = callbacks || {};
  const actions = [];
  const title = sanitizeText(item.name || 'Ecosystem Item');
  let subtitle = `${item.kind} · ${sanitizeText(item.source || '—')}`;

  if (item.kind === 'config') {
    const cfg = item.config || {};
    const cFiles = Array.isArray(cfg.configFiles) ? cfg.configFiles : [];
    const existing = cFiles.filter((f) => f.exists);
    subtitle = `config & auth · ${cfg.hasAuth ? 'auth ok' : 'no auth'} · ${cfg.hasConfig ? 'cfg ok' : 'no cfg'}`;

    // Multi-file preview & open selection (auth files stay protected/redacted)
    for (const f of existing) {
      const base = path.basename(f.path || '');
      const lbl = sanitizeText(f.label || base);
      if (f.isAuth) {
        actions.push({
          id: `preview-auth:${f.path}`,
          label: `Preview ${lbl} [protected]`,
          hint: '[v] redacted metadata',
          run: () => cb.onPreview?.({ ...item, name: `${item.name} · ${base}`, path: f.path, isAuth: true, file: f }),
        });
        actions.push({
          id: `reveal-auth:${f.path}`,
          tier: 'more',
          label: `Reveal folder for ${base} [protected]`,
          hint: path.dirname(f.path),
          run: () => (cb.onOpenFolder || cb.onOpen)?.(f.path, { reveal: true, isAuth: true, item }),
        });
      } else {
        actions.push({
          id: `preview:${f.path}`,
          label: `Preview ${lbl}`,
          hint: '[v] safe summary',
          run: () => cb.onPreview?.({ ...item, name: `${item.name} · ${base}`, path: f.path, isAuth: false, file: f }),
        });
        actions.push({
          id: `open:${f.path}`,
          tier: 'more',
          label: `Open ${lbl}`,
          hint: `[o] ${base}`,
          run: () => cb.onOpen?.(f.path, { isAuth: false, item }),
        });
      }
    }

    if (existing.length === 0 && cb.onInstallInDiscover) {
      actions.push({
        id: 'discover',
        label: `Find ${title} in Discover`,
        hint: '[i] install',
        run: () => cb.onInstallInDiscover?.({ kind: 'cli', query: cfg.name || cfg.id, item }),
      });
    }

    if (item.path) {
      actions.push({
        id: 'copy-path',
        tier: 'more',
        label: 'Copy primary path',
        hint: item.path,
        run: () => cb.onCopyPath?.(item.path, item),
      });
    }
  } else if (item.kind === 'mcp-group') {
    const g = item.mcpGroup || {};
    const entries = Array.isArray(g.entries) ? g.entries : [];
    subtitle = `MCP matrix · ${g.transport || 'stdio'} · ${(g.harnesses || []).length} harness(es)`;

    const seenConfigs = new Set();
    for (const e of entries) {
      if (!e?.configPath || seenConfigs.has(e.configPath)) continue;
      seenConfigs.add(e.configPath);
      const srcLabel = sanitizeText(e.source || formatHarnessLabel(normalizeHarnessId(e.harnessId)));
      const base = path.basename(e.configPath);
      actions.push({
        id: `preview:${e.configPath}`,
        label: `Preview ${srcLabel} config`,
        hint: '[v] redacted',
        run: () => cb.onPreview?.({ ...item, kind: 'mcp', name: `${e.name} (${srcLabel})`, path: e.configPath, mcp: e }),
      });
      actions.push({
        id: `open:${e.configPath}`,
        tier: 'more',
        label: `Open ${srcLabel} config`,
        hint: `[o] ${base}`,
        run: () => cb.onOpen?.(e.configPath, { item }),
      });
    }

    if ((g.brokenCount || 0) > 0 || item.hasIssue) {
      actions.push({
        id: 'discover',
        label: `Find ${title} in Discover`,
        hint: '[i] install / fix',
        run: () => cb.onInstallInDiscover?.({ kind: 'mcp', query: g.displayName || g.canonicalName, item }),
      });
    }

    const firstPath = entries[0]?.configPath || item.path;
    if (firstPath) {
      actions.push({
        id: 'copy-path',
        tier: 'more',
        label: 'Copy config path',
        hint: firstPath,
        run: () => cb.onCopyPath?.(firstPath, item),
      });
    }
  } else if (item.kind === 'mcp') {
    const s = item.mcp || {};
    subtitle = `MCP · ${sanitizeText(s.source || '—')} · ${sanitizeText(s.transport || 'stdio')}`;

    if (s.configPath) {
      actions.push({
        id: 'preview',
        label: 'Preview config (secrets redacted)',
        hint: '[v]',
        run: () => cb.onPreview?.(item),
      });
      actions.push({
        id: 'open',
        tier: 'more',
        label: 'Open config file',
        hint: `[o] ${path.basename(s.configPath)}`,
        run: () => cb.onOpen?.(s.configPath, { item }),
      });
    }
    if (item.hasIssue) {
      actions.push({
        id: 'discover',
        label: `Install / repair ${title} in Discover`,
        hint: '[i]',
        run: () => cb.onInstallInDiscover?.({ kind: 'mcp', query: s.name || item.name, item }),
      });
    }
    if (s.configPath) {
      actions.push({
        id: 'copy-config',
        tier: 'more',
        label: 'Copy config path',
        hint: s.configPath,
        run: () => cb.onCopyPath?.(s.configPath, item),
      });
    }
    if (s.resolvedPath) {
      actions.push({
        id: 'copy-bin',
        tier: 'more',
        label: 'Copy executable path',
        hint: s.resolvedPath,
        run: () => cb.onCopyPath?.(s.resolvedPath, item),
      });
    }
  } else if (item.kind === 'lsp') {
    const l = item.lsp || {};
    const isBroken = Boolean(l.broken || l.status === 'broken' || l.status === 'missing');
    const isWsRel = Boolean(l.workspaceRelative || l.status === 'workspace-relative');
    const isOffPath = !isBroken && !isWsRel && !l.inPath;
    const verTag = item.versionLabel || formatLspVersion(l);
    subtitle = `LSP${verTag ? ` ${verTag}` : ''} · ${sanitizeText(l.language || 'LSP')} · ${isBroken ? 'missing' : isWsRel ? 'workspace-relative' : l.inPath ? 'on PATH' : 'off PATH'}`;

    if (l.configPath) {
      actions.push({
        id: 'preview',
        label: 'Preview LSP config summary',
        hint: '[v]',
        run: () => cb.onPreview?.(item),
      });
      actions.push({
        id: 'open-config',
        tier: 'more',
        label: 'Open LSP config file',
        hint: `[o] ${path.basename(l.configPath)}`,
        run: () => cb.onOpen?.(l.configPath, { item }),
      });
    }
    if (isOffPath && l.path) {
      const binDir = path.dirname(l.path);
      actions.push({
        id: 'add-path',
        label: 'Add binary directory to User PATH',
        hint: `[p] ${binDir}`,
        run: () => cb.onAddToPath?.(binDir, item),
      });
    }
    if (isBroken) {
      actions.push({
        id: 'discover',
        label: `Install ${title} in Discover`,
        hint: '[i]',
        run: () => cb.onInstallInDiscover?.({ kind: 'lsp', query: l.name || l.command || item.name, item }),
      });
    }
    if (l.path && !isBroken) {
      actions.push({
        id: 'open-folder',
        tier: 'more',
        label: 'Open binary folder',
        hint: `[o] ${path.dirname(l.path)}`,
        run: () => (cb.onOpenFolder || cb.onOpen)?.(l.path, { reveal: true, item }),
      });
    }
    const copyTarget = (!isBroken && l.path) || l.configPath || item.path;
    if (copyTarget) {
      actions.push({
        id: 'copy-path',
        tier: 'more',
        label: 'Copy path',
        hint: copyTarget,
        run: () => cb.onCopyPath?.(copyTarget, item),
      });
    }
  } else if (item.kind === 'skill') {
    const sk = item.skill || {};
    const allPaths = Array.isArray(sk.paths) && sk.paths.length ? sk.paths : item.path ? [item.path] : [];
    const scopes = Array.isArray(sk.scopes) ? sk.scopes : [];
    const locInfo = classifySkillLocations(sk);
    const dupStatus = resolveSkillDuplicateStatus(item, locInfo.physicalCopyCount > 1);
    const verTag = item.versionLabel || formatSkillVersion(sk);
    subtitle = `skill${verTag ? ` ${verTag}` : ''} · ${formatCompactScopes(scopes)}`;

    const copyRecords =
      Array.isArray(sk.copyHashes) && sk.copyHashes.length > 0
        ? sk.copyHashes.filter((c) => typeof c?.path === 'string' && c.path.trim())
        : allPaths.map((p, idx) => ({ path: p, scope: scopes[idx] || null }));
    const validRecords = copyRecords.filter((rec) => !rec?.isDanglingSymlink);
    const physicalRecords = validRecords.filter((rec) => !rec?.isSymlink);
    const symlinkRecords = validRecords.filter((rec) => Boolean(rec?.isSymlink));
    const primaryOpenPath = physicalRecords[0]?.path || validRecords[0]?.path || null;

    if (primaryOpenPath) {
      actions.push({
        id: 'preview',
        label: dupStatus === 'override' ? 'View diff / preview SKILL.md' : 'Preview SKILL.md',
        hint: '[v]',
        run: () => cb.onPreview?.(item),
      });
      if (dupStatus === 'override' && typeof cb.onResolveSkillDrift === 'function') {
        actions.push({
          id: 'resolve-drift',
          rank: 0,
          label: 'Resolve skill drift (link, copy or keep)',
          hint: '[f]',
          run: () => cb.onResolveSkillDrift(item),
        });
      }
      actions.push({
        id: 'open',
        tier: 'more',
        label: 'Open SKILL.md',
        hint: `[o] ${path.basename(primaryOpenPath)}`,
        run: () => cb.onOpen?.(primaryOpenPath, { item }),
      });
    }

    const isRemovableGlobalCopy = (rec) => {
      const sc = String(rec?.scope || '').trim().toLowerCase();
      return !sc.startsWith('workspace');
    };

    // Never offer valid symlinks, symlink-referenced physical copies, or unverified large copies for duplicate deletion (#257)
    const removableDupCopies =
      dupStatus === 'identical' || dupStatus === 'override' ? getRemovableSkillDuplicateCopies(sk) : [];
    if (removableDupCopies.length > 0) {
      const rmVerb = dupStatus === 'override' ? 'Remove override copy' : 'Remove duplicate copy';
      for (const rec of removableDupCopies) {
        const dupPath = rec.path;
        const scopeHint = rec.scope ? compactScopeName(rec.scope) : path.basename(path.dirname(path.dirname(dupPath)));
        actions.push({
          id: `remove-dup:${dupPath}`,
          destructive: true,
          label: `${rmVerb} (${sanitizeText(scopeHint)})`,
          hint: '[d] confirm',
          run: () => cb.onRemoveSkillCopy?.(dupPath, item),
        });
      }
    } else if (
      locInfo.physicalCopyCount <= 1 &&
      physicalRecords.length === 1 &&
      symlinkRecords.length === 0 &&
      !physicalRecords[0].referencedBySymlink &&
      isRemovableGlobalCopy(physicalRecords[0])
    ) {
      actions.push({
        id: `remove-skill:${physicalRecords[0].path}`,
        destructive: true,
        label: 'Remove unused skill copy',
        hint: '[d] confirm',
        run: () => cb.onRemoveSkillCopy?.(physicalRecords[0].path, item),
      });
    }

    const copyPathTarget = primaryOpenPath || allPaths[0] || null;
    if (copyPathTarget) {
      actions.push({
        id: 'copy-path',
        tier: 'more',
        label: 'Copy SKILL.md path',
        hint: copyPathTarget,
        run: () => cb.onCopyPath?.(copyPathTarget, item),
      });
    }
  } else if (item.kind === 'rule') {
    const r = item.rule || {};
    subtitle = `rule · ${sanitizeText(r.harness || '—')} (${sanitizeText(r.scope || 'global')})`;

    if (r.path || item.path) {
      const target = r.path || item.path;
      actions.push({
        id: 'preview',
        label: `Preview ${sanitizeText(r.fileName || path.basename(target))}`,
        hint: '[v]',
        run: () => cb.onPreview?.(item),
      });
      actions.push({
        id: 'open',
        tier: 'more',
        label: `Open ${sanitizeText(r.fileName || path.basename(target))}`,
        hint: `[o] ${path.basename(target)}`,
        run: () => cb.onOpen?.(target, { item }),
      });
      actions.push({
        id: 'open-folder',
        tier: 'more',
        label: 'Open containing folder',
        hint: path.dirname(target),
        run: () => (cb.onOpenFolder || cb.onOpen)?.(target, { reveal: true, item }),
      });
      actions.push({
        id: 'copy-path',
        tier: 'more',
        label: 'Copy path',
        hint: target,
        run: () => cb.onCopyPath?.(target, item),
      });
    }
  } else if (item.kind === 'shell') {
    subtitle = `shell profile · ${sanitizeText(item.shell?.shell || '—')}`;
    actions.push(...buildShellActionMenuEntries(item, cb));
  } else if (item.kind === 'hook' || item.kind === 'statusline') {
    const h = item.hook || item.statusline || {};
    subtitle = item.kind === 'statusline'
      ? `statusline · ${formatHarnessLabel(item.harnessId)} (${sanitizeText(h.scope || 'Global')})`
      : `${sanitizeText(h.kind || 'hook')} · ${formatHarnessLabel(item.harnessId)} (${sanitizeText(h.scope || 'Global')})`;
    const target = h.path || item.path;
    if (target) {
      actions.push({
        id: 'preview',
        label: `Preview ${sanitizeText(path.basename(target))}`,
        hint: '[v] redacted',
        run: () => cb.onPreview?.(item),
      });
      actions.push({
        id: 'open',
        tier: 'more',
        label: `Open ${sanitizeText(path.basename(target))}`,
        hint: `[o] ${path.basename(target)}`,
        run: () => cb.onOpen?.(target, { item }),
      });
      actions.push({
        id: 'open-folder',
        tier: 'more',
        label: 'Open containing folder',
        hint: path.dirname(target),
        run: () => (cb.onOpenFolder || cb.onOpen)?.(target, { reveal: true, item }),
      });
      actions.push({
        id: 'copy-path',
        tier: 'more',
        label: 'Copy path',
        hint: target,
        run: () => cb.onCopyPath?.(target, item),
      });
    }
  }

  return {
    title,
    subtitle,
    selected: 0,
    actions,
  };
}

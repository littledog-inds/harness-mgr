// Pure Ecosystem metadata, harness normalization, formatting, and duplicate-status helpers.
// Zero filesystem or network I/O.

import { sanitizeText } from '../../ansi.js';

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

export const HARNESS_ORDER = [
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

export const HARNESS_LABELS = {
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

export const HARNESS_SHORT = {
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

export function normalizeHarnessId(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const key = raw.trim().toLowerCase();
  return SOURCE_TO_HARNESS_ID[key] || key.replace(/\s+/g, '-');
}

export function formatHarnessLabel(id) {
  if (!id || id === 'all') return 'All Tools';
  return HARNESS_LABELS[id] || sanitizeText(id);
}

export function formatHarnessShort(id) {
  if (!id) return '—';
  return HARNESS_SHORT[id] || sanitizeText(id);
}

export function inferSkillHarnessIds(scopes = []) {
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

export function compactScopeName(scope) {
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

export function formatSkillVersion(sk) {
  const raw = sk?.version || sk?.installedVersion || null;
  return formatSkillVersionTag(raw);
}

export function formatLspVersion(l) {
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

export function formatShortDate(modifiedAt, mtimeMs) {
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

export function formatDateTime(modifiedAt, mtimeMs) {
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

export function getInstalledHarnessIdSet(state) {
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

export function isMcpEntryDisabled(entry) {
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

export function getSelectedIndex(state, listLength, opts = {}) {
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

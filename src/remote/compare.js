// Cross-machine environment comparison engine and redacted unified diff formatter (#669).

import { c } from '../ansi.js';
import { stripAnsi } from '../text.js';
import { computeRedactedLineDiff, renderUnifiedDiff } from '../diff.js';
import { redactPayloadDeep } from '../mcp-server.js';
import { isAuthOrSecretPath, redactFileTextForWire } from './data-rpc.js';

export const COMPARE_SCHEMA_VERSION = 1;

export const COMPARE_CATEGORIES = Object.freeze([
  { id: 'harnesses', label: 'Harnesses', group: 'tools', textBacked: false },
  { id: 'utilities', label: 'Utilities', group: 'tools', textBacked: false },
  { id: 'lsps', label: 'LSPs', group: 'tools', textBacked: false },
  { id: 'apps', label: 'Desktop Apps', group: 'tools', textBacked: false },
  { id: 'mcps', label: 'MCP Servers', group: 'mcps', textBacked: false },
  { id: 'skills', label: 'Skills', group: 'skills', textBacked: false },
  { id: 'statuslines', label: 'Statuslines', group: 'statuslines', textBacked: true },
  { id: 'rules', label: 'Global Rules', group: 'rules', textBacked: true },
  { id: 'configs', label: 'Configs', group: 'configs', textBacked: true },
  { id: 'shellProfiles', label: 'Shell Profiles', group: 'shell', textBacked: true },
]);

export const COMPARE_STATUSES = Object.freeze(['all', 'drifted', 'remote-only', 'local-only', 'in-sync']);

const CATEGORY_ALIASES = Object.freeze({
  all: null,
  tools: ['harnesses', 'utilities', 'lsps', 'apps'],
  tool: ['harnesses', 'utilities', 'lsps', 'apps'],
  harness: ['harnesses'],
  harnesses: ['harnesses'],
  cli: ['harnesses'],
  utility: ['utilities'],
  utilities: ['utilities'],
  utils: ['utilities'],
  lsp: ['lsps'],
  lsps: ['lsps'],
  app: ['apps'],
  apps: ['apps'],
  desktop: ['apps'],
  mcp: ['mcps'],
  mcps: ['mcps'],
  skill: ['skills'],
  skills: ['skills'],
  statusline: ['statuslines'],
  statuslines: ['statuslines'],
  rule: ['rules'],
  rules: ['rules'],
  config: ['configs'],
  configs: ['configs'],
  shell: ['shellProfiles'],
  shells: ['shellProfiles'],
  shellprofile: ['shellProfiles'],
  shellprofiles: ['shellProfiles'],
  'shell-profiles': ['shellProfiles'],
});

const STATUS_ORDER = Object.freeze({
  drifted: 0,
  'remote-only': 1,
  'local-only': 2,
  'in-sync': 3,
});

/**
 * Parse a comma-separated category filter string into canonical category IDs, or `null` for all.
 *
 * @param {string | string[] | null | undefined} raw
 * @returns {{ ok: boolean, categories?: string[] | null, error?: string }}
 */
export function parseCompareCategories(raw) {
  if (raw === null || raw === undefined) return { ok: true, categories: null };
  const tokens = (Array.isArray(raw) ? raw : String(raw).split(','))
    .map((s) => String(s || '').trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) {
    const valid = ['all', 'tools', 'harnesses', 'utilities', 'lsps', 'apps', 'mcps', 'skills', 'statuslines', 'rules', 'configs', 'shell'];
    return { ok: false, error: `Compare target filter cannot be empty. Expected one of: ${valid.join(', ')}.` };
  }
  if (tokens.includes('all')) return { ok: true, categories: null };
  const out = new Set();
  for (const tok of tokens) {
    if (!Object.hasOwn(CATEGORY_ALIASES, tok)) {
      const valid = ['all', 'tools', 'harnesses', 'utilities', 'lsps', 'apps', 'mcps', 'skills', 'statuslines', 'rules', 'configs', 'shell'];
      return { ok: false, error: `Unknown compare category "${tok}". Expected one of: ${valid.join(', ')}.` };
    }
    for (const id of CATEGORY_ALIASES[tok] || []) out.add(id);
  }
  return { ok: true, categories: [...out] };
}

function summarizeSide(category, item) {
  if (!item) return null;
  if (category === 'harnesses' || category === 'utilities' || category === 'lsps' || category === 'apps') {
    return item.version ? `v${item.version}` : 'installed';
  }
  if (category === 'mcps') {
    const target = item.origin || item.command || item.transport || 'configured';
    const harnesses = Array.isArray(item.harnesses) && item.harnesses.length ? ` [${item.harnesses.join(',')}]` : '';
    return `${item.transport || 'stdio'}:${target}${harnesses}`;
  }
  if (category === 'skills') {
    const ver = item.version ? `v${item.version}` : item.fingerprint ? `#${item.fingerprint.slice(0, 8)}` : 'installed';
    const scopes = Array.isArray(item.scopes) && item.scopes.length ? ` (${item.scopes.join(',')})` : '';
    return `${ver}${scopes}`;
  }
  if (category === 'statuslines') {
    const segs = Array.isArray(item.segments) && item.segments.length ? item.segments.join(',') : item.format || 'configured';
    return `${segs} #${String(item.fingerprint || '').slice(0, 8)}`;
  }
  if (category === 'shellProfiles') {
    const envCount = Array.isArray(item.aiEnvNames) ? item.aiEnvNames.length : 0;
    const pathCount = Array.isArray(item.pathAdditions) ? item.pathAdditions.length : 0;
    return `${pathCount} PATH · ${envCount} AI env · #${String(item.fingerprint || '').slice(0, 8)}`;
  }
  return `#${String(item.fingerprint || '').slice(0, 8)}${item.bytes ? ` (${item.bytes}B)` : ''}`;
}

function detectDriftReason(category, localItem, remoteItem) {
  if (category === 'harnesses' || category === 'utilities' || category === 'lsps' || category === 'apps') {
    const lv = String(localItem.version || '').trim();
    const rv = String(remoteItem.version || '').trim();
    if (lv !== rv) return 'version';
    return null;
  }
  if (category === 'mcps') {
    const reasons = [];
    if ((localItem.transport || '') !== (remoteItem.transport || '')) reasons.push('transport');
    if ((localItem.command || '') !== (remoteItem.command || '')) reasons.push('command');
    if ((localItem.origin || '') !== (remoteItem.origin || '')) reasons.push('origin');
    if (Boolean(localItem.enabled) !== Boolean(remoteItem.enabled)) reasons.push('enabled');
    const lh = (localItem.harnesses || []).join(',');
    const rh = (remoteItem.harnesses || []).join(',');
    if (lh !== rh) reasons.push('harnesses');
    if (reasons.length === 0 && localItem.fingerprint !== remoteItem.fingerprint) reasons.push('config');
    return reasons.length > 1 ? 'multiple' : reasons[0] || null;
  }
  if (category === 'skills') {
    const lv = String(localItem.version || '').trim();
    const rv = String(remoteItem.version || '').trim();
    if (lv && rv && lv !== rv) return 'version';
    if (localItem.fingerprint && remoteItem.fingerprint && localItem.fingerprint !== remoteItem.fingerprint) return 'content';
    const ls = (localItem.scopes || []).join(',');
    const rs = (remoteItem.scopes || []).join(',');
    if (ls && rs && ls !== rs) return 'scopes';
    return null;
  }
  if ((localItem.fingerprint || '') !== (remoteItem.fingerprint || '')) return 'content';
  return null;
}

/**
 * Compute a strictly redacted unified diff for a text-backed compared item.
 * Re-applies redaction on both sides so secrets can never render even if an input was unredacted.
 *
 * @param {string} category
 * @param {Record<string, any> | null} localItem
 * @param {Record<string, any> | null} remoteItem
 * @param {{ maxLines?: number }} [opts]
 */
export function buildCompareItemDiff(category, localItem, remoteItem, opts = {}) {
  const displayPath = localItem?.displayPath || remoteItem?.displayPath || localItem?.name || remoteItem?.name || '';
  if (displayPath && isAuthOrSecretPath(displayPath)) return null;
  const hasLocalText = typeof localItem?.content === 'string';
  const hasRemoteText = typeof remoteItem?.content === 'string';
  if (!hasLocalText && !hasRemoteText) return null;

  const isShell = category === 'shellProfiles';
  const leftText = hasLocalText
    ? redactFileTextForWire(localItem.content, { filePath: displayPath, isShell }).text
    : '';
  const rightText = hasRemoteText
    ? redactFileTextForWire(remoteItem.content, { filePath: displayPath, isShell }).text
    : '';

  const maxLines = Number.isInteger(opts.maxLines) && opts.maxLines > 0 ? opts.maxLines : 300;
  const diffRes = computeRedactedLineDiff(leftText, rightText, {
    contextLines: 3,
    maxLines,
    filePath: displayPath,
  });

  if (diffRes.identical) {
    return {
      identical: true,
      added: 0,
      removed: 0,
      truncated: false,
      unifiedLines: [],
    };
  }

  const rawRendered = renderUnifiedDiff(diffRes, {
    leftLabel: `local:${displayPath || 'file'}`,
    rightLabel: `remote:${displayPath || 'file'}`,
    color: false,
  });
  const unifiedLines = rawRendered.map((line) => stripAnsi(String(line))).slice(0, maxLines);
  const stats = diffRes.stats || { added: 0, removed: 0 };
  return {
    identical: false,
    added: Number(stats.added) || 0,
    removed: Number(stats.removed) || 0,
    truncated: Boolean(diffRes.truncated || rawRendered.length > maxLines),
    unifiedLines,
  };
}

function stripRawContentFromSide(item) {
  if (!item || typeof item !== 'object') return null;
  const { content: _content, ...rest } = item;
  return rest;
}

/**
 * Compare a local redacted inventory snapshot against a remote redacted inventory snapshot.
 *
 * @param {Record<string, any>} localSnapshot
 * @param {Record<string, any>} remoteSnapshot
 * @param {{ categories?: string[] | null, includeDiffs?: boolean, maxDiffLines?: number, targetLabel?: string }} [opts]
 * @feature remote-control
 * @feature secret-redaction
 * @boundary Compares two strictly redacted host inventory snapshots across tools, skills, MCPs, statuslines, global rules, configs, and shell profiles, emitting only redacted unified diffs and excluding protected auth paths.
 */
export function compareInventories(localSnapshot, remoteSnapshot, opts = {}) {
  const allowedCategories = Array.isArray(opts.categories) && opts.categories.length > 0 ? new Set(opts.categories) : null;
  const includeDiffs = opts.includeDiffs !== false;
  const maxDiffLines = opts.maxDiffLines || 300;

  /** @type {Array<Record<string, any>>} */
  const items = [];
  /** @type {Record<string, { total: number, drifted: number, remoteOnly: number, localOnly: number, inSync: number }>} */
  const byCategory = {};

  for (const cat of COMPARE_CATEGORIES) {
    if (allowedCategories && !allowedCategories.has(cat.id)) continue;
    const localList = Array.isArray(localSnapshot?.[cat.id]) ? localSnapshot[cat.id] : [];
    const remoteList = Array.isArray(remoteSnapshot?.[cat.id]) ? remoteSnapshot[cat.id] : [];

    const localMap = new Map();
    for (const entry of localList) {
      if (!entry || typeof entry !== 'object' || !entry.key) continue;
      if (entry.displayPath && isAuthOrSecretPath(entry.displayPath)) continue;
      localMap.set(String(entry.key), entry);
    }
    const remoteMap = new Map();
    for (const entry of remoteList) {
      if (!entry || typeof entry !== 'object' || !entry.key) continue;
      if (entry.displayPath && isAuthOrSecretPath(entry.displayPath)) continue;
      remoteMap.set(String(entry.key), entry);
    }

    const keys = [...new Set([...localMap.keys(), ...remoteMap.keys()])].sort((a, b) => a.localeCompare(b));
    const catStats = { total: 0, drifted: 0, remoteOnly: 0, localOnly: 0, inSync: 0 };

    for (const key of keys) {
      const localItem = localMap.get(key) || null;
      const remoteItem = remoteMap.get(key) || null;
      let status;
      let driftReason = null;
      if (localItem && !remoteItem) {
        status = 'local-only';
        catStats.localOnly += 1;
      } else if (!localItem && remoteItem) {
        status = 'remote-only';
        catStats.remoteOnly += 1;
      } else {
        driftReason = detectDriftReason(cat.id, localItem, remoteItem);
        if (driftReason) {
          status = 'drifted';
          catStats.drifted += 1;
        } else {
          status = 'in-sync';
          catStats.inSync += 1;
        }
      }
      catStats.total += 1;

      const diff =
        includeDiffs && cat.textBacked && status !== 'in-sync'
          ? buildCompareItemDiff(cat.id, localItem, remoteItem, { maxLines: maxDiffLines })
          : null;

      items.push({
        id: `${cat.id}:${key}`,
        category: cat.id,
        categoryLabel: cat.label,
        group: cat.group,
        key,
        name: String(remoteItem?.name || localItem?.name || key),
        displayPath: remoteItem?.displayPath || localItem?.displayPath || null,
        status,
        driftReason,
        localSummary: summarizeSide(cat.id, localItem),
        remoteSummary: summarizeSide(cat.id, remoteItem),
        local: stripRawContentFromSide(localItem),
        remote: stripRawContentFromSide(remoteItem),
        ...(remoteItem?.content !== undefined && cat.textBacked ? { remoteContent: redactFileTextForWire(remoteItem.content, { filePath: remoteItem.displayPath || '', isShell: cat.id === 'shellProfiles' }).text } : {}),
        hasDiff: Boolean(diff && !diff.identical && diff.unifiedLines.length > 0),
        diff,
      });
    }
    byCategory[cat.id] = catStats;
  }

  items.sort(
    (a, b) =>
      (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) ||
      a.category.localeCompare(b.category) ||
      a.name.localeCompare(b.name)
  );

  const groups = {
    drifted: items.filter((i) => i.status === 'drifted'),
    remoteOnly: items.filter((i) => i.status === 'remote-only'),
    localOnly: items.filter((i) => i.status === 'local-only'),
    inSync: items.filter((i) => i.status === 'in-sync'),
  };

  const report = {
    schemaVersion: COMPARE_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    redacted: true,
    local: localSnapshot?.host || { label: 'Local' },
    remote: {
      ...(remoteSnapshot?.host || { label: 'Remote' }),
      ...(opts.targetLabel ? { target: opts.targetLabel } : {}),
    },
    summary: {
      total: items.length,
      drifted: groups.drifted.length,
      remoteOnly: groups.remoteOnly.length,
      localOnly: groups.localOnly.length,
      inSync: groups.inSync.length,
      byCategory,
    },
    groups,
    items,
  };

  return redactPayloadDeep(report);
}

/**
 * Filter comparison items by status, category/group, and optional search query.
 *
 * @param {Record<string, any>} report
 * @param {{ status?: string, category?: string | null, query?: string }} [opts]
 */
export function filterCompareItems(report, { status = 'all', category = 'all', query = '' } = {}) {
  const list = Array.isArray(report?.items) ? report.items : [];
  const catParsed = parseCompareCategories(category);
  const catSet = catParsed.ok && catParsed.categories ? new Set(catParsed.categories) : null;
  const q = String(query || '').trim().toLowerCase();
  return list.filter((it) => {
    if (status && status !== 'all' && it.status !== status) return false;
    if (catSet && !catSet.has(it.category)) return false;
    if (q) {
      const hay = `${it.id} ${it.name} ${it.category} ${it.displayPath || ''} ${it.localSummary || ''} ${it.remoteSummary || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function formatDiffBlockLines(item) {
  const lines = [];
  if (!item?.diff || !Array.isArray(item.diff.unifiedLines) || item.diff.unifiedLines.length === 0) return lines;
  lines.push(c.bold(`  Diff: ${item.categoryLabel} · ${item.name}${item.displayPath ? ` (${item.displayPath})` : ''}`));
  for (const line of item.diff.unifiedLines) {
    if (line.startsWith('+') && !line.startsWith('+++')) lines.push(`    ${c.green(line)}`);
    else if (line.startsWith('-') && !line.startsWith('---')) lines.push(`    ${c.red(line)}`);
    else if (line.startsWith('@@')) lines.push(`    ${c.cyan(line)}`);
    else lines.push(`    ${c.gray(line)}`);
  }
  if (item.diff.truncated) lines.push(c.yellow('    ... diff truncated ...'));
  return lines;
}

/**
 * Render a human-readable CLI report grouping Drifted, Remote-only, Local-only, and In Sync items,
 * plus optional redacted unified diffs.
 *
 * @param {Record<string, any>} report
 * @param {{ showDiff?: boolean, diffTarget?: string | null, showInSync?: boolean }} [opts]
 * @returns {string}
 */
export function formatCompareReportText(report, { showDiff = false, diffTarget = null, showInSync = false } = {}) {
  const lines = [];
  const localLabel = report?.local?.label || report?.local?.osFamily || 'Local';
  const remoteLabel = report?.remote?.target
    ? `${report?.remote?.label || 'Remote'} (${report.remote.target})`
    : report?.remote?.label || 'Remote';
  const s = report?.summary || { total: 0, drifted: 0, remoteOnly: 0, localOnly: 0, inSync: 0 };

  lines.push(c.bold(c.cyan(`Cross-Machine Compare: ${localLabel} <-> ${remoteLabel}`)));
  lines.push(
    `  Summary: ${c.yellow(`${s.drifted} drifted`)} · ${c.cyan(`${s.remoteOnly} remote-only`)} · ${c.magenta(`${s.localOnly} local-only`)} · ${c.green(`${s.inSync} in sync`)} (${s.total} total)`
  );

  const renderSection = (title, colorFn, badge, list, formatter) => {
    if (!list || list.length === 0) return;
    lines.push('');
    lines.push(c.bold(colorFn(`${title} (${list.length}):`)));
    for (const item of list) {
      lines.push(`  ${colorFn(badge)} ${c.gray(`[${item.categoryLabel}]`)} ${c.bold(item.name)} — ${formatter(item)}`);
    }
  };

  renderSection('Version / Content Drift', c.yellow, '~', report?.groups?.drifted, (it) => {
    const reason = it.driftReason ? ` (${it.driftReason})` : '';
    return `local: ${it.localSummary || '-'}  |  remote: ${it.remoteSummary || '-'}${reason}`;
  });
  renderSection('Only Remote', c.cyan, '+', report?.groups?.remoteOnly, (it) => it.remoteSummary || 'present');
  renderSection('Only Local', c.magenta, '-', report?.groups?.localOnly, (it) => it.localSummary || 'present');

  if (showInSync && report?.groups?.inSync?.length) {
    renderSection('In Sync', c.green, '=', report.groups.inSync, (it) => it.localSummary || 'match');
  } else if (s.inSync > 0) {
    lines.push('');
    lines.push(c.gray(`In Sync: ${s.inSync} item(s) match across both machines.`));
  }

  if (showDiff || diffTarget) {
    const needle = String(diffTarget || '').trim().toLowerCase();
    const diffItems = (report?.items || []).filter((it) => {
      if (!it.hasDiff) return false;
      if (!needle) return it.status === 'drifted' || Boolean(diffTarget);
      return (
        it.id.toLowerCase().includes(needle) ||
        it.key.toLowerCase().includes(needle) ||
        it.name.toLowerCase().includes(needle) ||
        String(it.displayPath || '').toLowerCase().includes(needle)
      );
    });
    lines.push('');
    if (diffItems.length === 0) {
      lines.push(
        c.gray(
          needle
            ? `No redacted diff matched "${diffTarget}".`
            : 'No drifted text configs, rules, statuslines, or shell profiles to diff.'
        )
      );
    } else {
      lines.push(c.bold(c.cyan(`Redacted Unified Diffs (${diffItems.length}):`)));
      for (const item of diffItems) {
        lines.push(...formatDiffBlockLines(item));
      }
    }
  }

  return lines.join('\n');
}

// Pure Ecosystem row construction, filtering, querying, and sorting.

import path from 'node:path';
import { memoDerived } from '../derived.js';
import { skillIssueStatus } from '../skill-size.js';
import { buildShellProfileRows } from '../shell-profiles.js';
import { groupMcpServers, normalizeTransport } from '../../ecosystem/mcp.js';
import { classifySkillLocations } from '../../ecosystem/shared.js';
import {
  formatCompactScopes,
  formatHarnessLabel,
  formatHarnessShort,
  formatLspVersion,
  formatSkillVersion,
  getInstalledHarnessIdSet,
  inferSkillHarnessIds,
  isMcpEntryDisabled,
  normalizeHarnessId,
  resolveSkillDuplicateStatus,
} from './meta.js';

function appendMcpGroupRows(rows, eco) {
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
}

function appendMcpFlatRows(rows, eco) {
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

function appendSkillRows(rows, eco) {
  for (const sk of eco.skills || []) {
    const scopes = Array.isArray(sk.scopes) ? sk.scopes : [];
    const paths = Array.isArray(sk.paths) && sk.paths.length > 0 ? sk.paths : sk.path ? [sk.path] : [];
    const hIds = inferSkillHarnessIds(scopes);
    const locInfo = classifySkillLocations(sk);
    const hasDangling = Boolean(sk.hasDanglingSymlink || locInfo.danglingCount > 0);
    const hasMultiCopies = locInfo.physicalCopyCount > 1;
    const dupStatus = resolveSkillDuplicateStatus(sk, hasMultiCopies);
    const compactScopes = formatCompactScopes(scopes);
    const versionLabel = formatSkillVersion(sk);
    rows.push({
      key: `skill:${sk.id || sk.name}`,
      kind: 'skill',
      name: sk.name || sk.id || 'unknown',
      harnessId: hIds[0] || 'agents',
      harnessIds: hIds.length ? hIds : ['agents'],
      ...skillIssueStatus(sk, locInfo.danglingCount, hasDangling, dupStatus),
      hasDanglingSymlink: hasDangling,
      danglingCount: locInfo.danglingCount,
      symlinkCount: locInfo.symlinkCount,
      physicalCopyCount: locInfo.physicalCopyCount,
      duplicateStatus: dupStatus,
      versionLabel,
      path: sk.path || paths[0] || null,
      isAuth: false,
      source: compactScopes,
      subtitle: versionLabel ? `${versionLabel} · ${compactScopes}` : compactScopes,
      detail: sk.description || '',
      skill: sk,
    });
  }
}

function appendLspRows(rows, eco) {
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
}

function appendConfigRows(rows, eco, installedSet, hideUnconfigured) {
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
}

function appendRuleRows(rows, eco) {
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
}

function appendHookAndStatuslineRows(rows, state, eco, hideUnconfigured) {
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

  // Shell startup profiles (#668): values never reach state, only names and PATH additions.
  rows.push(...buildShellProfileRows(state?.shellProfiles));

  // Statuslines across Claude Code, Codex, Gemini CLI, OpenCode, and Hermes (#667)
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
}

export function buildBaseEcosystemRows(state) {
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
  if (groupedMcp) appendMcpGroupRows(rows, eco);
  else appendMcpFlatRows(rows, eco);
  appendSkillRows(rows, eco);
  appendLspRows(rows, eco);
  appendConfigRows(rows, eco, installedSet, hideUnconfigured);
  appendRuleRows(rows, eco);
  appendHookAndStatuslineRows(rows, state, eco, hideUnconfigured);

  if (pivot) {
    return rows.filter((row) => {
      if (row.harnessId === pivot) return true;
      if (Array.isArray(row.harnessIds) && row.harnessIds.includes(pivot)) return true;
      return false;
    });
  }

  return rows;
}

export function filterBySection(rows, sectionId) {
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
      row.isLargeSkill ? 'large skill bloated' : null,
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
  } else if (row.statusline) {
    const sl = row.statusline; // the command and script make `/ccstatusline` find its row (#813)
    fields.push(sl.command, sl.scriptPath, sl.provider, sl.format, sl.scope, sl.issue, ...(Array.isArray(sl.segments) ? sl.segments : []));
  }
  return fields.some((v) => v && String(v).toLowerCase().includes(q));
}

function sortEcosystemItems(rows, sortId) {
  const list = [...rows];
  const kindRank = { 'mcp-group': 0, mcp: 0, skill: 1, lsp: 2, config: 3, rule: 4, hook: 5, shell: 6, statusline: 7 };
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

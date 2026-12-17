// Pure Ecosystem Enter Action Palette builders.
// Keeps auth files strictly protected/redacted (never offers raw auth content).

import path from 'node:path';
import { sanitizeText } from '../../ansi.js';
import { classifySkillLocations, getRemovableSkillDuplicateCopies } from '../../ecosystem/shared.js';
import { buildShellActionMenuEntries } from '../shell-profiles.js';
import {
  compactScopeName,
  formatCompactScopes,
  formatHarnessLabel,
  formatLspVersion,
  formatSkillVersion,
  normalizeHarnessId,
  resolveSkillDuplicateStatus,
} from './meta.js';

function appendFileActions(actions, item, cb, target, fileName, previewHint) {
  if (!target) return;
  const label = sanitizeText(fileName || path.basename(target));
  actions.push({ id: 'preview', label: `Preview ${label}`, hint: previewHint, run: () => cb.onPreview?.(item) });
  actions.push({ id: 'open', tier: 'more', label: `Open ${label}`, hint: `[o] ${path.basename(target)}`, run: () => cb.onOpen?.(target, { item }) });
  actions.push({
    id: 'open-folder',
    tier: 'more',
    label: 'Open containing folder',
    hint: path.dirname(target),
    run: () => (cb.onOpenFolder || cb.onOpen)?.(target, { reveal: true, item }),
  });
  actions.push({ id: 'copy-path', tier: 'more', label: 'Copy path', hint: target, run: () => cb.onCopyPath?.(target, item) });
}

function appendConfigActions(actions, item, cb, title) {
  const cfg = item.config || {};
  const cFiles = Array.isArray(cfg.configFiles) ? cfg.configFiles : [];
  const existing = cFiles.filter((f) => f.exists);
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
    actions.push({ id: 'copy-path', tier: 'more', label: 'Copy primary path', hint: item.path, run: () => cb.onCopyPath?.(item.path, item) });
  }
  return `config & auth · ${cfg.hasAuth ? 'auth ok' : 'no auth'} · ${cfg.hasConfig ? 'cfg ok' : 'no cfg'}`;
}

function appendMcpGroupActions(actions, item, cb, title) {
  const g = item.mcpGroup || {};
  const entries = Array.isArray(g.entries) ? g.entries : [];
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
    actions.push({ id: 'copy-path', tier: 'more', label: 'Copy config path', hint: firstPath, run: () => cb.onCopyPath?.(firstPath, item) });
  }
  return `MCP matrix · ${g.transport || 'stdio'} · ${(g.harnesses || []).length} harness(es)`;
}

function appendMcpActions(actions, item, cb, title) {
  const s = item.mcp || {};
  if (s.configPath) {
    actions.push({ id: 'preview', label: 'Preview config (secrets redacted)', hint: '[v]', run: () => cb.onPreview?.(item) });
    actions.push({ id: 'open', tier: 'more', label: 'Open config file', hint: `[o] ${path.basename(s.configPath)}`, run: () => cb.onOpen?.(s.configPath, { item }) });
  }
  if (item.hasIssue) {
    actions.push({ id: 'discover', label: `Install / repair ${title} in Discover`, hint: '[i]', run: () => cb.onInstallInDiscover?.({ kind: 'mcp', query: s.name || item.name, item }) });
  }
  if (s.configPath) actions.push({ id: 'copy-config', tier: 'more', label: 'Copy config path', hint: s.configPath, run: () => cb.onCopyPath?.(s.configPath, item) });
  if (s.resolvedPath) actions.push({ id: 'copy-bin', tier: 'more', label: 'Copy executable path', hint: s.resolvedPath, run: () => cb.onCopyPath?.(s.resolvedPath, item) });
  return `MCP · ${sanitizeText(s.source || '—')} · ${sanitizeText(s.transport || 'stdio')}`;
}

function appendLspActions(actions, item, cb, title) {
  const l = item.lsp || {};
  const isBroken = Boolean(l.broken || l.status === 'broken' || l.status === 'missing');
  const isWsRel = Boolean(l.workspaceRelative || l.status === 'workspace-relative');
  const isOffPath = !isBroken && !isWsRel && !l.inPath;
  const verTag = item.versionLabel || formatLspVersion(l);
  if (l.configPath) {
    actions.push({ id: 'preview', label: 'Preview LSP config summary', hint: '[v]', run: () => cb.onPreview?.(item) });
    actions.push({ id: 'open-config', tier: 'more', label: 'Open LSP config file', hint: `[o] ${path.basename(l.configPath)}`, run: () => cb.onOpen?.(l.configPath, { item }) });
  }
  if (isOffPath && l.path) {
    const binDir = path.dirname(l.path);
    actions.push({ id: 'add-path', label: 'Add binary directory to User PATH', hint: `[p] ${binDir}`, run: () => cb.onAddToPath?.(binDir, item) });
  }
  if (isBroken) {
    actions.push({ id: 'discover', label: `Install ${title} in Discover`, hint: '[i]', run: () => cb.onInstallInDiscover?.({ kind: 'lsp', query: l.name || l.command || item.name, item }) });
  }
  if (l.path && !isBroken) {
    actions.push({ id: 'open-folder', tier: 'more', label: 'Open binary folder', hint: `[o] ${path.dirname(l.path)}`, run: () => (cb.onOpenFolder || cb.onOpen)?.(l.path, { reveal: true, item }) });
  }
  const copyTarget = (!isBroken && l.path) || l.configPath || item.path;
  if (copyTarget) actions.push({ id: 'copy-path', tier: 'more', label: 'Copy path', hint: copyTarget, run: () => cb.onCopyPath?.(copyTarget, item) });
  return `LSP${verTag ? ` ${verTag}` : ''} · ${sanitizeText(l.language || 'LSP')} · ${isBroken ? 'missing' : isWsRel ? 'workspace-relative' : l.inPath ? 'on PATH' : 'off PATH'}`;
}

function appendSkillActions(actions, item, cb) {
  const sk = item.skill || {};
  const allPaths = Array.isArray(sk.paths) && sk.paths.length ? sk.paths : item.path ? [item.path] : [];
  const scopes = Array.isArray(sk.scopes) ? sk.scopes : [];
  const locInfo = classifySkillLocations(sk);
  const dupStatus = resolveSkillDuplicateStatus(item, locInfo.physicalCopyCount > 1);
  const verTag = item.versionLabel || formatSkillVersion(sk);

  const copyRecords =
    Array.isArray(sk.copyHashes) && sk.copyHashes.length > 0
      ? sk.copyHashes.filter((c) => typeof c?.path === 'string' && c.path.trim())
      : allPaths.map((p, idx) => ({ path: p, scope: scopes[idx] || null }));
  const validRecords = copyRecords.filter((rec) => !rec?.isDanglingSymlink);
  const physicalRecords = validRecords.filter((rec) => !rec?.isSymlink);
  const symlinkRecords = validRecords.filter((rec) => Boolean(rec?.isSymlink));
  const primaryOpenPath = physicalRecords[0]?.path || validRecords[0]?.path || null;

  if (primaryOpenPath) {
    actions.push({ id: 'preview', label: dupStatus === 'override' ? 'View diff / preview SKILL.md' : 'Preview SKILL.md', hint: '[v]', run: () => cb.onPreview?.(item) });
    if (dupStatus === 'override' && typeof cb.onResolveSkillDrift === 'function') {
      actions.push({ id: 'resolve-drift', rank: 0, label: 'Resolve skill drift (link, copy or keep)', hint: '[f]', run: () => cb.onResolveSkillDrift(item) });
    }
    actions.push({ id: 'open', tier: 'more', label: 'Open SKILL.md', hint: `[o] ${path.basename(primaryOpenPath)}`, run: () => cb.onOpen?.(primaryOpenPath, { item }) });
  }

  const isRemovableGlobalCopy = (rec) => !String(rec?.scope || '').trim().toLowerCase().startsWith('workspace');
  // Never offer valid symlinks, symlink-referenced physical copies, or unverified large copies for duplicate deletion (#257)
  const removableDupCopies = dupStatus === 'identical' || dupStatus === 'override' ? getRemovableSkillDuplicateCopies(sk) : [];
  if (removableDupCopies.length > 0) {
    const rmVerb = dupStatus === 'override' ? 'Remove override copy' : 'Remove duplicate copy';
    for (const rec of removableDupCopies) {
      const dupPath = rec.path;
      const scopeHint = rec.scope ? compactScopeName(rec.scope) : path.basename(path.dirname(path.dirname(dupPath)));
      actions.push({ id: `remove-dup:${dupPath}`, destructive: true, label: `${rmVerb} (${sanitizeText(scopeHint)})`, hint: '[d] confirm', run: () => cb.onRemoveSkillCopy?.(dupPath, item) });
    }
  } else if (
    locInfo.physicalCopyCount <= 1 &&
    physicalRecords.length === 1 &&
    symlinkRecords.length === 0 &&
    !physicalRecords[0].referencedBySymlink &&
    isRemovableGlobalCopy(physicalRecords[0])
  ) {
    actions.push({ id: `remove-skill:${physicalRecords[0].path}`, destructive: true, label: 'Remove unused skill copy', hint: '[d] confirm', run: () => cb.onRemoveSkillCopy?.(physicalRecords[0].path, item) });
  }

  const copyPathTarget = primaryOpenPath || allPaths[0] || null;
  if (copyPathTarget) actions.push({ id: 'copy-path', tier: 'more', label: 'Copy SKILL.md path', hint: copyPathTarget, run: () => cb.onCopyPath?.(copyPathTarget, item) });
  return `skill${verTag ? ` ${verTag}` : ''} · ${formatCompactScopes(scopes)}`;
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

  if (item.kind === 'config') subtitle = appendConfigActions(actions, item, cb, title);
  else if (item.kind === 'mcp-group') subtitle = appendMcpGroupActions(actions, item, cb, title);
  else if (item.kind === 'mcp') subtitle = appendMcpActions(actions, item, cb, title);
  else if (item.kind === 'lsp') subtitle = appendLspActions(actions, item, cb, title);
  else if (item.kind === 'skill') subtitle = appendSkillActions(actions, item, cb);
  else if (item.kind === 'rule') {
    const r = item.rule || {};
    subtitle = `rule · ${sanitizeText(r.harness || '—')} (${sanitizeText(r.scope || 'global')})`;
    appendFileActions(actions, item, cb, r.path || item.path, r.fileName, '[v]');
  } else if (item.kind === 'shell') {
    subtitle = `shell profile · ${sanitizeText(item.shell?.shell || '—')}`;
    actions.push(...buildShellActionMenuEntries(item, cb));
  } else if (item.kind === 'hook' || item.kind === 'statusline') {
    const h = item.hook || item.statusline || {};
    subtitle = item.kind === 'statusline'
      ? `statusline · ${formatHarnessLabel(item.harnessId)} (${sanitizeText(h.scope || 'Global')})`
      : `${sanitizeText(h.kind || 'hook')} · ${formatHarnessLabel(item.harnessId)} (${sanitizeText(h.scope || 'Global')})`;
    appendFileActions(actions, item, cb, h.path || item.path, null, '[v] redacted');
  }

  return { title, subtitle, selected: 0, actions };
}

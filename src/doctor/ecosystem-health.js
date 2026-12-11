// Doctor submodule: ecosystem-health.js

import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { realpathSafe } from '../fs-safe.js';
import { classifySkillLocations, formatSkillLocationBreakdown } from '../ecosystem/shared.js';
import { isShellSafeSkillName } from '../doctor-tier3.js';
import { collectWindowsMcpIssues } from './mcp.js';
import { collectHookHygieneIssues } from './hooks.js';
import { collectLspUnwiredItems } from './lsp-unwired.js';

/**
 * Inspect ecosystem scan results for broken MCP servers, Windows MCP hygiene,
 * broken/off-PATH LSP binaries, broken/duplicate/hygiene hooks, and duplicate skills.
 */
export function checkEcosystemHealth(ecosystem, opts = {}) {
  const items = [];
  const brokenMcps = [];
  const brokenLsps = [];
  const offPathLsps = [];
  const brokenHooks = [];
  const duplicateSkills = [];
  const windowsMcpIssues = [];
  const hookHygieneIssues = [];

  if (!ecosystem || typeof ecosystem !== 'object') {
    return { items, brokenMcps, brokenLsps, offPathLsps, brokenHooks, duplicateSkills, windowsMcpIssues, hookHygieneIssues };
  }

  for (const s of ecosystem.mcpServers || []) {
    if (!s || typeof s !== 'object') continue;
    if (s.enabled === false || s.disabled === true || s.status === 'disabled') continue;
    const isBroken = Boolean(s.broken || s.commandMissing || s.urlMissing || s.status === 'broken');
    if (!isBroken) continue;
    brokenMcps.push(s);

    const sourceLabel = s.source || s.harnessId || 'unknown';
    const reason = s.urlMissing
      ? `MCP server "${s.name}" is configured with a remote transport (${s.transport || 'http'}) but has no endpoint URL.`
      : s.malformedCommand
        ? `MCP server "${s.name}" has a malformed command entry in ${sourceLabel} config.`
        : `MCP server "${s.name}" command (${s.command || 'missing'}) was not found on PATH.`;

    items.push({
      key: `mcp-broken:${s.harnessId || sourceLabel}:${s.projectPath ? `${s.projectPath}:` : ''}${s.name}`,
      kind: 'mcp-broken',
      severity: 'error',
      title: `MCP ${s.name} (${sourceLabel})`,
      subtitle: s.urlMissing ? 'missing URL' : 'missing bin',
      detail: reason,
      harness: s.harnessId || sourceLabel,
      path: s.configPath || null,
      sizeBytes: 0,
      mcp: s,
      discoverQuery: s.name,
      actions: ['open-config', 'preview', 'discover'],
    });
  }

  for (const l of ecosystem.lsps || []) {
    if (!l || typeof l !== 'object') continue;
    const isBroken = Boolean(l.broken || l.status === 'broken');
    if (isBroken) {
      brokenLsps.push(l);
      const discoverQuery =
        l.command && l.command !== '(unparsed command)' ? l.command : l.name;
      items.push({
        key: `lsp-broken:${l.id || l.name}`,
        kind: 'lsp-broken',
        severity: 'error',
        title: `LSP ${l.name}`,
        subtitle: l.healthError ? 'failed health check' : 'missing bin',
        detail: l.healthError
          ? `${l.command || l.name} is installed but its version check failed (${l.healthError}).`
          : `Configured LSP binary (${l.command || l.name}) is missing or not executable (${l.source || 'config'}).`,
        harness: Array.isArray(l.configuredIn) && l.configuredIn[0] ? l.configuredIn[0] : null,
        path: l.configPath || l.path || null,
        sizeBytes: 0,
        lsp: l,
        discoverQuery,
        actions: ['install-lsp', 'discover', 'open-config', 'preview'],
      });
    } else if (!l.inPath && !l.workspaceRelative && l.path) {
      offPathLsps.push(l);
      const addPathDir = opts.platform === 'win32' ? path.win32.dirname(l.path) : path.dirname(l.path);
      const discoverQuery = l.command || l.name;
      items.push({
        key: `lsp-off-path:${l.id || l.name}`,
        kind: 'lsp-off-path',
        severity: 'warn',
        title: `LSP ${l.name} off PATH`,
        subtitle: 'off PATH',
        detail: `Installed at ${l.path}, but ${addPathDir} is not in PATH.`,
        harness: Array.isArray(l.configuredIn) && l.configuredIn[0] ? l.configuredIn[0] : null,
        path: l.path,
        sizeBytes: 0,
        lsp: l,
        addPathDir,
        discoverQuery,
        actions: ['add-path', 'discover'],
      });
    }
  }

  // #631: installed catalog LSPs that a detected harness does not use.
  items.push(...collectLspUnwiredItems(ecosystem.lsps, { homeDir: opts.homeDir, installedHarnessIds: opts.installedHarnessIds }));

  const duplicateHookGroups = new Map();
  for (const h of ecosystem.hooks || []) {
    if (!h || typeof h !== 'object') continue;
    if (h.enabled === false || h.disabled === true || h.status === 'disabled') continue;
    const isBroken = Boolean(h.broken || h.status === 'broken');
    if (isBroken) {
      brokenHooks.push(h);
      const harnessLabel = h.harness || h.harnessId || 'unknown';
      const issueText = h.issue || 'Hook script is missing, invalid, or not executable.';
      items.push({
        key: `hook-broken:${h.id || `${harnessLabel}:${h.name}`}`,
        kind: 'hook-broken',
        severity: 'error',
        title: `Hook ${h.name || h.event || 'unnamed'} (${harnessLabel})`,
        subtitle: /not executable/i.test(issueText)
          ? 'not executable'
          : /invalid|parse|json|toml/i.test(issueText)
            ? 'invalid config'
            : 'broken hook',
        detail: `${issueText}${h.command ? ` — ${h.command}` : ''}`,
        harness: harnessLabel,
        path: h.path || null,
        sizeBytes: 0,
        hook: h,
        actions: h.path ? ['open-config', 'preview'] : [],
      });
    } else if (h.duplicateStatus === 'identical' && Array.isArray(h.paths) && h.paths.length > 1) {
      const harnessLabel = h.harness || h.harnessId || 'unknown';
      const locMap = new Map();
      for (const rawP of [...h.paths, ...(h.path ? [h.path] : [])]) {
        if (typeof rawP !== 'string' || !rawP) continue;
        const norm = normalizeFsPath(rawP);
        if (!norm || locMap.has(norm)) continue;
        locMap.set(norm, rawP);
      }
      if (locMap.size <= 1) continue;

      const hashes = Array.isArray(h.copyHashes)
        ? [...new Set(h.copyHashes.map((c) => c?.hash).filter((x) => typeof x === 'string' && x.length > 0))].sort()
        : [];
      const contentSig =
        hashes.length > 0
          ? `hash:${hashes.join(',')}`
          : typeof h.command === 'string' && h.command
            ? `cmd:${h.command}`
            : '';
      const sortedNormPaths = [...locMap.keys()].sort().join('\0');
      const groupKey = `${harnessLabel}\0${h.kind || 'hook'}\0${h.event || ''}\0${String(h.name || '').toLowerCase()}\0${contentSig}\0${sortedNormPaths}`;

      let group = duplicateHookGroups.get(groupKey);
      if (!group) {
        group = { representative: h, harnessLabel, locations: new Map() };
        duplicateHookGroups.set(groupKey, group);
      }
      for (const [norm, rawP] of locMap.entries()) {
        if (!group.locations.has(norm)) group.locations.set(norm, rawP);
      }
    }
  }

  const usedHookDupKeys = new Set();
  for (const group of duplicateHookGroups.values()) {
    const h = group.representative;
    const locations = [...group.locations.values()];
    if (locations.length <= 1) continue;
    const primaryPath = h.path || locations[0] || null;
    const baseKey = `hook-dup:${h.id || `${group.harnessLabel}:${h.name}`}`;
    let key = baseKey;
    let suffix = 2;
    while (usedHookDupKeys.has(key)) {
      key = `${baseKey}:${suffix++}`;
    }
    usedHookDupKeys.add(key);
    items.push({
      key,
      kind: 'hook-duplicate',
      severity: 'warn',
      title: `Hook ${h.name || h.event || 'unnamed'} (identical duplicate)`,
      subtitle: 'identical',
      detail: `Identical hook defined in ${locations.length} locations (${locations.join(', ')}).`,
      harness: group.harnessLabel,
      path: primaryPath,
      paths: locations,
      sizeBytes: 0,
      hook: { ...h, paths: locations },
      actions: primaryPath ? ['open-config', 'preview'] : [],
    });
  }

  const seenDanglingSkillKeys = new Set();
  for (const sk of ecosystem.skills || []) {
    if (!sk || typeof sk !== 'object') continue;
    const paths = Array.isArray(sk.paths) ? sk.paths : [];
    const scopes = Array.isArray(sk.scopes) ? sk.scopes : [];
    const locInfo = classifySkillLocations(sk);

    // Emit explicit error diagnostics for any dangling/broken skill symlinks (#257)
    for (const dl of locInfo.danglingLocations) {
      const linkPath = typeof dl?.path === 'string' && dl.path.trim() ? dl.path : null;
      if (!linkPath) continue;
      // Key by canonical physical entry (resolved parent + unresolved link basename) to deduplicate aliased roots/dirs.
      const canonicalLinkPath = typeof dl?.realPath === 'string' && dl.realPath.trim() ? dl.realPath : linkPath;
      const normLink = normalizeFsPath(canonicalLinkPath);
      const danglingKey = `instruction-hygiene:dangling-symlink:${normLink}`;
      if (seenDanglingSkillKeys.has(danglingKey)) continue;
      seenDanglingSkillKeys.add(danglingKey);
      const isLoop = dl.danglingReason === 'loop';
      const targetNote = dl.symlinkTarget
        ? isLoop
          ? ` (cycles via ${dl.symlinkTarget})`
          : ` (points to missing target ${dl.symlinkTarget})`
        : isLoop
          ? ''
          : ' (target does not exist)';
      const detail = isLoop
        ? `${linkPath} is a circular symlink loop or exceeds max symlink depth${targetNote}. Break the symlink cycle or replace it with a valid target.`
        : `${linkPath} is a dangling skill symlink${targetNote}. Remove the broken symlink or recreate/relink its target.`;
      items.push({
        key: danglingKey,
        kind: 'instruction-hygiene',
        severity: 'error',
        title: `Dangling skill symlink: ${sk.name || path.basename(linkPath)}`,
        subtitle: isLoop ? 'symlink loop' : 'broken symlink',
        detail,
        harness: null,
        path: linkPath,
        symlinkTarget: dl.symlinkTarget || null,
        sizeBytes: 0,
        skill: sk,
        actions: ['open-config'],
      });
    }

    if (paths.length < 2 && scopes.length < 2 && locInfo.validLocations.length < 2) continue;

    // Distinguish symlink-shared skills resolving to the same canonical realpath from redundant physical copies.
    const distinctPhysical = new Set();
    if (locInfo.validLocations.length > 0) {
      for (const rec of locInfo.validLocations) {
        const candidate = rec?.realPath || (rec?.path ? realpathSafe(rec.path) || rec.path : null);
        if (candidate) distinctPhysical.add(normalizeFsPath(candidate));
      }
    } else if (!Array.isArray(sk.copyHashes) || sk.copyHashes.length === 0) {
      for (const p of paths) {
        const candidate = realpathSafe(p) || p;
        if (candidate) distinctPhysical.add(normalizeFsPath(candidate));
      }
    }
    const physicalCount =
      typeof sk.physicalCopyCount === 'number'
        ? sk.physicalCopyCount
        : distinctPhysical.size > 0
          ? distinctPhysical.size
          : locInfo.danglingCount > 0
            ? 0
            : Math.max(paths.length, scopes.length);
    if (physicalCount < 2) continue;

    const breakdown = formatSkillLocationBreakdown(sk);
    const locationSummary =
      breakdown.text || `${physicalCount} copies: ${scopes.join(', ')}`;
    const primaryPath = breakdown.countedCopies[0]?.path || paths[0] || null;
    const status = sk.duplicateStatus || (sk.isDuplicate ? 'identical' : null);
    if (status === 'identical') {
      duplicateSkills.push(sk);
      const symlinkNote = breakdown.sharedSymlinkCount > 0 ? ' (valid symlinks are preserved)' : '';
      items.push({
        key: `skill-dup:${sk.name}`,
        kind: 'skill-duplicate',
        severity: 'warn',
        title: `Skill ${sk.name} (identical duplicate)`,
        subtitle: 'identical',
        detail: `Matching SKILL.md across ${locationSummary} — check companion files before deduplicating${symlinkNote}.`,
        harness: null,
        path: primaryPath,
        sizeBytes: 0,
        skill: sk,
        actions: primaryPath ? ['symlink-skill-dup', 'remove-skill-dup', 'preview'] : [],
      });
    } else if (status === 'override') {
      duplicateSkills.push(sk);
      items.push({
        key: `skill-override:${sk.name}`,
        kind: 'skill-override',
        severity: 'info',
        title: `Skill ${sk.name} (customized override)`,
        subtitle: 'override (modified)',
        detail: isShellSafeSkillName(sk.name)
          ? `Customized local override across ${locationSummary} — press [f] in Doctor or run \`hm skills sync ${sk.name}\` to resolve (\`hm skills --diff ${sk.name}\` compares the copies).`
          : `Customized local override across ${locationSummary} — press [f] in Doctor to resolve, or [v] in Ecosystem to compare the copies.`,
        harness: null,
        path: primaryPath,
        sizeBytes: 0,
        skill: sk,
        actions: primaryPath ? ['preview', 'open-config'] : [],
      });
    }
  }

  const winMcp = collectWindowsMcpIssues(ecosystem, opts);
  windowsMcpIssues.push(...winMcp.issues);
  items.push(...winMcp.items);

  const hookHygiene = collectHookHygieneIssues(ecosystem, opts);
  hookHygieneIssues.push(...hookHygiene.issues);
  items.push(...hookHygiene.items);

  return {
    items,
    brokenMcps,
    brokenLsps,
    offPathLsps,
    brokenHooks,
    duplicateSkills,
    windowsMcpIssues,
    hookHygieneIssues,
  };
}

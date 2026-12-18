// Doctor submodule: ecosystem-health.js

import { collectHmLauncherIssues } from './mcp-hm.js';
import { effectiveMcpRecords } from '../opencode-mcp.js';
import { fixableInstructionLink } from './dangling-links.js';
import { inferSkillHarnessFromScopeOrPath } from './dangling-preview.js';
import { largeSkillFindings } from '../skill-overlap.js';
import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { realpathSafe } from '../fs-safe.js';
import { classifySkillLocations, formatSkillLocationBreakdown } from '../ecosystem/shared.js';
import { isShellSafeSkillName, redactDoctorText } from '../doctor-tier3.js';
import { classifySkillPluginCacheCopies } from '../skill-roots.js';
import { buildReadOnlyPluginCacheDuplicateItems, buildReadOnlyPluginCacheOverrideItem } from './plugin-cache-skills.js';
import { evaluateSkillDuplicateCopies } from './skill-tree.js';
import { collectWindowsMcpIssues } from './mcp.js';
import { collectHookHygieneIssues } from './hooks.js';
import { collectLspUnwiredItems } from './lsp-unwired.js';
import { collectHookHealthItems } from './hook-health.js';
import { collectStatuslineDoctorItems } from '../statusline/doctor.js';

/**
 * Build the Doctor diagnostic item for a multi-copy skill whose `SKILL.md` matched (`status === 'identical'`).
 * Uses the shared tree comparison pipeline from `skill-tree.js` so Doctor never advertises a Tier 2
 * `confirm-with-diff` `"identical duplicate"` when `planSkillDuplicateFix` would refuse it (#919).
 */
function buildIdenticalSkillDoctorItem(sk, locationSummary, primaryPath, breakdown, opts, pluginCacheDuplicates) {
  const evalRes = evaluateSkillDuplicateCopies(sk, {
    fallbackPath: primaryPath,
    platform: opts.platform,
    homeDir: opts.homeDir,
    localAppDataDir: opts.localAppDataDir,
    allowedSkillRoots: opts.allowedSkillRoots,
    requireTrustedRoots: Boolean(opts.homeDir),
  });
  if (evalRes.verdict === 'noop') return null;

  const pluginInfo = classifySkillPluginCacheCopies(sk);
  const isPluginCacheOnly =
    Boolean(evalRes.readOnlyPluginCache) ||
    (evalRes.verdict === 'unverified-synthetic' && pluginInfo.onlyPluginCacheDuplicate);

  if (evalRes.verdict === 'companion-diff') {
    const editableCompanionDiffs = Number(evalRes.editableCompanionDiffCount || 0);
    if (editableCompanionDiffs === 0 && (isPluginCacheOnly || pluginInfo.onlyPluginCacheConflict)) {
      return buildReadOnlyPluginCacheOverrideItem(sk, locationSummary, primaryPath, { companionDiffers: true });
    }
    return {
      key: `skill-override:${sk.name}`,
      kind: 'skill-override',
      severity: 'info',
      title: `Skill ${sk.name} (companion files differ)`,
      subtitle: 'companion files differ',
      detail: isShellSafeSkillName(sk.name)
        ? `Matching SKILL.md but companion files differ across ${locationSummary} — press [f] in Doctor or run \`hm skills sync ${sk.name}\` to resolve (\`hm skills --diff ${sk.name}\` compares the copies).`
        : `Matching SKILL.md but companion files differ across ${locationSummary} — press [f] in Doctor to resolve, or [v] in Ecosystem to compare the copies.`,
      harness: null,
      path: primaryPath,
      sizeBytes: 0,
      companionDiffers: true,
      skill: sk,
      actions: primaryPath ? ['preview', 'open-config'] : [],
    };
  }

  const symlinkNote = breakdown.sharedSymlinkCount > 0 ? ' (valid symlinks are preserved)' : '';
  if (isPluginCacheOnly) {
    pluginCacheDuplicates.push({
      sk,
      locationSummary,
      primaryPath,
      symlinkNote,
      unverifiedCompanion: Boolean(evalRes.unverifiedPluginCompanion),
    });
    return { _deferredPluginCacheDuplicate: true };
  }
  if (evalRes.verdict === 'manual' || evalRes.verdict === 'failed') {
    const safeReason = redactDoctorText(
      evalRes.reason || 'Automatic deduplication is unavailable for these copies',
      { homeDir: opts.homeDir }
    );
    return {
      key: `skill-dup:${sk.name}`,
      kind: 'skill-duplicate',
      severity: 'warn',
      fixTier: 'manual-guided',
      title: `Skill ${sk.name} (duplicate — manual review)`,
      subtitle: 'manual review',
      detail: `Matching SKILL.md across ${locationSummary} — ${safeReason}${symlinkNote}.`,
      harness: null,
      path: primaryPath,
      sizeBytes: 0,
      manualReason: safeReason,
      skill: sk,
      actions: primaryPath ? ['preview', 'open-config'] : [],
    };
  }

  return {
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
  };
}

/**
 * Inspect ecosystem scan results for broken MCP servers, Windows MCP hygiene,
 * broken/off-PATH LSP binaries, broken/duplicate/hygiene hooks, and duplicate skills.
 */
export function checkEcosystemHealth(ecosystem, opts = {}) {
  const items = collectHmLauncherIssues(opts);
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

  for (const s of effectiveMcpRecords(ecosystem.mcpServers || [])) {
    if (!s || typeof s !== 'object') continue;
    if (s.enabled === false || s.disabled === true || s.status === 'disabled') continue;
    const isBroken = Boolean(s.broken || s.commandMissing || s.urlMissing || s.status === 'broken');
    if (!isBroken || (s.name === 'hm' && !s.projectPath && items.some((it) => it.kind === 'mcp-hm-launcher-stale' && it.path === s.configPath))) continue;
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

  // #631, #911: installed catalog LSPs that a detected harness does not use.
  items.push(...collectLspUnwiredItems(ecosystem.lsps, { homeDir: opts.homeDir, installedHarnessIds: opts.installedHarnessIds, platform: opts.platform, cwd: opts.cwd, env: opts.env }));

  const hookHealth = collectHookHealthItems(ecosystem.hooks);
  items.push(...hookHealth.items);
  brokenHooks.push(...hookHealth.brokenHooks);

  const seenDanglingSkillKeys = new Set();
  const pluginCacheDuplicates = [];
  for (const sk of ecosystem.skills || []) {
    if (!sk || typeof sk !== 'object') continue;
    items.push(...largeSkillFindings(sk, opts.homeDir));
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
      const targetNote = danglingTargetNote(dl.symlinkTarget, isLoop);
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
        harness: inferSkillHarnessFromScopeOrPath(dl.scope, linkPath), skillScope: dl.scope || null,
        path: linkPath,
        symlinkTarget: dl.symlinkTarget || null,
        danglingInstructionLink: !isLoop && fixableInstructionLink(linkPath, opts),
        sizeBytes: 0,
        skill: sk,
        actions: ['preview', 'open-config'],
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
      const dupItem = buildIdenticalSkillDoctorItem(sk, locationSummary, primaryPath, breakdown, opts, pluginCacheDuplicates);
      if (dupItem) {
        duplicateSkills.push(sk);
        if ('kind' in dupItem) items.push(dupItem);
      }
    } else if (status === 'override') {
      duplicateSkills.push(sk);
      const pluginInfo = classifySkillPluginCacheCopies(sk);
      items.push(
        pluginInfo.onlyPluginCacheConflict
          ? buildReadOnlyPluginCacheOverrideItem(sk, locationSummary, primaryPath)
          : {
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
            }
      );
    }
  }
  items.push(...buildReadOnlyPluginCacheDuplicateItems(pluginCacheDuplicates, { installedHarnessIds: opts.installedHarnessIds }));

  const winMcp = collectWindowsMcpIssues(ecosystem, opts);
  windowsMcpIssues.push(...winMcp.issues);
  items.push(...winMcp.items);

  const hookHygiene = collectHookHygieneIssues(ecosystem, opts);
  hookHygieneIssues.push(...hookHygiene.issues);
  items.push(...hookHygiene.items);

  items.push(...collectStatuslineDoctorItems(ecosystem.statuslines));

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

function danglingTargetNote(target, isLoop) {
  return target
    ? isLoop
      ? ` (cycles via ${target})`
      : ` (points to missing target ${target})`
    : isLoop
      ? ''
      : ' (target does not exist)';
}

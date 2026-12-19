// Pure Ecosystem right inspector / detail popup rendering.

import path from 'node:path';
import {
  BOX,
  c,
  icons,
  padRight,
  renderBox,
  sanitizeText,
  theme,
  truncateVisible,
  visibleLength,
  wrapText,
} from '../../ansi.js';
import { formatBytes } from '../../updater.js';
import { ecosystemLabelWidth, ecosystemRow as kvRow } from '../primitives.js';
import { largeSkillLabel } from '../skill-size.js';
import { renderShellInspector } from '../shell-profiles.js';
import { buildDetailPopupFooter } from '../modals.js';
import { fitActionHints } from '../hints.js';
import { classifySkillLocations, formatSkillLocationBreakdown, getRemovableSkillDuplicateCopies } from '../../ecosystem/shared.js';
import {
  formatDateTime,
  formatHarnessLabel,
  formatHarnessShort,
  formatLspVersion,
  formatSkillVersion,
  formatSkillVersionTag,
  isMcpEntryDisabled,
  normalizeHarnessId,
  resolveSkillDuplicateStatus,
} from './meta.js';
import { renderRowStatusBadge } from './badges.js';

function pushWrappedField(content, label, text, innerW, colorFn = theme.muted) {
  const clean = sanitizeText(text || '—');
  const lblW = ecosystemLabelWidth(innerW);
  const valW = Math.max(6, innerW - lblW - 2);
  const lines = wrapText(clean, valW);
  for (let i = 0; i < lines.length; i++) {
    const prefix = i === 0 ? padRight(theme.muted(label), lblW) : ' '.repeat(lblW);
    content.push(' ' + prefix + colorFn(lines[i]));
  }
}

/** Lockfile revision rows (full commit, origin type, update time) for a skill; omits absent fields. */
export function pushSkillProvenanceFields(content, sk, innerW) {
  if (largeSkillLabel(sk)) pushWrappedField(content, 'Size', largeSkillLabel(sk), innerW, theme.warn);
  if (sk?.commit) pushWrappedField(content, 'Commit', sk.commit, innerW, theme.subtle);
  if (sk?.sourceType) pushWrappedField(content, 'Origin', sk.sourceType, innerW, theme.subtle);
  if (sk?.updatedAt) pushWrappedField(content, 'Updated', sk.updatedAt, innerW, theme.subtle);
}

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

function renderMcpGroupInspector(content, selectedItem, innerW, sep, isPopup, fitHints) {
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
    content.push(fitHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'G', label: 'flat', style: theme.subtle }, { key: 'X', label: 'uninstall', style: theme.warn }, { key: 'Enter', label: 'actions' }], innerW));
  }
}

function renderMcpInspector(content, selectedItem, innerW, sep, isPopup, fitHints) {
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
  if (s.projectPath) pushWrappedField(content, 'Project', s.projectPath, innerW, theme.subtle);
  if (s.resolvedPath) pushWrappedField(content, 'Resolved', s.resolvedPath, innerW, theme.ok);
  if (s.sharedCount > 1) content.push(kvRow('Shared', theme.accent2(`configured in ${s.sharedCount} places`), innerW));
  if (selectedItem.hasIssue) {
    const reason = s.urlMissing
      ? 'Endpoint URL is missing from config'
      : s.malformedCommand
        ? 'Command entry is malformed in config'
        : 'Executable not found on disk or PATH';
    pushWrappedField(content, 'Issue', reason, innerW, theme.err);
  }
  if (s.configPath) pushWrappedField(content, 'Config', s.configPath, innerW, theme.muted);
  if (!isPopup) {
    content.push('');
    content.push(fitHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'G', label: 'matrix', style: theme.subtle }, { key: 'X', label: 'uninstall', style: theme.warn }, { key: 'Enter', label: 'actions' }], innerW));
  }
}

function renderConfigInspector(content, selectedItem, innerW, sep, isPopup, fitHints) {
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
      if (f.path) content.push(truncateVisible(`   ${theme.muted(sanitizeText(f.path))}`, innerW));
    }
  } else {
    const fallbackFiles = Array.isArray(cfg.files) && cfg.files.length ? cfg.files : cfg.primaryPath ? [cfg.primaryPath] : [];
    for (const fp of fallbackFiles) pushWrappedField(content, 'Path', fp, innerW, theme.muted);
  }

  if (cFiles.some((f) => f.isAuth)) {
    content.push('');
    for (const l of wrapText('Auth files are protected — raw credentials are never displayed.', Math.max(10, innerW - 2))) {
      content.push(' ' + theme.muted(l));
    }
  }

  if (!isPopup) {
    content.push('');
    content.push(fitHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'Enter', label: 'files & actions', short: 'actions' }], innerW));
  }
}

function renderLspInspector(content, selectedItem, innerW, sep, isPopup, fitHints) {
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
  if (verTag) content.push(kvRow('Version', theme.accent2(verTag), innerW));
  content.push(kvRow('Language', theme.text(sanitizeText(l.language || 'LSP')), innerW));
  content.push(kvRow('Command', theme.accent2(sanitizeText(l.command || '—')), innerW));
  pushWrappedField(
    content,
    'Binary',
    isBroken ? '(not found on disk)' : isWsRel ? '(workspace-relative)' : l.path || '—',
    innerW,
    isBroken ? theme.err : isOffPath ? theme.warn : theme.muted
  );
  if (l.configPath) pushWrappedField(content, 'Config', l.configPath, innerW, theme.muted);
  const wiredList = Array.isArray(l.configuredIn) && l.configuredIn.length ? l.configuredIn.join(', ') : 'none';
  const wiredSuffix = l.configKey ? ` (key: ${sanitizeText(l.configKey)})` : '';
  content.push(kvRow('Wiring', l.configuredIn?.length ? theme.ok(sanitizeText(wiredList) + wiredSuffix) : theme.muted('not wired'), innerW));

  if (!isPopup) {
    content.push('');
    if (isOffPath) {
      content.push(fitHints([{ key: 'p', label: 'Add binary dir to User PATH', short: 'add PATH', style: theme.warn }, { key: 'Enter', label: 'actions' }], innerW));
    } else if (isBroken) {
      content.push(fitHints([{ key: 'i', label: 'Install in Discover', short: 'install', style: theme.accent2 }, { key: 'Enter', label: 'actions' }], innerW));
    } else {
      content.push(fitHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'X', label: 'uninstall', style: theme.warn }, { key: 'Enter', label: 'actions' }], innerW));
    }
  }
}

function renderSkillInspector(content, selectedItem, innerW, sep, isPopup, fitHints) {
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
  if (sk.author) content.push(kvRow('Author', theme.subtle(sanitizeText(sk.author)), innerW));
  if (sk.lockSource || sk.source) pushWrappedField(content, 'Source', sk.lockSource || sk.source, innerW, theme.subtle);
  pushSkillProvenanceFields(content, sk, innerW);
  if (sk.contentHash) content.push(kvRow('SHA-256', theme.muted(String(sk.contentHash).slice(0, 12)), innerW));
  pushWrappedField(
    content,
    'Scopes',
    scopes.join(', ') || 'Universal',
    innerW,
    locInfo.danglingCount > 0 ? theme.err : dupStatus === 'identical' ? theme.warn : theme.accent2
  );
  if (locInfo.danglingCount > 0) {
    content.push(kvRow('Symlinks', theme.err(`${icons.error} ${locInfo.danglingCount} broken symlink${locInfo.danglingCount === 1 ? '' : 's'}`), innerW));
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
          ? `Matching SKILL.md across ${copyCount} locations (physical copies); +${locInfo.symlinkCount} symlink${locInfo.symlinkCount === 1 ? '' : 's'} preserved — check companion files before removal`
          : `Matching SKILL.md across ${copyCount} locations — check companion files before removal`;
    for (const l of wrapText(dupMsg, Math.max(10, innerW - 2))) content.push(' ' + theme.warn(l));
    if (locInfo.symlinkCount > 0 && breakdown.text) {
      for (const l of wrapText(breakdown.text, Math.max(10, innerW - 2))) content.push(' ' + theme.subtle(l));
    }
  } else if (dupStatus === 'override') {
    content.push(kvRow('Copies', theme.accent2(`${icons.auto} override (modified)`), innerW));
    const ovMsg =
      locInfo.symlinkCount > 0
        ? `Customized override across ${Math.max(locInfo.physicalCopyCount, 2)} physical copies (+${locInfo.symlinkCount} symlink${locInfo.symlinkCount === 1 ? '' : 's'}) — press [v] to view diff`
        : 'Customized override — press [v] to view diff';
    for (const l of wrapText(ovMsg, Math.max(10, innerW - 2))) content.push(' ' + theme.accent2(l));
  } else if (dupStatus === 'unverified') {
    content.push(kvRow('Copies', theme.subtle(`${icons.warn} unverified (${Math.max(locInfo.physicalCopyCount, 2)} copies)`), innerW));
    for (const l of wrapText('Multiple large copies could not be fully hashed — press [v] to inspect.', Math.max(10, innerW - 2))) {
      content.push(' ' + theme.subtle(l));
    }
  } else if (dupStatus === 'unique' && locInfo.physicalCopyCount === 1 && locInfo.symlinkCount > 0) {
    const physCountLabel = locInfo.physicalLocations.length > 0 ? `${locInfo.physicalLocations.length} copy + ` : '';
    content.push(kvRow('Copies', theme.ok(`${icons.ok} ${physCountLabel}${locInfo.symlinkCount} symlink${locInfo.symlinkCount === 1 ? '' : 's'}`), innerW));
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
        const brokenTag = ch.symlinkTarget ? ` [broken symlink -> ${ch.symlinkTarget}]` : ' [broken symlink]';
        pushWrappedField(content, copyHashes.length === 1 ? 'File' : `Broken #${brokenIdx}`, `${ch.path}${brokenTag}`, innerW, theme.err);
      } else if (ch.isSymlink) {
        symIdx++;
        const symTag = ch.symlinkTarget ? ` [symlink -> ${ch.symlinkTarget}]` : ' [symlink]';
        pushWrappedField(content, copyHashes.length === 1 ? 'File' : `Link #${symIdx}`, `${ch.path}${symTag}${verSuffix}${shortH}`, innerW, theme.accent2);
      } else {
        physIdx++;
        const copyColor = physIdx === 1 ? theme.muted : dupStatus === 'identical' ? theme.warn : theme.accent2;
        pushWrappedField(content, physIdx === 1 ? 'File' : `Copy #${physIdx}`, `${ch.path}${verSuffix}${shortH}`, innerW, copyColor);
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
    for (const l of wrapText(sk.description, Math.max(10, innerW - 2))) content.push(' ' + theme.subtle(l));
  }
  if (!isPopup) {
    content.push('');
    if (dupStatus === 'identical' && removableDupCopies.length > 0) {
      content.push(fitHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'Enter', label: 'actions' }], innerW));
    } else if (dupStatus === 'override') {
      content.push(fitHints([{ key: 'f', label: 'resolve', style: theme.accent2 }, { key: 'v', label: 'view diff', short: 'diff', style: theme.accent2 }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'Enter', label: 'actions' }], innerW));
    } else {
      content.push(fitHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'X', label: 'uninstall', style: theme.warn }, { key: 'Enter', label: 'actions' }], innerW));
    }
  }
}

function renderRuleInspector(content, selectedItem, innerW, sep, isPopup, fitHints) {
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
  if (r.format) content.push(kvRow('Format', theme.subtle(sanitizeText(r.format)), innerW));
  if (r.deprecated) {
    pushWrappedField(content, 'Warning', r.deprecationNote || 'Legacy .cursorrules is deprecated; migrate to .cursor/rules/*.mdc.', innerW, theme.warn);
  }
  if (r.format === 'cursor-mdc' || r.frontmatter) {
    content.push(kvRow('Always', r.alwaysApply ? theme.accent2('yes') : theme.muted('no'), innerW));
    if (Array.isArray(r.globs) && r.globs.length > 0) pushWrappedField(content, 'Globs', r.globs.join(', '), innerW, theme.subtle);
    if (r.description) pushWrappedField(content, 'Desc', r.description, innerW, theme.text);
  }
  const estTok = typeof r.estimatedTokens === 'number' ? r.estimatedTokens : Math.ceil((r.sizeBytes || 0) / 4);
  content.push(kvRow('Size', theme.text(`${formatBytes(r.sizeBytes || 0)} (~${estTok} tok)`), innerW));
  content.push(kvRow('Modified', theme.subtle(formatDateTime(r.modifiedAt, r.mtimeMs)), innerW));
  if (r.contentHash) content.push(kvRow('SHA-256', theme.muted(String(r.contentHash).slice(0, 12)), innerW));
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
      pushWrappedField(content, `Copy #${i + 1}`, `${ch.path} (${ch.scope || 'copy'})${shortH}`, innerW, dupStatus === 'identical' ? theme.warn : theme.accent2);
    }
  }
  if (!isPopup) {
    content.push('');
    content.push(
      dupStatus === 'override'
        ? fitHints([{ key: 'v', label: 'view diff', short: 'diff', style: theme.accent2 }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'Enter', label: 'actions' }], innerW)
        : fitHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'Enter', label: 'actions' }], innerW)
    );
  }
}

function renderHookInspector(content, selectedItem, innerW, sep, isPopup, fitHints) {
  const h = selectedItem.hook || {};
  const kindLabel = sanitizeText(h.kind || 'hook');
  content.push(` ${c.bold(theme.accent2(sanitizeText(h.name || selectedItem.name)))} ${theme.muted(`· ${kindLabel}`)}`);
  content.push(sep);
  content.push(kvRow('Status', renderRowStatusBadge(selectedItem), innerW));
  content.push(kvRow('Harness', theme.text(formatHarnessLabel(selectedItem.harnessId)), innerW));
  content.push(kvRow('Scope', h.scope === 'Workspace' ? theme.accent2('Workspace') : theme.subtle(sanitizeText(h.scope || 'Global')), innerW));
  if (h.event) content.push(kvRow('Event', theme.accent(sanitizeText(h.event)), innerW));
  content.push(kvRow('Enabled', h.enabled === false ? theme.muted('disabled') : theme.ok('enabled'), innerW));
  const dupNote = formatHookDuplicateNote(h);
  if (dupNote) pushWrappedField(content, 'Duplicate', dupNote, innerW, theme.warn);
  if (h.command) pushWrappedField(content, 'Command', h.command, innerW, h.broken ? theme.err : theme.subtle);
  if (h.broken) pushWrappedField(content, 'Warning', h.issue || 'Referenced local hook script not found on disk', innerW, theme.err);
  if (h.path) pushWrappedField(content, 'Path', h.path, innerW, theme.muted);
  if (!isPopup) {
    content.push('');
    content.push(fitHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'Enter', label: 'actions' }], innerW));
  }
}

function renderStatuslineInspector(content, selectedItem, innerW, sep, isPopup, fitHints) {
  const sl = selectedItem.statusline || {};
  content.push(` ${c.bold(theme.accent(sanitizeText(sl.key || selectedItem.name)))} ${theme.muted('· statusline')}`);
  content.push(sep);
  content.push(kvRow('Status', renderRowStatusBadge(selectedItem), innerW));
  content.push(kvRow('Harness', theme.text(formatHarnessLabel(selectedItem.harnessId)), innerW));
  content.push(kvRow('Scope', sl.scope === 'Workspace' ? theme.accent2('Workspace') : theme.subtle(sanitizeText(sl.scope || 'Global')), innerW));
  if (Array.isArray(sl.segments) && sl.segments.length) pushWrappedField(content, 'Segments', sl.segments.join(', '), innerW, theme.accent);
  if (sl.command) pushWrappedField(content, 'Command', sl.command, innerW, sl.broken ? theme.err : theme.subtle);
  else if (sl.detail) pushWrappedField(content, 'Value', sl.detail, innerW, theme.subtle);
  if (sl.broken) pushWrappedField(content, 'Warning', sl.issue || 'Referenced statusline script or command not found', innerW, theme.err);
  if (sl.path) pushWrappedField(content, 'Path', sl.path, innerW, theme.muted);
  if (!isPopup) {
    content.push('');
    pushWrappedField(content, 'Sync', 'hm statusline sync --dry-run', innerW, theme.muted);
    content.push(fitHints([{ key: 'v', label: 'preview', short: 'view' }, { key: 'o', label: 'open', style: theme.subtle }, { key: 'Enter', label: 'actions' }], innerW));
  }
}

/**
 * Right Inspector Panel showing rich contextual details for the selected Ecosystem item.
 */
export function buildEcosystemInspectorPanel(state, selectedItem, width, height, hitMap = null, opts = {}) {
  const isPopup = Boolean(opts?.isPopup);
  const w = Math.max(10, width);
  const h = Math.max(3, height);
  const innerW = Math.max(8, w - 2);
  const innerH = Math.max(1, h - 2);
  const boxTitle = isPopup ? c.bold(theme.accent('Item Details')) : theme.subtle('Inspector');
  const sep = ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2)));

  const content = [];
  if (!selectedItem) {
    content.push(' ' + theme.muted('Select an item to inspect details.'));
    if (hitMap) hitMap.inspectorMaxScroll = 0;
    if (isPopup) {
      const bodyH = Math.max(1, innerH - 2);
      const sliced = content.slice(0, bodyH);
      while (sliced.length < bodyH) sliced.push('');
      sliced.push(sep, buildDetailPopupFooter(innerW, { scrollable: false }));
      return renderBox({ title: boxTitle, width: w, height: h, content: sliced.slice(0, innerH), focused: true, dimInactive: false });
    }
    return renderBox({ title: boxTitle, width: w, height: h, content: content.slice(0, innerH), focused: false, dimInactive: true });
  }

  const fitHints = (hints, available) =>
    fitActionHints(hints.filter((h) => !opts.footerKeys?.has(h.key)), available, state, 'ecosystem');
  if (selectedItem.kind === 'mcp-group') renderMcpGroupInspector(content, selectedItem, innerW, sep, isPopup, fitHints);
  else if (selectedItem.kind === 'mcp') renderMcpInspector(content, selectedItem, innerW, sep, isPopup, fitHints);
  else if (selectedItem.kind === 'config') renderConfigInspector(content, selectedItem, innerW, sep, isPopup, fitHints);
  else if (selectedItem.kind === 'lsp') renderLspInspector(content, selectedItem, innerW, sep, isPopup, fitHints);
  else if (selectedItem.kind === 'skill') renderSkillInspector(content, selectedItem, innerW, sep, isPopup, fitHints);
  else if (selectedItem.kind === 'rule') renderRuleInspector(content, selectedItem, innerW, sep, isPopup, fitHints);
  else if (selectedItem.kind === 'shell') content.push(...renderShellInspector(selectedItem, innerW, { sep, kvRow, isPopup, fitHints }));
  else if (selectedItem.kind === 'hook') renderHookInspector(content, selectedItem, innerW, sep, isPopup, fitHints);
  else if (selectedItem.kind === 'statusline') renderStatuslineInspector(content, selectedItem, innerW, sep, isPopup, fitHints);

  const popupFooterRows = isPopup ? 2 : 0;
  const bodyCap = Math.max(1, innerH - popupFooterRows);
  const maxScroll = Math.max(0, content.length - bodyCap);
  const scrollOff = Math.max(0, Math.min(Math.floor(Number(state?.inspectorScroll) || 0), maxScroll));
  const sliced = content.slice(scrollOff, scrollOff + bodyCap);
  if (isPopup) {
    while (sliced.length < bodyCap) sliced.push('');
    sliced.push(sep, buildDetailPopupFooter(innerW, { scrollable: maxScroll > 0 }));
  }
  const rightTitle = maxScroll > 0
    ? theme.muted(`${scrollOff + 1}-${Math.min(content.length, scrollOff + bodyCap)}/${content.length}${isPopup ? '' : ' [ ]'}`)
    : '';

  if (hitMap) hitMap.inspectorMaxScroll = maxScroll;
  const scrollbar = maxScroll > 0 ? { offset: scrollOff, visible: bodyCap, total: content.length } : null;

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

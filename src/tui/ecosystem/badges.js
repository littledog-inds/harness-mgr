// Pure Ecosystem status/kind badge and MCP matrix cell formatters.

import { c, theme, statusBadge, visibleLength, sanitizeText, icons } from '../../ansi.js';
import { hasLargeSkillIssue } from '../skill-size.js';
import { renderShellStatus, renderShellBadge } from '../shell-profiles.js';
import {
  formatHarnessShort,
  isMcpEntryDisabled,
  normalizeHarnessId,
  resolveSkillDuplicateStatus,
} from './meta.js';

export function renderMcpMatrixInline(group, maxW) {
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
  // When every peer is present, prefer complete names and disabled markers to a redundant N/N.
  if (!missing.length && names && visibleLength(ratioStyled) + 1 + visibleLength(names) > maxW) return names;
  return names ? `${ratioStyled} ${names}` : ratioStyled;
}

export function configStatusKey(row) {
  if (row.hasIssue) return 'missing';
  return row.config?.configured || row.config?.hasConfig || row.config?.hasAuth ? 'configured' : 'unconfigured';
}

export function renderRowStatusBadge(row, width = Infinity) {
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
    return statusBadge('configured', width);
  }
  if (row.kind === 'mcp') {
    if (row.isDisabled || isMcpEntryDisabled(row.mcp)) {
      return theme.muted(`${icons.avail} disabled`);
    }
    if (row.hasIssue) {
      return theme.err(c.bold(`${icons.error} ${row.issueReason || 'broken'}`));
    }
    return statusBadge('configured', width);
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
    if (row.isLargeSkill ?? hasLargeSkillIssue(row.skill || row)) {
      return theme.warn(`${icons.warn} large skill`);
    }
    if (dupStatus === 'override') {
      return theme.accent2(`${icons.auto} override (modified)`);
    }
    const symCnt = row.symlinkCount || row.skill?.symlinkCount || 0;
    if (symCnt > 0) {
      return theme.ok(`${icons.ok} installed (+${symCnt} link${symCnt === 1 ? '' : 's'})`);
    }
    return statusBadge('installed', width);
  }
  if (row.kind === 'lsp') {
    const l = row.lsp || {};
    if (l.broken || l.status === 'broken' || l.status === 'missing') {
      return theme.err(c.bold(`${icons.error} missing`));
    }
    if (l.workspaceRelative || l.status === 'workspace-relative') {
      return theme.info(`${icons.auto} workspace`);
    }
    if (l.inPath) {
      return theme.ok(`${icons.pathOk} on PATH`);
    }
    return theme.warn(`${icons.pathOff} off PATH`);
  }
  if (row.kind === 'config') {
    if (row.hasIssue && row.issueReason && !['missing cfg', 'not configured'].includes(row.issueReason)) {
      return theme.warn(`${icons.warn} ${sanitizeText(row.issueReason)}`);
    }
    return statusBadge(configStatusKey(row), width);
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
    return theme.ok(`${icons.ok} ${sanitizeText(h.kind || 'enabled')}`);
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

export function renderKindBadge(row) {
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
    if (row.isLargeSkill ?? hasLargeSkillIssue(row.skill || row)) return theme.warn(`${icons.warn} skill`);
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

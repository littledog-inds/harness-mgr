// TUI action controller: preview

import fs from 'node:fs';
import path from 'node:path';
import { normalizeFsPath } from '../../platform.js';
import { formatSkillVersionTag } from '../ecosystem.js';
import { compareFilesRedacted } from '../../diff.js';
import { redactSecretsText } from '../../redaction.js';
import { BOX, sanitizeText } from '../../ansi.js';
import { previewEcosystemItem as buildEcosystemPreview, resolveSafeDiffReadPath } from '../../ecosystem.js';
import {
  TIER3_FILE_BACKED_PREVIEW_KINDS,
  getItemFixTier,
  buildRedactedDoctorPreview,
  buildRedactedDoctorHandoffPrompt,
  redactDoctorText,
} from '../../doctor-fixers.js';
import { formatBytes } from '../../updater.js';
import { collectSiblingDoctorFindings, inferDoctorTriggerScope } from '../../troubleshoot-session.js';
import { getCanonicalTabIndex, getEffectiveUi, getVisibleTabs, itemKey } from '../state.js';
import {
  normalizeSkillVersionKey,
  findMatchingSkillDoctorDiagIndex,
  hasSkillDoctorDiagnostic,
  resolveSkillCopyVersionInfo,
  getListForTab,
} from '../lists.js';

function buildDoctorTroubleshootContext(item, state) {
  const originCwd = process.cwd();
  const triggerScope = inferDoctorTriggerScope(item, originCwd);
  const siblingItems = collectSiblingDoctorFindings(item, state?.doctorDiagnostics?.items);
  return {
    trigger: 'doctor-item',
    triggerScope,
    originCwd,
    item,
    siblingItems,
    appVersion: state?.appVersion,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
  };
}

/**
 * Diff, ecosystem, and Doctor item previews.
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx Shared TUI context; `actions` is the late-bound aggregate of every action controller.
 */
export function createPreviewActions(ctx) {
  const { state, core, actions } = ctx;
  const { setNotice, render } = core;

  function inspectMultiCopyEntries(item) {
    if (!item || typeof item !== 'object') return { copies: [], rejected: [] };
    // Never diff raw structured config files backing hooks/plugins (must stay behind allowlisted preview)
    if (item.kind === 'hook' || item.kind === 'statusline') return { copies: [], rejected: [] };
    const src = item.skill || item.rule || item;
    if (Array.isArray(src?.copyHashes) && src.copyHashes.length >= 2) {
      const valid = [];
      const rejected = [];
      for (let idx = 0; idx < src.copyHashes.length; idx++) {
        const entry = src.copyHashes[idx];
        const safe = resolveSafeDiffReadPath(entry?.path, entry?.realPath);
        if (safe.ok) {
          valid.push({ entry, readPath: safe.readPath, identity: safe.identity, origIdx: idx });
        } else {
          rejected.push({ path: entry?.path || 'file', error: safe.error || 'path rejected', origIdx: idx });
        }
      }
      const copies =
        valid.length >= 2
          ? valid.map(({ entry, readPath, identity }, idx) => ({
              path: entry.path,
              readPath,
              identity,
              scope: entry.scope || null,
              label: entry.scope
                ? `${entry.scope} (${path.basename(entry.path)})`
                : `${idx === 0 ? 'Primary' : `Copy ${idx + 1}`} (${path.basename(path.dirname(entry.path))}/${path.basename(entry.path)})`,
            }))
          : [];
      return { copies, rejected };
    }
    const rawPaths = Array.isArray(src?.paths) ? src.paths : [];
    if (rawPaths.length < 2) return { copies: [], rejected: [] };
    const scopes = Array.isArray(src?.scopes) ? src.scopes : [];
    const validPaths = [];
    const rejected = [];
    for (let idx = 0; idx < rawPaths.length; idx++) {
      const p = rawPaths[idx];
      const safe = resolveSafeDiffReadPath(p, null);
      if (safe.ok) {
        validPaths.push({ path: p, readPath: safe.readPath, identity: safe.identity, scope: scopes[idx] || null });
      } else {
        rejected.push({ path: p || 'file', error: safe.error || 'path rejected', origIdx: idx });
      }
    }
    const copies =
      validPaths.length >= 2
        ? validPaths.map((entry, idx) => ({
            path: entry.path,
            readPath: entry.readPath,
            identity: entry.identity,
            scope: entry.scope,
            label: entry.scope
              ? `${entry.scope} (${path.basename(entry.path)})`
              : `${idx === 0 ? 'Primary' : `Copy ${idx + 1}`} (${path.basename(path.dirname(entry.path))}/${path.basename(entry.path)})`,
          }))
        : [];
    return { copies, rejected };
  }

  function getMultiCopyEntries(item) {
    return inspectMultiCopyEntries(item).copies;
  }

  function summarizeCompanionDiff(leftFile, rightFile) {
    try {
      const leftDir = path.dirname(leftFile);
      const rightDir = path.dirname(rightFile);
      if (!leftDir || !rightDir || normalizeFsPath(leftDir) === normalizeFsPath(rightDir)) return null;
      const listCompanion = (dir) => {
        const names = new Set();
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const ent of entries) {
          if (ent.name === 'SKILL.md' || ent.name.startsWith('.')) continue;
          names.add(ent.isDirectory() ? `${ent.name}/` : ent.name);
        }
        return names;
      };
      const leftSet = listCompanion(leftDir);
      const rightSet = listCompanion(rightDir);
      const onlyLeft = [...leftSet].filter((n) => !rightSet.has(n));
      const onlyRight = [...rightSet].filter((n) => !leftSet.has(n));
      if (onlyLeft.length === 0 && onlyRight.length === 0) return null;
      const parts = [];
      if (onlyLeft.length > 0) parts.push(`only in left: ${onlyLeft.slice(0, 4).join(', ')}`);
      if (onlyRight.length > 0) parts.push(`only in right: ${onlyRight.slice(0, 4).join(', ')}`);
      return parts.join(' · ');
    } catch {
      return null;
    }
  }

  function buildDiffModalForItem(
    item,
    pairIndex = 0,
    prevMode = 'side-by-side',
    prevChangesOnly = true,
    preInspected = null
  ) {
    const { copies, rejected } = preInspected || inspectMultiCopyEntries(item);
    if (copies.length < 2) return null;
    const rejectedSummary =
      rejected.length > 0 ? rejected.map((r) => `${path.basename(r.path)} (${r.error})`).join(', ') : null;
    const isSkill = item?.kind === 'skill' || item?.itemKind === 'skill';
    // Doctor-originated diffs use the strict Doctor redactor (secrets + any user's home path) for diff text and labels.
    const redactFn = item?.doctorRedact ? redactDoctorDiffText : redactSecretsText;
    const redactLabel = item?.doctorRedact ? (s) => redactDoctorText(s) : (s) => s;
    const verInfo = isSkill ? resolveSkillCopyVersionInfo(item) : null;
    const versionByPath = new Map();
    if (verInfo) {
      for (const cp of verInfo.copies) {
        if (cp.path && cp.version) {
          versionByPath.set(normalizeFsPath(cp.path), cp.version);
        }
      }
    }
    const formatCopyDiffLabel = (cp, ver) => {
      if (!ver) return cp.label;
      const verTag = formatSkillVersionTag(ver);
      if (cp.scope) {
        return `${sanitizeText(cp.scope)} (${verTag} · ${sanitizeText(path.basename(cp.path))})`;
      }
      return `${cp.label} (${verTag})`;
    };
    const enrichedCopies = copies.map((cp) => {
      const ver = versionByPath.get(normalizeFsPath(cp.path)) || null;
      return {
        ...cp,
        version: ver,
        label: redactLabel(formatCopyDiffLabel(cp, ver)),
      };
    });
    // Symlink target for the identical-file callout: only when the copy itself (or its
    // containing directory, e.g. a linked skill folder) is a symlink per lstat.
    const symlinkTargetOf = (cp) => {
      try {
        const isLink =
          fs.lstatSync(cp.path).isSymbolicLink() || fs.lstatSync(path.dirname(cp.path)).isSymbolicLink();
        // #433: Doctor diffs redact the resolved target like every other Doctor path.
        return isLink && cp.readPath && cp.readPath !== cp.path ? redactLabel(cp.readPath) : null;
      } catch {
        return null;
      }
    };
    const pairs = [];
    for (let i = 1; i < enrichedCopies.length; i++) {
      pairs.push({
        leftSymlinkTarget: symlinkTargetOf(enrichedCopies[0]),
        rightSymlinkTarget: symlinkTargetOf(enrichedCopies[i]),
        leftPath: enrichedCopies[0].path,
        rightPath: enrichedCopies[i].path,
        leftReadPath: enrichedCopies[0].readPath || enrichedCopies[0].path,
        rightReadPath: enrichedCopies[i].readPath || enrichedCopies[i].path,
        leftIdentity: enrichedCopies[0].identity || null,
        rightIdentity: enrichedCopies[i].identity || null,
        leftLabel: enrichedCopies[0].label,
        rightLabel: enrichedCopies[i].label,
        leftVersion: enrichedCopies[0].version,
        rightVersion: enrichedCopies[i].version,
        leftScope: enrichedCopies[0].scope,
        rightScope: enrichedCopies[i].scope,
      });
    }
    const clampedIdx = Math.max(0, Math.min(pairIndex, pairs.length - 1));
    const activePair = pairs[clampedIdx];
    const diffResult = compareFilesRedacted(activePair.leftReadPath, activePair.rightReadPath, {
      leftDisplayPath: redactLabel(activePair.leftPath),
      rightDisplayPath: redactLabel(activePair.rightPath),
      leftIdentity: activePair.leftIdentity,
      rightIdentity: activePair.rightIdentity,
      redactFn,
    });
    const rawCompanionSummary = isSkill
      ? summarizeCompanionDiff(activePair.leftPath, activePair.rightPath)
      : null;
    const companionSummary = rawCompanionSummary ? redactLabel(rawCompanionSummary) : null;

    let versionMismatchText = null;
    if (verInfo?.versionMismatch) {
      const leftKey = normalizeSkillVersionKey(activePair.leftVersion);
      const rightKey = normalizeSkillVersionKey(activePair.rightVersion);
      if (leftKey && rightKey && leftKey !== rightKey) {
        const leftPart = activePair.leftScope
          ? `${formatSkillVersionTag(activePair.leftVersion)} (${sanitizeText(activePair.leftScope)})`
          : formatSkillVersionTag(activePair.leftVersion);
        const rightPart = activePair.rightScope
          ? `${formatSkillVersionTag(activePair.rightVersion)} (${sanitizeText(activePair.rightScope)})`
          : formatSkillVersionTag(activePair.rightVersion);
        versionMismatchText = `Version mismatch: ${leftPart} vs ${rightPart}`;
      } else if (verInfo.scopedSummary) {
        versionMismatchText = `Version mismatch: ${verInfo.scopedSummary}`;
      } else {
        versionMismatchText = 'Version mismatch across skill copies';
      }
    }
    const showDoctorAction = isSkill && hasSkillDoctorDiagnostic(state, item);

    const totalLocations = enrichedCopies.length + rejected.length;
    const rejectedBannerNote = rejectedSummary ? `Uncompared copy: ${rejectedSummary}` : null;
    const combinedBanner =
      versionMismatchText && rejectedBannerNote
        ? `${versionMismatchText} · ${rejectedBannerNote}`
        : versionMismatchText || rejectedBannerNote || null;

    return {
      title: `Diff · ${sanitizeText(redactLabel(item.name || path.basename(activePair.leftPath)))}`,
      subtitle: `${item.kind || 'file'} · ${totalLocations} locations${rejected.length > 0 ? ` (${rejected.length} unreadable)` : ''}${verInfo?.versionMismatch ? ' · version mismatch' : ''}`,
      item,
      copies: enrichedCopies,
      rejected,
      pairs,
      pairIndex: clampedIdx,
      leftLabel: activePair.leftLabel,
      rightLabel: activePair.rightLabel,
      diffResult,
      companionSummary,
      versionMismatch: Boolean(verInfo?.versionMismatch),
      banner: combinedBanner ? redactLabel(combinedBanner) : null,
      showDoctorAction,
      mode: prevMode,
      changesOnly: prevChangesOnly,
      scrollOffset: 0,
    };
  }

  function buildInstalledEcoPreviewItem(item) {
    return {
      kind: item.itemKind === 'mcp' && item.mcpGroup ? 'mcp-group' : item.itemKind,
      name: item.name,
      path:
        item.activePath ||
        item.lsp?.configPath ||
        item.mcp?.configPath ||
        item.mcpGroup?.entries?.[0]?.configPath ||
        null,
      skill: item.skill,
      lsp: item.lsp,
      mcp: item.mcp,
      mcpGroup: item.mcpGroup,
      duplicateStatus: item.duplicateStatus,
      copyHashes: item.copyHashes,
      paths: item.paths,
      scopes: item.scopes,
      versionMismatch: item.versionMismatch,
      copyVersions: item.copyVersions,
    };
  }

  function openSkillInDoctor(item) {
    const skillName = sanitizeText(item?.skill?.name || item?.name || '').trim();
    const baseDoctorState = {
      ...state,
      filter: '',
      filtering: false,
    };
    let targetDoctorFilter = 'ecosystem';
    let list = getListForTab(
      { ...baseDoctorState, tabFilter: { ...state.tabFilter, doctor: 'ecosystem' } },
      'doctor'
    );
    let matchIdx = findMatchingSkillDoctorDiagIndex(list, item);
    if (matchIdx < 0) {
      targetDoctorFilter = 'all';
      list = getListForTab(
        { ...baseDoctorState, tabFilter: { ...state.tabFilter, doctor: 'all' } },
        'doctor'
      );
      matchIdx = findMatchingSkillDoctorDiagIndex(list, item);
    }

    if (matchIdx < 0 || !list[matchIdx]) {
      const msg = skillName
        ? `No Doctor diagnostic for skill "${skillName}"`
        : 'No Doctor diagnostic for this skill';
      state.statusMessage = msg;
      setNotice('info', msg);
      render();
      return;
    }

    state.diffModal = null;
    state.textModal = null;
    state.actionMenu = null;
    state.detailPopup = null;
    // The Diff Viewer `d` key can open from Resolve Skill Drift; leaving it set keeps it on top of Doctor (#690).
    state.skillDriftModal = null;
    state.filter = '';
    state.filtering = false;
    state.inspectorScroll = 0;

    const prevTabId = getVisibleTabs(state)[state.tab]?.id || null;
    if (!getEffectiveUi(state).visibleTabIds.includes('doctor')) state.tempRevealedTab = 'doctor';
    else if (state.tempRevealedTab && state.tempRevealedTab !== 'doctor') state.tempRevealedTab = null;
    const visible = getVisibleTabs(state);
    const visIdx = visible.findIndex((t) => t.id === 'doctor');
    state.tab = visIdx >= 0 ? visIdx : 0;
    core.recordTabVisit?.(visible[state.tab]?.id || null, prevTabId);

    const doctorSlot = getCanonicalTabIndex('doctor');
    state.tabFilter.doctor = targetDoctorFilter;
    state.selected[doctorSlot] = matchIdx;
    state.selectedKey[doctorSlot] = itemKey('doctor', list[matchIdx]);
    state.statusMessage = skillName ? `Doctor: inspecting ${skillName}` : 'Doctor: skill diagnostics';
    render();
  }

  function previewEcosystemItem(item) {
    const redactFn = item?.doctorRedact ? redactDoctorDiffText : redactSecretsText;
    const redactLine = item?.doctorRedact ? (s) => redactDoctorText(s) : (s) => s;
    try {
      const inspection = inspectMultiCopyEntries(item);
      const { copies, rejected } = inspection;
      const rejectedSummary =
        rejected.length > 0
          ? rejected.map((r) => `${path.basename(r.path)} (${r.error})`).join(', ')
          : null;
      if (copies.length > 1) {
        const dm = buildDiffModalForItem(item, 0, 'side-by-side', true, inspection);
        if (dm) {
          // Verify EVERY recorded copy before declaring all locations identical (never hide redacted-only diffs,
          // companion diffs, or copies that failed path validation / became dangling symlinks).
          let allPairsIdentical =
            dm.rejected.length === 0 &&
            Boolean(dm.diffResult?.identical) &&
            !dm.diffResult?.differsOnlyInRedacted &&
            !dm.companionSummary;
          if (allPairsIdentical && dm.pairs.length > 1) {
            for (let i = 1; i < dm.pairs.length; i++) {
              const pair = dm.pairs[i];
              const extraDiff = compareFilesRedacted(
                pair.leftReadPath || pair.leftPath,
                pair.rightReadPath || pair.rightPath,
                {
                  leftDisplayPath: pair.leftPath,
                  rightDisplayPath: pair.rightPath,
                  leftIdentity: pair.leftIdentity,
                  rightIdentity: pair.rightIdentity,
                  redactFn,
                }
              );
              const extraCompanion = item.kind === 'skill' ? summarizeCompanionDiff(pair.leftPath, pair.rightPath) : null;
              if (!extraDiff.identical || extraDiff.differsOnlyInRedacted || extraCompanion) {
                allPairsIdentical = false;
                break;
              }
            }
          }
          if (allPairsIdentical) {
            const preview = buildEcosystemPreview(item);
            if (preview?.ok) {
              const bannerHeading =
                item.kind === 'rule'
                  ? `Matching content across ${dm.copies.length} harness locations`
                  : `Matching ${path.basename(dm.copies[0].path)} across ${dm.copies.length} locations (check companion files before deduplicating)`;
              const banner = [
                bannerHeading,
                ...dm.copies.map((cp, idx) => `  ${idx + 1}. ${cp.label}: ${redactLine(cp.path)}`),
                BOX.h.repeat(60),
                '',
              ];
              state.textModal = {
                title: redactLine(preview.title),
                subtitle: `identical (${dm.copies.length} copies)`,
                url: null,
                doctorItem:
                  item?.kind === 'skill' || item?.itemKind === 'skill' ? item : null,
                scrollOffset: 0,
                lines: [...banner, ...(preview.lines || []).map(redactLine)],
              };
              render();
              return;
            }
          }
          if (rejectedSummary) {
            setNotice('warn', `Uncompared copy: ${rejectedSummary}`);
          }
          state.diffModal = dm;
          render();
          return;
        }
      }

      const primaryRejected = rejected.find((r) => r.origIdx === 0) || null;
      if (primaryRejected) {
        setNotice(
          'warn',
          `Cannot preview or diff ${path.basename(primaryRejected.path)}: ${primaryRejected.error || 'path rejected'}`
        );
        render();
        return;
      }

      const preview = buildEcosystemPreview(item);
      if (!preview?.ok) {
        const lvl = preview?.notice?.level || 'warn';
        const msg = preview?.notice?.text || `Unable to preview ${item?.name || 'item'}`;
        setNotice(lvl, msg);
        render();
        return;
      }
      const rejectedBanner =
        rejected.length > 0
          ? [
              `Warning: ${rejected.length} copy could not be compared:`,
              ...rejected.map((r) => `  • ${redactLine(r.path)}: ${redactLine(r.error)}`),
              BOX.h.repeat(60),
              '',
            ]
          : [];
      if (rejectedSummary) {
        setNotice('warn', `Skipped unreadable copy: ${rejectedSummary}`);
      }
      state.textModal = {
        title: redactLine(preview.title),
        subtitle: rejected.length > 0 ? `${preview.subtitle || item?.kind || 'preview'} · unverified copy` : preview.subtitle || item?.kind || 'preview',
        url: null,
        scrollOffset: 0,
        lines: [...rejectedBanner, ...(preview.lines || []).map(redactLine)],
      };
      render();
    } catch (err) {
      setNotice('error', `Could not read ${path.basename(item?.path || 'file')}: ${err.message}`);
      render();
    }
  }

  /** Doctor diff redactor: generic secret masking first, then the strict Doctor redactor (any user's home path). */
  function redactDoctorDiffText(text) {
    return redactDoctorText(redactSecretsText(text), { tokenReplacement: '<REDACTED>' });
  }

  function previewDoctorMetadataModal(item) {
    const targetPath = item?.path || item?.duplicate?.path || item?.artifact?.path || item?.harness?.activePath || null;
    if (!targetPath) {
      setNotice('info', 'No previewable config file for this diagnostic item');
      render();
      return;
    }
    let fileType = 'Not found / inaccessible';
    let sizeStr = Number.isFinite(item?.sizeBytes) ? formatBytes(item.sizeBytes) : '—';
    let modifiedStr = '—';
    try {
      const lst = fs.lstatSync(targetPath);
      if (lst.isSymbolicLink()) {
        fileType = 'Symbolic link';
        try {
          const st = fs.statSync(targetPath);
          sizeStr = st.isFile() ? formatBytes(st.size) : '—';
          if (st.mtime) modifiedStr = st.mtime.toISOString();
        } catch {
          fileType = 'Broken symbolic link';
        }
      } else if (lst.isDirectory()) {
        fileType = 'Directory';
        if (lst.mtime) modifiedStr = lst.mtime.toISOString();
      } else if (lst.isFile()) {
        fileType = 'Regular file';
        sizeStr = formatBytes(lst.size);
        if (lst.mtime) modifiedStr = lst.mtime.toISOString();
      } else {
        fileType = 'Special file';
      }
    } catch (err) {
      fileType = `Unavailable (${err?.code || err?.message || 'stat failed'})`;
    }

    const lines = [
      `Path:     ${sanitizeText(redactDoctorText(targetPath))}`,
      `Kind:     ${sanitizeText(item?.kind || 'unknown')}`,
      `Type:     ${sanitizeText(fileType)}`,
      `Size:     ${sanitizeText(sizeStr)}`,
      `Modified: ${sanitizeText(modifiedStr)}`,
    ];
    if (item?.detail) {
      lines.push('', `Detail:   ${sanitizeText(redactDoctorText(item.detail))}`);
    }
    lines.push(
      '',
      'Note: Text preview is restricted to config/MCP/rule files; binary and runtime artifacts display metadata only.'
    );
    state.textModal = {
      title: `Metadata · ${sanitizeText(redactDoctorText(item?.title || path.basename(targetPath)))}`,
      subtitle: `${sanitizeText(item?.kind || 'artifact')} · metadata only`,
      url: null,
      scrollOffset: 0,
      lines,
    };
    render();
  }

  function previewDoctorItem(item) {
    if (!item || typeof item !== 'object') return;
    if ((item.kind === 'skill-override' || item.kind === 'skill-duplicate') && item.skill) {
      const skPaths = Array.isArray(item.skill.paths) ? item.skill.paths : [];
      if (skPaths.length >= 2) {
        previewEcosystemItem({
          kind: 'skill',
          name: item.skill.name || item.title,
          path: item.path || skPaths[0],
          skill: item.skill,
          doctorRedact: true,
        });
        return;
      }
    }
    if (item.kind === 'lsp-broken' && (item.lsp?.configPath || item.configPath)) {
      previewEcosystemItem({
        kind: 'lsp',
        name: item.title,
        path: item.lsp?.configPath || item.configPath,
        lsp: item.lsp,
      });
      return;
    }
    if (TIER3_FILE_BACKED_PREVIEW_KINDS.has(item.kind) && (item.path || item.mcp?.configPath || item.configResult?.filePath)) {
      const preview = buildRedactedDoctorPreview(item, { fixTier: item.fixTier || getItemFixTier(item) });
      state.textModal = {
        title: preview.title,
        subtitle: preview.subtitle,
        url: null,
        doctorItem: item,
        scrollOffset: 0,
        lines: preview.lines,
      };
      render();
      return;
    }
    previewDoctorMetadataModal(item);
  }

  function askAgentForDoctorItem(item, { forcePicker = false } = {}) {
    if (!item || typeof item !== 'object') {
      setNotice('info', 'Select a Doctor finding first to ask an agent');
      render();
      return;
    }
    const prompt = buildRedactedDoctorHandoffPrompt(item, {
      fixTier: item.fixTier || getItemFixTier(item),
      appVersion: state.appVersion,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
    });
    actions.openTroubleshootAgentPicker(prompt, {
      title: redactDoctorText(item.title || item.kind || 'Doctor diagnostic'),
      ok: item.severity === 'error' ? false : undefined,
      lines: prompt.split('\n'), sourceItemKey: item.key ?? null,
      troubleshootContext: buildDoctorTroubleshootContext(item, state),
      ...(forcePicker ? { forcePicker: true } : {}),
    });
  }

  return {
    inspectMultiCopyEntries,
    getMultiCopyEntries,
    summarizeCompanionDiff,
    buildDiffModalForItem,
    buildInstalledEcoPreviewItem,
    openSkillInDoctor,
    previewEcosystemItem,
    redactDoctorDiffText,
    previewDoctorMetadataModal,
    previewDoctorItem,
    askAgentForDoctorItem,
  };
}

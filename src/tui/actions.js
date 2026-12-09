import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { formatSkillVersionTag } from './ecosystem.js';
import { createSettingsModalState, formatNetworkTimeout, redactRegistryUrl } from './settings.js';
import { loadBundledWhatsNew, createWelcomeModalState } from './welcome.js';
import { createCommandPaletteState } from './palette.js';
import {
  buildTroubleshootingBundle,
  buildShortTroubleshootPrompt,
  getPasteShortcutLabel,
  listTroubleshootingAgents,
} from './troubleshoot.js';
import { compareFilesRedacted } from '../diff.js';
import { redactSecretsText } from '../redaction.js';
import { theme, sanitizeText, setIconMode, setTheme, getTheme, listThemes } from '../ansi.js';
import { reloadCustomThemes } from '../themes.js';
import { HM_RELEASES_URL } from '../self-update.js';
import { formatRelativeAge } from '../wsl.js';
import { DEFAULT_CONFIG, getConfigPath } from '../config.js';
import { attachDesktopApps } from '../desktop.js';
import { attachProcessInfo } from '../processes.js';
import { joinProcessesWithMuxPanes } from '../mux/index.js';
import { preflightHarnessBinary } from '../cli/launch.js';
import { previewEcosystemItem as buildEcosystemPreview, resolveSafeDiffReadPath } from '../ecosystem.js';
import {
  TIER3_FILE_BACKED_PREVIEW_KINDS,
  getItemFixTier,
  planHmShadowedFix,
  buildRedactedDoctorPreview,
  buildRedactedDoctorHandoffPrompt,
  redactDoctorText,
} from '../doctor-fixers.js';
import { formatBytes } from '../updater.js';
import {
  TAB_FILTERS,
  TAB_BY_ID,
  getCanonicalTabIndex,
  getEffectiveUi,
  getVisibleTabs,
  getTabId,
  getTopActiveModal,
  itemKey,
  redactUrlsInNoticeText,
  applyConfigPinsAndIgnores,
} from './state.js';
import {
  normalizeSkillVersionKey,
  findMatchingSkillDoctorDiagIndex,
  hasSkillDoctorDiagnostic,
  resolveSkillCopyVersionInfo,
  getListForTab,
} from './lists.js';
import { createDoctorFixActions } from './actions/doctor-fixes.js';
import { createCleanupActions } from './actions/cleanup.js';
import { createInstallActions } from './actions/install.js';
import { createBackupActions } from './actions/backup.js';

export { doesDoctorPlanDeleteFiles } from './actions/doctor-fixes.js';

export function formatSafeAgentName(agent) {
  return (
    sanitizeText(agent?.name || agent?.id || 'agent')
      .replace(/[\r\n]+/g, ' ')
      .trim() || 'agent'
  );
}

export function createTuiActions({ state, runtime, services, core }) {
  const {
    loadConfig,
    saveConfigSafe,
    resolveIconMode,
    listWslDistros,
    scanWslDistro,
    scanDesktopApps,
    fetchReleaseNotes,
    openExternalTarget,
    runSelfUpdate,
    scanRecentSessions,
    openSessionInTerminal,
    terminateWslDistro,
    shutdownWsl,
    createPreMutationBackup,
    detectActiveMux,
    launchInMux,
    listLiveMuxPanes,
    focusMuxPane,
    peekMuxPane,
    launchDesktopApp,
  } = services;
  const {
    stdout,
    env = process.env,
    iconOverride = null,
    releaseNotesTracker,
    wslScanTracker,
    desktopToggleTracker,
    applyMouseMode,
    applyNoColorMode,
    applyOscProgressMode,
    applyNetworkTimeoutConfig,
    resetFrameBuffer,
    triggerExit,
    setNotice,
    copyTextToClipboard,
    persistConfig,
    replacePersistedConfig,
    rebuildDiscoverCatalog,
    beginBusy,
    endBusy,
    resetTabSelection,
    getActiveItem,
    applyConfigState,
    render,
    recomputeDoctorDiagnostics,
    refreshAll,
    refreshDiscoverCatalog,
    runInModal,
    launchTroubleshootingAgent,
  } = core;

  // Extracted controllers and the functions still defined below reach each other through this aggregate.
  /** @type {Record<string, any>} */
  const actions = {};
  const ctx = { state, runtime, services, core, actions };
  Object.assign(
    actions,
    createDoctorFixActions(ctx),
    createCleanupActions(ctx),
    createInstallActions(ctx),
    createBackupActions(ctx),
    {
      buildModalBundle,
      buildTextModalBundle,
      openTroubleshootAgentPicker,
      openDedupePicker,
      openHmShadowedPicker,
      openReleaseNotesModal,
      openSessionsMenu,
      showErrorDetails,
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
      toggleDesktopDetection,
      scanTargetWslDistro,
      confirmStopWsl,
      confirmSelfUpdate,
      openThemeSelector,
      resolveEffectiveIconWithOverrides,
      applyDetectDesktopAppsTransition,
      openSettingsModal,
      openWelcomeModal,
      scrollDetailPopup,
      openDetailPopup,
      copySelectedItemPrimaryTarget,
      openCommandPalette,
      openNoticesModal,
      previewThemeIndex,
      saveSelectedTheme,
      cancelThemeSelector,
      normalizeSectionFilter,
      switchToTab,
      toggleViewModeAction,
      toggleDensityAction,
      toggleReducedMotionAction,
      cycleIconModeAction,
      getWelcomeCallbacks,
      toggleMouseAction,
      getSettingsCallbacks,
      refreshLiveMuxPanes,
      focusSelectedMuxPane,
      peekSelectedMuxPane,
      launchHarnessItem,
      getCommandPaletteActions,
    }
  );

  function buildModalBundle(m) {
    return buildTroubleshootingBundle({
      title: m?.title || 'Command Output',
      commandLabel: m?.commandLabel || null,
      ok: m?.running ? undefined : m?.ok,
      cancelled: Boolean(m?.cancelled),
      exitCode: Number.isInteger(m?.exitCode) ? m.exitCode : null,
      signal: m?.signal || null,
      truncatedHead: Boolean(m?.truncatedHead),
      lines: m?.lines || [],
      appVersion: state.appVersion,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
    });
  }

  function buildTextModalBundle(tm) {
    return buildTroubleshootingBundle({
      title: tm?.title || 'Details',
      commandLabel: tm?.url || null,
      ok: typeof tm?.title === 'string' && tm.title.startsWith('Error') ? false : undefined,
      cancelled: false,
      exitCode: null,
      lines: tm?.lines || [],
      appVersion: state.appVersion,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
    });
  }

  function openTroubleshootAgentPicker(bundle, promptOpts = {}) {
    const agents = listTroubleshootingAgents(state.harnesses);
    const sourceModal = state.modal;
    const sourceTextModal = state.textModal;
    // Capture the overlay stack too: an action menu or any other modal opened while the clipboard copy is
    // in flight must not be replaced by the picker.
    const sourceActionMenu = state.actionMenu;
    const sourceTopModal = getTopActiveModal(state);
    // Capture the originating tab (and, for Doctor handoffs, the finding key) BEFORE the async clipboard
    // copy so a picker for a finding the user already navigated away from is discarded.
    const sourceTab = state.tab;
    const { sourceItemKey, ...shortPromptOpts } = promptOpts || {};
    const hasSourceItemKey = sourceItemKey !== undefined;
    const isSourceStillActive = () => {
      if (state.tab !== sourceTab) return false;
      if (!hasSourceItemKey) return true;
      return (getActiveItem(getTabId(state.tab, state))?.key ?? null) === sourceItemKey;
    };
    const openRedactedBundleModal = () => {
      state.textModal = {
        title: 'Redacted Troubleshooting Bundle',
        lines: String(bundle || '').split('\n'),
        scrollOffset: 0,
      };
      render();
    };

    copyTextToClipboard(bundle, {
      pendingMessage: 'Copying redacted bundle…',
      onResult: (copied) => {
        if (runtime.exited || runtime.tuiSuspended || state.modal !== sourceModal || state.textModal !== sourceTextModal) return;
        if (state.actionMenu !== sourceActionMenu || getTopActiveModal(state) !== sourceTopModal) return;
        if (!isSourceStillActive()) return;
        const pasteKey = getPasteShortcutLabel(process.platform);
        const isPosixTerminal = process.platform !== 'darwin' && process.platform !== 'win32';
        const pastePickerKeys = isPosixTerminal ? `${pasteKey}/Ctrl+Shift+V` : pasteKey;
        const shortPrompt = buildShortTroubleshootPrompt({
          ...shortPromptOpts,
          clipboardCopied: copied,
          platform: process.platform,
        });
        if (agents.length === 0) {
          if (copied) {
            setNotice('info', `Copied redacted error output — review and press ${pastePickerKeys} to paste into your AI agent`);
          } else {
            openRedactedBundleModal();
            setNotice('warn', 'No installed AI agent found and clipboard is unavailable — showing redacted bundle');
          }
          return;
        }

        if (!copied) {
          const promptAgents = agents.filter((a) => !a.usesClipboardOnly);
          if (promptAgents.length === 0) {
            openRedactedBundleModal();
            setNotice('warn', 'Clipboard unavailable for paste-only agents — showing redacted bundle instead');
            return;
          }
          state.actionMenu = {
            title: 'Troubleshoot with Agent',
            subtitle: 'Clipboard unavailable — choose a prompt-capable agent or view redacted bundle',
            selected: 0,
            actions: [
              ...promptAgents.map((agent) => ({
                label: formatSafeAgentName(agent),
                hint: 'interactive · short prompt (no clipboard)',
                run: () => launchTroubleshootingAgent(agent, bundle, shortPrompt, { copied: false }),
              })),
              {
                label: 'View redacted bundle',
                hint: 'copy manually from modal',
                run: openRedactedBundleModal,
              },
            ],
          };
          render();
          return;
        }

        state.actionMenu = {
          title: 'Troubleshoot with Agent',
          subtitle: isPosixTerminal
            ? `Pick an agent, then review & paste (${pastePickerKeys}) in it`
            : `Pick an agent, then review & press ${pasteKey} inside it to paste`,
          selected: 0,
          actions: agents.map((agent) => ({
            label: formatSafeAgentName(agent),
            hint: agent.usesClipboardOnly
              ? `interactive · ${pastePickerKeys} paste`
              : `prompt + ${pastePickerKeys} paste`,
            run: () => launchTroubleshootingAgent(agent, bundle, shortPrompt, { copied: true }),
          })),
        };
        render();
      },
    });
  }

  function openDedupePicker(harness) {
    if (!harness || !harness.duplicates?.length) {
      state.statusMessage = harness ? `${harness.name} has no duplicate installs` : 'No harness selected';
      render();
      return;
    }
    const copies = [
      {
        role: 'ACTIVE',
        source: harness.source,
        version: harness.installedVersion,
        path: harness.activePath,
        sizeBytes: harness.sizeBytes,
        removeAction: harness.removeAction,
      },
      ...harness.duplicates.map((d) => ({
        role: 'DUPLICATE',
        source: d.source,
        version: d.version || 'unknown',
        path: d.path,
        sizeBytes: d.sizeBytes,
        removeAction: d.removeAction,
      })),
    ];
    state.picker = { harness, copies, selected: 0 };
    render();
  }

  async function openHmShadowedPicker(item, opts = {}) {
    if (!item || item.kind !== 'hm-shadowed') return;
    const plan = await planHmShadowedFix(item, {
      cwd: process.cwd(),
      ...opts,
    });
    const installs = Array.isArray(plan.installs) ? plan.installs : [];
    if (installs.length < 2) {
      setNotice('info', plan.reason || 'Fewer than 2 hm installations detected');
      render();
      return;
    }
    const hasAnyRemovable = installs.some((inst) => inst.removable);
    if (!hasAnyRemovable) {
      state.textModal = {
        title: `Manual Guidance · ${item.title || 'Shadowed hm Installs'}`,
        subtitle: 'No installations can be removed automatically',
        lines: [
          plan.reason || 'Detected hm installations are git checkouts or unmanaged binaries and will not be deleted automatically.',
          '',
          ...(plan.manualGuidance ? String(plan.manualGuidance).split('\n') : []),
        ].filter((l, idx, arr) => l !== '' || (idx > 0 && arr[idx - 1] !== '')),
        scrollOffset: 0,
      };
      render();
      return;
    }
    const recIdx = Number(plan.recommendedKeepIndex || 1);
    const copies = installs.map((inst) => ({
      index: inst.index,
      role: inst.isActive ? 'ACTIVE' : 'SHADOWED',
      source: inst.installType || 'manual',
      version: inst.version || '—',
      path: inst.execPath || inst.installDir || '—',
      recommended: inst.index === recIdx,
      removable: Boolean(inst.removable),
      unremovableReason: inst.unremovableReason || null,
      install: inst,
    }));
    state.picker = {
      kind: 'hm-shadowed',
      title: 'Resolve Shadowed hm Installs',
      subtitle: 'Choose which hm installation to KEEP (config.json & backups are preserved):',
      item,
      copies,
      selected: Math.max(0, Math.min(recIdx - 1, copies.length - 1)),
    };
    render();
  }

  async function openReleaseNotesModal(harness) {
    if (!harness) return;
    const reqId = releaseNotesTracker.next();
    runtime.pendingReleaseNotesReqId = reqId;
    beginBusy(`Fetching release notes for ${harness.name}…`);
    render();
    try {
      const notes = await fetchReleaseNotes(harness);
      if (!releaseNotesTracker.isCurrent(reqId) || runtime.pendingReleaseNotesReqId !== reqId) return;
      const headerLines = [
        `Source:    ${notes.source}`,
        `Version:   ${notes.version}${notes.publishedAt ? `  (published ${notes.publishedAt})` : ''}`,
        notes.url ? `URL:       ${notes.url}` : '',
        '',
      ].filter((l, i) => l !== '' || i === 3);
      state.textModal = {
        title: `Release Notes · ${harness.name}`,
        subtitle: notes.version || '',
        url: notes.url || null,
        scrollOffset: 0,
        lines: [...headerLines, ...String(notes.body || '').split(/\r?\n/)],
      };
    } catch (err) {
      if (releaseNotesTracker.isCurrent(reqId) && runtime.pendingReleaseNotesReqId === reqId) {
        setNotice('error', `Failed to fetch release notes for ${harness.name}: ${err?.message || err}`);
      }
    } finally {
      if (runtime.pendingReleaseNotesReqId === reqId) runtime.pendingReleaseNotesReqId = 0;
      endBusy(releaseNotesTracker.isCurrent(reqId));
      render();
    }
  }

  function openSessionsMenu(harness) {
    const sessions = scanRecentSessions(9, harness?.id || null);
    if (sessions.length === 0) {
      state.statusMessage = `No recent local sessions found for ${harness?.name || 'harnesses'}`;
      render();
      return;
    }
    state.actionMenu = {
      title: `Recent Sessions · ${harness?.name || 'All'}`,
      subtitle: 'Select a session to resume in a new terminal tab',
      selected: 0,
      actions: sessions.map((s) => ({
        label: s.title,
        hint: `${formatRelativeAge(s.mtimeMs)} · ${s.resumeLabel.slice(0, 26)}`,
        run: () => {
          const res = openSessionInTerminal(s);
          state.statusMessage = res.ok ? `Opened session (${s.resumeLabel})` : `Failed: ${res.error}`;
          render();
        },
      })),
    };
    render();
  }

  function showErrorDetails(title, errors, extraHint = null) {
    const lines = [];
    for (const e of errors || []) {
      lines.push(`File:  ${e.path || 'unknown'}`);
      lines.push(`Error: ${e.error || String(e)}`);
      lines.push('');
    }
    if (extraHint) lines.push(extraHint);
    const firstErr = errors?.[0]?.error || 'Operation failed';
    setNotice('error', `${title}: ${firstErr}`);
    state.textModal = {
      title: `Error · ${title}`,
      subtitle: `${(errors || []).length} error(s)`,
      url: null,
      scrollOffset: 0,
      lines,
    };
  }

  function inspectMultiCopyEntries(item) {
    if (!item || typeof item !== 'object') return { copies: [], rejected: [] };
    // Never diff raw structured config files backing hooks/plugins (must stay behind allowlisted preview)
    if (item.kind === 'hook') return { copies: [], rejected: [] };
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
    const pairs = [];
    for (let i = 1; i < enrichedCopies.length; i++) {
      pairs.push({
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
    state.filter = '';
    state.filtering = false;
    state.inspectorScroll = 0;

    const effective = getEffectiveUi(state);
    if (effective.visibleTabIds.includes('doctor')) {
      if (state.tempRevealedTab && state.tempRevealedTab !== 'doctor') {
        state.tempRevealedTab = null;
      }
    } else {
      state.tempRevealedTab = 'doctor';
    }
    const visible = getVisibleTabs(state);
    const visIdx = visible.findIndex((t) => t.id === 'doctor');
    state.tab = visIdx >= 0 ? visIdx : 0;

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
                '─'.repeat(60),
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
              '─'.repeat(60),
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

  function askAgentForDoctorItem(item) {
    if (!item || typeof item !== 'object') {
      setNotice('info', 'Select a Doctor finding first to ask an agent');
      render();
      return;
    }
    const tier = item.fixTier || getItemFixTier(item);
    const prompt = buildRedactedDoctorHandoffPrompt(item, {
      fixTier: tier,
      appVersion: state.appVersion,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
    });
    openTroubleshootAgentPicker(prompt, {
      title: redactDoctorText(item.title || item.kind || 'Doctor diagnostic'),
      ok: item.severity === 'error' ? false : undefined,
      lines: prompt.split('\n'),
      sourceItemKey: item.key ?? null,
    });
  }

  async function toggleDesktopDetection() {
    const nextVal = !state.detectDesktopApps;
    const res = persistConfig({ detectDesktopApps: nextVal });
    if (!res?.ok) {
      render();
      return;
    }
    const reqId = desktopToggleTracker.next();
    state.detectDesktopApps = nextVal;
    if (state.detectDesktopApps) {
      beginBusy('Scanning companion desktop apps…');
      render();
      try {
        const desktopInfo = await scanDesktopApps();
        if (!desktopToggleTracker.isCurrent(reqId) || !state.detectDesktopApps) {
          return;
        }
        state.desktopInfo = desktopInfo;
        attachDesktopApps(state.harnesses, state.desktopInfo);
        state.statusMessage = `Desktop app detection enabled (${state.desktopInfo.installed.length} found)`;
      } catch (err) {
        if (desktopToggleTracker.isCurrent(reqId) && state.detectDesktopApps) {
          setNotice('error', `Desktop app scan failed: ${err?.message || err}`);
        }
      } finally {
        endBusy(false);
        if (!desktopToggleTracker.isCurrent(reqId) || !state.detectDesktopApps) {
          render();
        }
      }
    } else {
      state.desktopInfo = { apps: [], installed: [], appxAvailable: false };
      attachDesktopApps(state.harnesses, null);
      state.statusMessage = 'Desktop app detection disabled';
    }
    if (!desktopToggleTracker.isCurrent(reqId)) {
      render();
      return;
    }
    recomputeDoctorDiagnostics();
    rebuildDiscoverCatalog();
    render();
  }

  async function scanTargetWslDistro(distroName) {
    if (!distroName) return;
    const reqId = wslScanTracker.next();
    beginBusy(`Scanning WSL ${distroName}…`);
    render();
    try {
      const scanRes = await scanWslDistro(distroName);
      if (!wslScanTracker.isCurrent(reqId)) return;
      state.wslScans.set(distroName, scanRes);
      const nextInfo = await listWslDistros();
      if (!wslScanTracker.isCurrent(reqId)) return;
      state.wslInfo = nextInfo;
      const lspCount = (scanRes.lsps || []).filter((l) => l && (l.installed || l.opencodeConfigured)).length;
      state.statusMessage = scanRes.error
        ? `WSL scan error: ${scanRes.error}`
        : `Scanned ${distroName}: ${scanRes.harnesses.length} CLI(s)${lspCount > 0 ? `, ${lspCount} LSP(s)` : ''}`;
    } catch (err) {
      if (wslScanTracker.isCurrent(reqId)) {
        setNotice('error', `WSL scan error (${distroName}): ${err?.message || err}`);
      }
    } finally {
      endBusy(false);
      render();
    }
  }

  function confirmStopWsl(distro) {
    const runningDistros = (state.wslInfo.distros || []).filter((d) => d.state === 'Running');
    if (runningDistros.length === 0) {
      state.statusMessage = 'All WSL distros are already stopped';
      render();
      return;
    }
    const targetName = distro?.state === 'Running' ? distro.name : null;
    state.confirm = {
      title: targetName ? `Stop WSL distro · ${targetName}` : 'Shut down WSL2 VM',
      destructive: true,
      selected: 1,
      lines: targetName
        ? [
            `Command: ${theme.accent2(`wsl.exe --terminate ${targetName}`)}`,
            `Effect:  Stops ${targetName} (cached harness inventory stays visible in hm).`,
          ]
        : [
            `Command: ${theme.accent2('wsl.exe --shutdown')}`,
            `Effect:  Stops ${runningDistros.length} running distro(s) & WSL2 VM to reclaim RAM.`,
          ],
      onConfirm: async () => {
        beginBusy(targetName ? `Stopping ${targetName}…` : 'Shutting down WSL2…');
        render();
        try {
          const res = targetName ? await terminateWslDistro(targetName) : await shutdownWsl();
          state.wslInfo = await listWslDistros();
          // Mark cached scans cleanly if distro stopped
          for (const d of state.wslInfo.distros || []) {
            if (d.state === 'Stopped' && state.wslScans.has(d.name)) {
              state.wslScans.set(d.name, { ...state.wslScans.get(d.name), cached: true });
            }
          }
          state.statusMessage = res.ok
            ? targetName
              ? `Stopped ${targetName}`
              : 'WSL2 shut down — RAM freed'
            : `WSL stop failed: ${res.error}`;
        } catch (err) {
          setNotice('error', `WSL stop failed: ${err?.message || err}`);
        } finally {
          endBusy(false);
          render();
        }
      },
    };
    render();
  }

  function confirmSelfUpdate() {
    state.filtering = false;
    const su = state.selfUpdate;
    if (!su?.updateAvailable) {
      setNotice('info', `hm v${state.appVersion} is up to date.`);
      render();
      return;
    }
    const installMode = su.installMode || (su.isGitCheckout ? 'git' : 'manual');
    const canSelfUpdate =
      typeof su.canSelfUpdate === 'boolean'
        ? su.canSelfUpdate
        : installMode === 'git' || installMode === 'release' || installMode === 'npm';
    if (!canSelfUpdate) {
      if (installMode === 'homebrew') {
        setNotice('info', 'Managed by Homebrew — run: brew update && brew upgrade harness-mgr');
        render();
        return;
      }
      openExternalTarget(su.releaseUrl || HM_RELEASES_URL);
      setNotice('info', `Opened release page: ${su.releaseUrl || HM_RELEASES_URL}`);
      render();
      return;
    }
    const safeLatest = sanitizeText(String(su.latestVersion || '')).replace(/^v/i, '');
    let actionLine;
    let noteLine;
    if (installMode === 'release') {
      const scriptHint = IS_WIN
        ? `install.ps1 -Version v${safeLatest} -Yes`
        : `install.sh --version v${safeLatest} --yes`;
      actionLine = `Action:   ${theme.accent2(scriptHint)}`;
      noteLine = 'Note:     Updates this installer-managed release directory in place.';
    } else if (installMode === 'npm') {
      actionLine = `Action:   ${theme.accent2(`npm install -g harness-mgr@${safeLatest}`)}`;
      noteLine = 'Note:     Updates the global npm package in place.';
    } else {
      actionLine = `Action:   ${theme.accent2('git fetch --tags origin && git pull --ff-only')}`;
      noteLine = 'Note:     Refuses automatically if uncommitted local edits exist.';
    }
    state.confirm = {
      title: `Self-update hm (v${su.currentVersion} → v${su.latestVersion})`,
      lines: [
        `Current:  ${theme.subtle(`v${su.currentVersion}`)}`,
        `Latest:   ${theme.ok(`v${su.latestVersion}`)}${su.publishedAt ? theme.muted(` (${su.publishedAt})`) : ''}`,
        actionLine,
        noteLine,
      ],
      onConfirm: async () => {
        let selfUpdateResult = null;
        await runInModal(
          `Self-updating hm → v${su.latestVersion}`,
          async (onLine, signal) => {
            selfUpdateResult = await runSelfUpdate(onLine, { signal, expectedVersion: su.latestVersion });
            return selfUpdateResult;
          },
          {
            allowRestart: true,
            actionLabel: 'Self-updating hm',
            beforeVersion: su.currentVersion,
            versionTarget: { kind: 'self' },
          }
        );
        if (selfUpdateResult?.ok && state.modal?.cancelled) {
          state.modal.cancelled = false;
          state.modal.ok = true;
          render();
        }
      },
    };
    render();
  }

  function openThemeSelector() {
    reloadCustomThemes();
    const themes = listThemes();
    const curId = getTheme().id;
    const curIdx = Math.max(0, themes.findIndex((t) => t.id === curId));
    state.filtering = false;
    state.themeModal = { themes, selected: curIdx, originalThemeId: curId };
    render();
  }

  function resolveEffectiveIconWithOverrides(configIcons, { ignoreOverrides = false } = {}) {
    const activeIconOv = ignoreOverrides
      ? null
      : state.sessionUiOverrides?.icons || state.sessionUiOverrides?.iconOverride || (!state.sessionUiOverrides?.iconsCleared ? iconOverride : null) || null;
    const ignoreEnv = Boolean(ignoreOverrides || state.sessionUiOverrides?.iconsCleared);
    return resolveIconMode(configIcons, activeIconOv, { env, stdout, ignoreEnv });
  }

  function applyDetectDesktopAppsTransition(wantDesktop) {
    if (wantDesktop === state.detectDesktopApps) return;
    const reqId = desktopToggleTracker?.next?.() ?? 0;
    state.detectDesktopApps = wantDesktop;
    if (wantDesktop) {
      if (typeof scanDesktopApps !== 'function') return;
      beginBusy?.('Scanning companion desktop apps…');
      Promise.resolve(scanDesktopApps())
        .then((desktopInfo) => {
          if (desktopToggleTracker && !desktopToggleTracker.isCurrent(reqId)) return;
          if (!state.detectDesktopApps) return;
          state.desktopInfo = desktopInfo;
          attachDesktopApps(state.harnesses, desktopInfo);
          if (state.processInfo) {
            attachProcessInfo(state.harnesses, desktopInfo, state.processInfo);
          }
          recomputeDoctorDiagnostics?.();
          rebuildDiscoverCatalog?.();
        })
        .catch((err) => {
          if ((!desktopToggleTracker || desktopToggleTracker.isCurrent(reqId)) && state.detectDesktopApps) {
            setNotice('error', `Desktop app scan failed: ${err?.message || err}`);
          }
        })
        .finally(() => {
          endBusy?.(true);
          render();
        });
    } else {
      desktopToggleTracker?.invalidate?.();
      state.desktopInfo = { apps: [], installed: [], appxAvailable: false };
      attachDesktopApps(state.harnesses, null);
      if (state.processInfo) {
        attachProcessInfo(state.harnesses, null, state.processInfo);
      }
      recomputeDoctorDiagnostics?.();
      rebuildDiscoverCatalog?.();
    }
  }

  function openSettingsModal() {
    state.filtering = false;
    state.detailPopup = null;
    const freshConfig = loadConfig();
    state.discoverLimit =
      typeof freshConfig.discoverLimitPerCategory === 'number'
        ? freshConfig.discoverLimitPerCategory
        : DEFAULT_CONFIG.discoverLimitPerCategory;
    applyDetectDesktopAppsTransition(Boolean(freshConfig.detectDesktopApps));
    applyConfigPinsAndIgnores(state.harnesses, freshConfig);
    reloadCustomThemes();
    if (state.sessionUiOverrides?.theme) {
      const overrideId = String(state.sessionUiOverrides.theme).trim().toLowerCase();
      if (listThemes().some((t) => t.id === overrideId)) {
        setTheme(overrideId);
      } else {
        setTheme(freshConfig.theme || DEFAULT_CONFIG.theme);
        state.sessionUiOverrides = {
          ...state.sessionUiOverrides,
          theme: null,
          themeSource: null,
        };
      }
    } else if (freshConfig.theme) {
      setTheme(freshConfig.theme);
    }
    if (!(state.sessionUiOverrides?.icons || state.sessionUiOverrides?.iconOverride)) {
      const nextIcon = resolveEffectiveIconWithOverrides(freshConfig.icons);
      setIconMode(nextIcon.mode);
      state.iconInfo = nextIcon;
    }
    if (typeof state.sessionUiOverrides?.mouse !== 'boolean') {
      const nextMouse = Boolean(freshConfig.mouse ?? true);
      if (nextMouse !== state.mouseEnabled) {
        state.mouseEnabled = nextMouse;
        applyMouseMode?.(state.mouseEnabled);
      }
    }
    applyNoColorMode?.(freshConfig.noColor === true);
    applyOscProgressMode?.(freshConfig.oscProgress !== false);
    applyNetworkTimeoutConfig?.(freshConfig.networkTimeout ?? null);
    applyConfigState(freshConfig);
    resetFrameBuffer?.();
    state.settingsModal = createSettingsModalState(freshConfig, state.harnesses, {
      sessionOverrides: state.sessionUiOverrides,
    });
    render();
  }

  function openWelcomeModal(mode = 'manual') {
    state.filtering = false;
    state.settingsModal = null;
    state.paletteModal = null;
    state.detailPopup = null;
    const curCfg = loadConfig();
    state.config = curCfg;
    const wn = state.whatsNew || loadBundledWhatsNew(state.appVersion);
    state.whatsNew = wn;
    state.welcomeModal = createWelcomeModalState({
      mode,
      config: curCfg,
      whatsNew: wn,
      sessionOverrides: state.sessionUiOverrides,
      activeTheme: getTheme()?.id,
      activeIcons: state.iconInfo?.setting || curCfg.icons,
    });
    render();
  }

  function scrollDetailPopup(delta) {
    if (!state.detailPopup) return;
    const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.detailPopupMaxScroll) || 0));
    const cur = Math.max(0, Math.min(maxScroll, Math.floor(Number(state.detailPopup.scroll) || 0)));
    state.detailPopup.scroll = Math.max(0, Math.min(maxScroll, cur + delta));
  }

  function openDetailPopup() {
    const list = getListForTab(state, state.tab);
    if (list.length === 0) {
      state.statusMessage = 'No item selected to inspect';
      render();
      return;
    }
    state.filtering = false;
    state.detailPopup = { scroll: 0 };
    render();
  }

  function copySelectedItemPrimaryTarget() {
    const tabId = getTabId(state.tab, state);
    const item = getActiveItem();
    if (!item) return;
    let target = null;
    let label = 'detail';
    if (tabId === 'installed') {
      if (item.kind === 'distro') {
        target = item.distro?.name || null;
        label = 'distro name';
      } else if (item.kind === 'wsl-harness') {
        target = item.harness?.activePath || item.harness?.name || null;
        label = 'WSL binary path';
      } else if (item.kind === 'wsl-lsp') {
        target = item.lsp?.path || item.lsp?.name || null;
        label = 'WSL LSP path';
      } else if (item.itemKind === 'app') {
        target = item.installPath || item.name || null;
        label = 'install path';
      } else {
        target = item.activePath || item.updateAction?.label || item.name || null;
        label = 'binary path';
      }
    } else if (tabId === 'discover') {
      target = item.defaultInstall?.label || item.homepage || item.name || null;
      label = item.defaultInstall?.label ? 'install command' : 'URL';
    } else {
      target = item.path || item.duplicate?.path || item.artifact?.path || item.harness?.activePath || item.title || item.name || null;
      label = 'path';
    }
    if (!target) {
      setNotice('info', 'Nothing to copy for selected item');
      render();
      return;
    }
    copyTextToClipboard(String(target), {
      onResult: (ok) => {
        setNotice(ok ? 'ok' : 'warn', ok ? `Copied ${label}: ${target}` : 'Clipboard unavailable');
      },
    });
  }

  function openCommandPalette() {
    state.filtering = false;
    state.detailPopup = null;
    state.paletteModal = createCommandPaletteState();
    render();
  }

  function openNoticesModal() {
    state.filtering = false;
    state.detailPopup = null;
    state.noticesModal = { scrollOffset: 0 };
    render();
  }

  function previewThemeIndex(tm, nextIdx) {
    const clamped = Math.max(0, Math.min(nextIdx, tm.themes.length - 1));
    tm.selected = clamped;
    setTheme(tm.themes[clamped].id);
    render();
  }

  function saveSelectedTheme(tm) {
    const chosen = tm.themes[tm.selected];
    if (chosen) {
      setTheme(chosen.id);
      const res = persistConfig({ theme: chosen.id });
      if (res?.ok) {
        if (state.settingsModal?.configSnapshot) {
          state.settingsModal.configSnapshot.theme = chosen.id;
        }
        applyConfigState(res.config || loadConfig(), { clearSessionThemeOverride: true });
        setNotice('ok', `Theme saved: ${chosen.name} (${chosen.id})`);
      } else {
        setTheme(tm.originalThemeId);
        resetFrameBuffer?.();
      }
    }
    state.themeModal = null;
    render();
  }

  function cancelThemeSelector(tm) {
    setTheme(tm.originalThemeId);
    state.themeModal = null;
    state.statusMessage = 'Theme reverted';
    render();
  }

  function normalizeSectionFilter(tabId, filterId) {
    if (!filterId) return 'all';
    if (tabId === 'ecosystem') {
      if (filterId === 'rules') return 'rule';
      if (filterId === 'configs') return 'config';
      if (filterId === 'skills') return 'skill';
    }
    const defs = TAB_FILTERS[tabId] || [];
    return defs.some((d) => d.id === filterId) ? filterId : 'all';
  }

  function switchToTab(tabId, filterId = null) {
    if (!TAB_BY_ID.has(tabId)) return;
    const effective = getEffectiveUi(state);
    if (effective.visibleTabIds.includes(tabId)) {
      if (state.tempRevealedTab && state.tempRevealedTab !== tabId) {
        state.tempRevealedTab = null;
      }
    } else {
      state.tempRevealedTab = tabId;
    }
    const visible = getVisibleTabs(state);
    const visIdx = visible.findIndex((t) => t.id === tabId);
    state.tab = visIdx >= 0 ? visIdx : 0;
    if (filterId) {
      state.tabFilter[tabId] = normalizeSectionFilter(tabId, filterId);
      if (state.tabFilterScroll && typeof state.tabFilterScroll === 'object') {
        delete state.tabFilterScroll[tabId];
      }
      resetTabSelection(tabId);
    }
    state.detailPopup = null;
    state.inspectorScroll = 0;
    state.filtering = false;
    render();
  }

  function toggleViewModeAction() {
    const curMode = getEffectiveUi(state).viewMode;
    const nextMode = curMode === 'full' ? 'simple' : 'full';
    const res = persistConfig({ viewMode: nextMode });
    if (!res?.ok) {
      render();
      return;
    }
    if (nextMode === 'simple') {
      state.tempRevealedTab = null;
    }
    applyConfigState(res.config || loadConfig(), { clearSessionViewOverride: true });
    setNotice(
      'ok',
      nextMode === 'full'
        ? 'Switched to Full View (all tabs, chips, and split inspector)'
        : 'Switched to Simple View (press V for Full View, Space for details)'
    );
    render();
  }

  function toggleDensityAction() {
    const curDensity = getEffectiveUi(state).density;
    const nextDensity = curDensity === 'compact' ? 'comfortable' : 'compact';
    const res = persistConfig({ density: nextDensity });
    if (!res?.ok) {
      render();
      return;
    }
    applyConfigState(res.config || loadConfig());
    setNotice('ok', `Row density: ${nextDensity === 'compact' ? 'Compact' : 'Comfortable'}`);
    render();
  }

  function toggleReducedMotionAction() {
    const curReduced = Boolean(getEffectiveUi(state).reducedMotion);
    const nextReduced = !curReduced;
    const res = persistConfig({ reducedMotion: nextReduced });
    if (!res?.ok) {
      render();
      return;
    }
    applyConfigState(res.config || loadConfig());
    setNotice('ok', `Reduced motion: ${nextReduced ? 'ON' : 'OFF'}`);
    render();
  }

  function cycleIconModeAction() {
    const order = ['auto', 'nerd', 'unicode', 'ascii'];
    const curSetting =
      state.sessionUiOverrides?.icons ||
      state.sessionUiOverrides?.iconOverride ||
      state.config?.icons ||
      state.iconInfo?.setting ||
      'auto';
    const idx = order.indexOf(curSetting);
    const nextSetting = order[(idx + 1) % order.length];
    const res = persistConfig({ icons: nextSetting });
    if (!res?.ok) {
      render();
      return;
    }
    const nextIcon = resolveEffectiveIconWithOverrides(nextSetting, { ignoreOverrides: true });
    setIconMode(nextIcon.mode);
    state.iconInfo = nextIcon;
    applyConfigState(res.config || loadConfig(), { clearSessionIconOverride: true });
    const fontHint =
      nextIcon.mode === 'nerd' && state.iconInfo?.detection?.terminalFont
        ? ` (${state.iconInfo.detection.terminalFont})`
        : '';
    state.statusMessage = `Icons: ${nextSetting} (${nextIcon.mode})${fontHint}`;
    render();
  }

  function getWelcomeCallbacks() {
    return {
      onPreviewTheme: (themeId) => {
        setTheme(themeId);
      },
      onPreviewIcons: (iconSetting) => {
        const nextIcon = resolveEffectiveIconWithOverrides(iconSetting, { ignoreOverrides: true });
        setIconMode(nextIcon.mode);
        state.iconInfo = nextIcon;
      },
      onComplete: (patch = {}) => {
        const wm = state.welcomeModal;
        const isManual = wm?.mode === 'manual';
        const hasChanges = Object.keys(patch).length > 0;
        state.welcomeModal = null;
        if (isManual && !hasChanges) {
          render();
          return;
        }
        const fullPatch = isManual ? { ...patch } : { ...patch, lastSeenVersion: state.appVersion };
        const res = saveConfigSafe(fullPatch);
        if (res?.ok) {
          if (patch.theme) setTheme(patch.theme);
          if (patch.icons) {
            const nextIcon = resolveEffectiveIconWithOverrides(patch.icons, { ignoreOverrides: true });
            setIconMode(nextIcon.mode);
            state.iconInfo = nextIcon;
          }
          applyConfigState(res.config || loadConfig(), {
            clearSessionViewOverride: Boolean(patch.viewMode),
            clearSessionThemeOverride: Boolean(patch.theme),
            clearSessionIconOverride: Boolean(patch.icons),
          });
          if (hasChanges) {
            setNotice('ok', 'Welcome preferences saved');
          }
        } else {
          if (wm && wm.mode !== 'whats-new') {
            if (wm.originalTheme) setTheme(wm.originalTheme);
            if (wm.originalIcons) {
              const origIcon = resolveEffectiveIconWithOverrides(wm.originalIcons);
              setIconMode(origIcon.mode);
              state.iconInfo = origIcon;
            }
          }
          const codePart = res?.code ? ` (${res.code})` : '';
          setNotice('warn', `Could not save preferences${codePart}: ${res?.error || 'write error'}`);
        }
        render();
      },
      onSkip: () => {
        const wm = state.welcomeModal;
        const isManual = wm?.mode === 'manual';
        if (wm && wm.mode !== 'whats-new') {
          if (wm.originalTheme) setTheme(wm.originalTheme);
          if (wm.originalIcons) {
            const origIcon = resolveEffectiveIconWithOverrides(wm.originalIcons);
            setIconMode(origIcon.mode);
            state.iconInfo = origIcon;
          }
        }
        state.welcomeModal = null;
        if (!isManual) {
          const res = saveConfigSafe({ lastSeenVersion: state.appVersion });
          if (res?.ok) {
            applyConfigState(res.config || loadConfig());
          } else {
            const codePart = res?.code ? ` (${res.code})` : '';
            setNotice('warn', `Could not save lastSeenVersion${codePart}: ${res?.error || 'write error'}`);
          }
        }
        render();
      },
      onOpenPrefs: () => {
        const wm = state.welcomeModal;
        const isManual = wm?.mode === 'manual';
        if (wm && wm.mode !== 'whats-new') {
          if (wm.draftTheme !== wm.originalTheme) setTheme(wm.originalTheme);
          if (wm.draftIcons !== wm.originalIcons) {
            const origIcon = resolveEffectiveIconWithOverrides(wm.originalIcons);
            setIconMode(origIcon.mode);
            state.iconInfo = origIcon;
          }
        }
        state.welcomeModal = null;
        if (!isManual) {
          const res = saveConfigSafe({ lastSeenVersion: state.appVersion });
          if (res?.ok) {
            applyConfigState(res.config || loadConfig());
          } else {
            const codePart = res?.code ? ` (${res.code})` : '';
            setNotice('warn', `Could not save lastSeenVersion${codePart}: ${res?.error || 'write error'}`);
          }
        }
        openSettingsModal();
      },
      onQuit: () => {
        triggerExit(0);
      },
    };
  }

  function toggleMouseAction() {
    const nextMouse = !state.mouseEnabled;
    const res = persistConfig({ mouse: nextMouse });
    if (!res?.ok) {
      render();
      return;
    }
    state.mouseEnabled = nextMouse;
    applyMouseMode(state.mouseEnabled);
    applyConfigState(res.config || loadConfig(), { clearSessionMouseOverride: true });
    state.statusMessage = state.mouseEnabled
      ? 'Mouse clicks & wheel ON (Shift+drag to copy text)'
      : 'Mouse tracking OFF (native terminal selection active)';
    render();
  }

  function getSettingsCallbacks() {
    let lastSaveFailed = false;
    /** @type {{ level: string, text: string } | null} */
    let customNoticeOverride = null;
    return {
      onSavePatch: (patch) => {
        lastSaveFailed = false;
        customNoticeOverride = null;
        const res = persistConfig(patch);
        if (!res?.ok) {
          lastSaveFailed = true;
          if (state.settingsModal) {
            const reloaded = loadConfig();
            state.settingsModal.configSnapshot = reloaded;
            state.settingsModal.sessionOverrides = { ...state.sessionUiOverrides };
            applyNoColorMode?.(reloaded.noColor === true);
            applyOscProgressMode?.(reloaded.oscProgress !== false);
            applyNetworkTimeoutConfig?.(reloaded.networkTimeout ?? null);
            resetFrameBuffer?.();
          }
          return;
        }
        if ('mouse' in patch) {
          state.mouseEnabled = Boolean(patch.mouse);
          applyMouseMode(state.mouseEnabled);
        }
        if ('noColor' in patch) {
          const nextNoColor = patch.noColor === true;
          const colorRes = applyNoColorMode?.(nextNoColor);
          resetFrameBuffer?.();
          if (colorRes?.override?.locked) {
            const stateDesc = colorRes.override.enabled
              ? `color forced ON this session by ${colorRes.override.source}`
              : `color disabled this session by ${colorRes.override.source}`;
            customNoticeOverride = {
              level: 'info',
              text: `No-Color Mode: ${nextNoColor ? 'ON' : 'OFF'} (saved; ${stateDesc})`,
            };
          }
        }
        if ('oscProgress' in patch) {
          const nextOsc = patch.oscProgress !== false;
          const oscRes = applyOscProgressMode?.(nextOsc);
          if (oscRes?.envOverride) {
            customNoticeOverride = {
              level: 'info',
              text: `Taskbar Progress (OSC 9;4): ${nextOsc ? 'ON' : 'OFF'} (saved; overridden this session by HM_OSC_PROGRESS=${oscRes.envOverride})`,
            };
          } else if (oscRes?.override?.locked) {
            customNoticeOverride = {
              level: 'info',
              text: `Taskbar Progress (OSC 9;4): ${nextOsc ? 'ON' : 'OFF'} (saved; disabled this session by ${oscRes.override.source})`,
            };
          }
        }
        if ('networkTimeout' in patch) {
          const nextTimeout = typeof patch.networkTimeout === 'number' ? patch.networkTimeout : null;
          const timeoutOv = applyNetworkTimeoutConfig?.(nextTimeout);
          if (timeoutOv?.locked) {
            customNoticeOverride = {
              level: 'info',
              text: `Network Timeout: ${formatNetworkTimeout(nextTimeout)} (saved; overridden this session by ${timeoutOv.source}=${formatNetworkTimeout(timeoutOv.ms)})`,
            };
          }
        }
        if ('icons' in patch) {
          const nextIcon = resolveEffectiveIconWithOverrides(patch.icons, { ignoreOverrides: true });
          setIconMode(nextIcon.mode);
          state.iconInfo = nextIcon;
        }
        if ('discoverLimitPerCategory' in patch) {
          state.discoverLimit =
            typeof patch.discoverLimitPerCategory === 'number'
              ? patch.discoverLimitPerCategory
              : DEFAULT_CONFIG.discoverLimitPerCategory;
        }
        if ('theme' in patch && patch.theme) {
          setTheme(patch.theme);
        }
        if ('detectDesktopApps' in patch) {
          applyDetectDesktopAppsTransition(Boolean(patch.detectDesktopApps));
        }
        if ('registryUrl' in patch) {
          state.statusMessage = patch.registryUrl
            ? `Registry URL updated: ${redactRegistryUrl(patch.registryUrl)}`
            : 'Registry URL reset to default';
          refreshDiscoverCatalog(true).catch(() => {});
        }
        if ('pinnedVersions' in patch || 'ignoredHarnesses' in patch) {
          const baseCfg = res.config || loadConfig();
          applyConfigPinsAndIgnores(state.harnesses, {
            pinnedVersions: patch.pinnedVersions ?? baseCfg.pinnedVersions ?? {},
            ignoredHarnesses: patch.ignoredHarnesses ?? baseCfg.ignoredHarnesses ?? [],
          });
          refreshAll(false).catch(() => {});
        }
        applyConfigState(res.config || loadConfig(), {
          clearSessionViewOverride: 'viewMode' in patch,
          clearSessionIconOverride: 'icons' in patch,
          clearSessionMouseOverride: 'mouse' in patch,
          clearSessionThemeOverride: 'theme' in patch,
        });
      },
      onResetAll: () => {
        lastSaveFailed = false;
        customNoticeOverride = null;
        let resetBackupId = null;
        if (typeof createPreMutationBackup === 'function') {
          try {
            const cfgPath = getConfigPath();
            let resetBackupTarget = null;
            try {
              const cfgLst = fs.lstatSync(cfgPath);
              if (cfgLst.isSymbolicLink()) {
                const resolvedTarget =
                  typeof fs.realpathSync.native === 'function'
                    ? fs.realpathSync.native(cfgPath)
                    : fs.realpathSync(cfgPath);
                const targetLst = fs.lstatSync(resolvedTarget);
                if (targetLst.isFile() && !targetLst.isSymbolicLink()) {
                  resetBackupTarget = resolvedTarget;
                }
              } else if (cfgLst.isFile()) {
                resetBackupTarget = cfgPath;
              }
            } catch {
              // Missing or broken symlink — nothing to back up
            }
            if (resetBackupTarget) {
              const snap = createPreMutationBackup('config-reset', [resetBackupTarget], {
                note: 'Automatic backup before TUI Reset All Settings',
                lockTimeoutMs: 0,
                requiredPaths: [resetBackupTarget],
              });
              if (snap?.ok && snap.snapshot?.entries?.some((e) => e.kind === 'file') && snap.snapshot?.id) {
                resetBackupId = snap.snapshot.id;
              }
            }
          } catch {
            // Best-effort backup; never block reset on backup errors
          }
        }
        const resetConfig = { ...DEFAULT_CONFIG, lastSeenVersion: state.appVersion };
        const res = replacePersistedConfig(resetConfig);
        if (!res?.ok) {
          lastSaveFailed = true;
          if (state.settingsModal) {
            const reloaded = loadConfig();
            state.settingsModal.configSnapshot = reloaded;
            state.settingsModal.sessionOverrides = { ...state.sessionUiOverrides };
            applyNoColorMode?.(reloaded.noColor === true);
            applyOscProgressMode?.(reloaded.oscProgress !== false);
            applyNetworkTimeoutConfig?.(reloaded.networkTimeout ?? null);
            resetFrameBuffer?.();
          }
          return;
        }
        if (resetBackupId) {
          customNoticeOverride = {
            level: 'ok',
            text: `Reset all settings to defaults (backup: ${resetBackupId})`,
          };
        }
        setTheme(DEFAULT_CONFIG.theme);
        applyNoColorMode?.(Boolean(DEFAULT_CONFIG.noColor));
        applyOscProgressMode?.(DEFAULT_CONFIG.oscProgress !== false);
        applyNetworkTimeoutConfig?.(DEFAULT_CONFIG.networkTimeout ?? null);
        resetFrameBuffer?.();
        const nextIcon = resolveEffectiveIconWithOverrides(DEFAULT_CONFIG.icons, { ignoreOverrides: true });
        setIconMode(nextIcon.mode);
        state.iconInfo = nextIcon;
        state.mouseEnabled = Boolean(DEFAULT_CONFIG.mouse);
        applyMouseMode(state.mouseEnabled);
        state.discoverLimit = DEFAULT_CONFIG.discoverLimitPerCategory;
        desktopToggleTracker.invalidate();
        state.detectDesktopApps = Boolean(DEFAULT_CONFIG.detectDesktopApps);
        state.tempRevealedTab = null;
        applyConfigPinsAndIgnores(state.harnesses, res.config || resetConfig);
        applyConfigState(res.config || resetConfig, { clearAllClearableOverrides: true });
        refreshAll(false).catch(() => {});
      },
      onOpenThemeSelector: () => {
        openThemeSelector();
      },
      onOpenWelcome: () => {
        openWelcomeModal('manual');
      },
      onOpenConfigFile: () => {
        const cfgPath = getConfigPath();
        const exists = fs.existsSync(cfgPath);
        openExternalTarget(exists ? cfgPath : path.dirname(cfgPath), exists);
        setNotice('info', exists ? `Revealed ${cfgPath}` : `Opened ${path.dirname(cfgPath)}`);
      },
      onClose: () => {
        state.settingsModal = null;
      },
      onNotice: (level, text) => {
        if (lastSaveFailed) return;
        if (customNoticeOverride) {
          const override = customNoticeOverride;
          customNoticeOverride = null;
          setNotice(override.level, redactUrlsInNoticeText(override.text));
          return;
        }
        setNotice(level, redactUrlsInNoticeText(text));
      },
    };
  }

  // `state.muxRefreshGen` is ONE monotonic generation for every pane refresh (the background
  // refresh when the modal opens, the manual `r` refresh, and the full-refresh process scan),
  // so a slow older response never replaces a newer list.
  async function refreshLiveMuxPanes() {
    if (typeof listLiveMuxPanes !== 'function') return [];
    const refreshGen = (state.muxRefreshGen = (Number(state.muxRefreshGen) || 0) + 1);
    try {
      const muxRes = await listLiveMuxPanes({ env });
      if (runtime.exited) return [];
      if (refreshGen !== state.muxRefreshGen) return Array.isArray(state.muxPanes) ? state.muxPanes : [];
      const joined = joinProcessesWithMuxPanes(state.processInfo, muxRes?.panes || [], {
        harnesses: state.harnesses,
      });
      state.muxPanes = joined.matchedPanes;
      if (state.psSelectedPane >= state.muxPanes.length) {
        state.psSelectedPane = Math.max(0, state.muxPanes.length - 1);
      }
      render();
      return state.muxPanes;
    } catch {
      return [];
    }
  }

  async function focusSelectedMuxPane() {
    const panes = Array.isArray(state.muxPanes) ? state.muxPanes : [];
    if (panes.length === 0) {
      state.statusMessage = 'No live mux agent panes detected';
      render();
      return { ok: false };
    }
    const idx = Math.max(0, Math.min(Math.floor(Number(state.psSelectedPane) || 0), panes.length - 1));
    const pane = panes[idx];
    if (!pane || typeof focusMuxPane !== 'function') return { ok: false };
    try {
      const res = await focusMuxPane(pane.backend, pane.paneId, { env });
      if (res?.ok) {
        setNotice('ok', `Focused ${pane.backend} pane ${sanitizeText(pane.label || pane.paneId)}`);
      } else {
        setNotice('error', `Focus failed (${pane.backend} ${sanitizeText(pane.label || pane.paneId)}): ${res?.error || 'unknown error'}`);
      }
      render();
      return res;
    } catch (err) {
      setNotice('error', `Focus failed: ${err?.message || String(err)}`);
      render();
      return { ok: false, error: err?.message || String(err) };
    }
  }

  let peekReqId = 0;

  async function peekSelectedMuxPane() {
    const panes = Array.isArray(state.muxPanes) ? state.muxPanes : [];
    if (panes.length === 0) {
      state.statusMessage = 'No live mux agent panes to peek';
      render();
      return { ok: false };
    }
    const idx = Math.max(0, Math.min(Math.floor(Number(state.psSelectedPane) || 0), panes.length - 1));
    const pane = panes[idx];
    if (!pane || typeof peekMuxPane !== 'function') return { ok: false };
    // Token for this request: a later peek, a closed Processes modal, or a moved selection
    // makes the result stale, and a stale result must never open (or replace) a modal.
    const reqId = ++peekReqId;
    const hadPsModal = Boolean(state.psModal);
    // `psModalGen` changes each time Processes opens: a close and reopen on the same pane is a
    // new modal instance, and a peek from the prior instance must not open on it.
    const psModalGen = Number(state.psModalGen) || 0;
    const isStale = () => {
      if (runtime.exited || reqId !== peekReqId) return true;
      if ((Number(state.psModalGen) || 0) !== psModalGen) return true;
      if (Boolean(state.psModal) !== hadPsModal || state.textModal) return true;
      const curPanes = Array.isArray(state.muxPanes) ? state.muxPanes : [];
      const cur = curPanes[Math.max(0, Math.min(Math.floor(Number(state.psSelectedPane) || 0), curPanes.length - 1))];
      return !cur || cur.backend !== pane.backend || cur.paneId !== pane.paneId;
    };
    try {
      const res = await peekMuxPane(pane.backend, pane.paneId, { env, lines: 80 });
      if (isStale()) return { ...res, stale: true };
      if (!res?.ok) {
        setNotice('error', `Peek failed (${pane.backend} ${sanitizeText(pane.label || pane.paneId)}): ${res?.error || 'unknown error'}`);
        render();
        return res;
      }
      const cleanLines = String(res.text || '').split('\n');
      const wasPsModal = Boolean(state.psModal);
      // Suspend processes modal so `getTopActiveModal(state)` renders the peek modal on top immediately
      if (wasPsModal) {
        state.psModal = false;
      }
      state.textModal = {
        title: `Peek (redacted): ${sanitizeText(pane.backend)} ${sanitizeText(pane.label || pane.paneId)}`,
        lines: cleanLines.some((l) => l.trim()) ? cleanLines : ['(pane output is empty)'],
        scrollOffset: Math.max(0, cleanLines.length - 20),
        restorePsModal: wasPsModal,
      };
      render();
      return res;
    } catch (err) {
      if (isStale()) return { ok: false, stale: true, error: err?.message || String(err) };
      setNotice('error', `Peek failed: ${err?.message || String(err)}`);
      render();
      return { ok: false, error: err?.message || String(err) };
    }
  }

  let launchPending = false;

  async function launchHarnessItem(item) {
    if (!item) return { ok: false };
    if (runtime.exited) return { ok: false };
    if (item.itemKind === 'app') {
      if (item.launchAction && typeof launchDesktopApp === 'function') {
        const res = launchDesktopApp(item);
        if (res.ok) setNotice('ok', `Launched ${item.name}`);
        else setNotice('error', `Launch failed (${item.name}): ${res.error}`);
        render();
        return res;
      }
      state.statusMessage = `${item.name} has no launchable desktop app`;
      render();
      return { ok: false };
    }

    const isCliHarness =
      !item.itemKind || item.itemKind === 'cli' || item.itemKind === 'harness' || item.itemKind === 'tui';
    if (!isCliHarness) {
      const linkedApp = state.detectDesktopApps ? item.desktopApp : null;
      if (linkedApp?.launchAction && typeof launchDesktopApp === 'function') {
        const res = launchDesktopApp(linkedApp);
        if (res.ok) setNotice('ok', `Launched ${linkedApp.name}`);
        else setNotice('error', `Launch failed (${linkedApp.name}): ${res.error}`);
        render();
        return res;
      }
      state.statusMessage = `${item.name} cannot be launched directly`;
      render();
      return { ok: false };
    }

    // One launch at a time: a repeated `l` press while a mux probe is in flight must not
    // start a second pane, and TUI exit during the probe must abort it.
    if (launchPending) return { ok: false, pending: true };
    launchPending = true;
    const launchCtrl = new AbortController();
    const releaseExitAbort =
      typeof runtime.trackExitAbort === 'function' ? runtime.trackExitAbort(launchCtrl) : () => {};
    const isCancelled = () => runtime.exited || launchCtrl.signal.aborted;

    try {
      // Same pre-flight as `hm launch`: checkout exclusion plus Windows npm shim target containment.
      // The scanner's `activePath` is checked first, never used unchecked.
      const processCwd = process.cwd();
      const preflightOpts = { env, cwd: processCwd, processCwd, signal: launchCtrl.signal };
      const hasActivePath = typeof item.activePath === 'string' && item.activePath.trim();
      let preflight = null;
      if (item.installed && hasActivePath) {
        preflight = await preflightHarnessBinary(
          { ...item, commands: [] },
          { ...preflightOpts, config: {}, scanHostHarnesses: async () => ({ harnesses: [item] }) }
        );
      }
      if (item.installed && !preflight?.ok && !isCancelled()) {
        const fallback = await preflightHarnessBinary(item, { ...preflightOpts, skipHostScan: true });
        if (fallback.ok || !preflight?.reason) preflight = fallback;
      }
      if (isCancelled()) return { ok: false, aborted: true };

      const launchCmd = preflight?.ok ? preflight.launchCmd || preflight.binary : null;
      const launchLinkedApp = () => {
        const linkedApp = state.detectDesktopApps ? item.desktopApp : null;
        if (!linkedApp?.launchAction || typeof launchDesktopApp !== 'function') return null;
        const res = launchDesktopApp(linkedApp);
        if (res.ok) setNotice('ok', `Launched ${linkedApp.name}`);
        else setNotice('error', `Launch failed (${linkedApp.name}): ${res.error}`);
        render();
        return res;
      };
      if (!item.installed || !launchCmd) {
        // No launchable CLI binary: the linked desktop app is still a valid `l` target
        const appRes = launchLinkedApp();
        if (appRes) return appRes;
        setNotice(
          'error',
          item.installed && preflight?.reason && !/missing from PATH/.test(preflight.reason)
            ? `Cannot launch ${item.name}: ${sanitizeText(preflight.reason)}`
            : `Cannot launch ${item.name}: binary missing from PATH (run hm doctor ${item.id})`
        );
        render();
        return { ok: false };
      }
      const launchArgs = Array.isArray(preflight.launchPrefixArgs) ? preflight.launchPrefixArgs : [];

      const mux =
        typeof detectActiveMux === 'function'
          ? await detectActiveMux({ env, includeFallback: true, cwd: processCwd, processCwd, signal: launchCtrl.signal })
          : null;
      if (isCancelled()) return { ok: false, aborted: true };
      // Split only when the multiplexer contains this TUI; a server in another terminal does not count
      if (mux?.active && mux.inSessionEnv && typeof launchInMux === 'function') {
        const res = await launchInMux(launchCmd, launchArgs, {
          mode: 'split',
          cwd: processCwd,
          processCwd,
          mux,
          env,
          signal: launchCtrl.signal,
        });
        if (isCancelled()) return res;
        if (res?.ok) {
          setNotice('ok', `Launched ${item.name} in ${res.backend} split`);
        } else {
          setNotice('error', `Mux launch failed (${item.name}): ${res?.error || 'unknown error'}`);
        }
        render();
        return res;
      }

      const appRes = launchLinkedApp();
      if (appRes) return appRes;

      state.statusMessage = `No active mux detected — run \`hm launch ${item.id}\` in your shell`;
      render();
      return { ok: false };
    } finally {
      releaseExitAbort();
      launchPending = false;
    }
  }

  function getCommandPaletteActions() {
    return {
      onSelectTabId: (tabId, filterId) => switchToTab(tabId, filterId),
      switchTab: (tabId, filterId) => switchToTab(tabId, filterId),
      jumpToWsl: () => switchToTab('installed', 'wsl'),
      jumpToEcosystem: (sec) => switchToTab('ecosystem', sec),
      toggleViewMode: () => toggleViewModeAction(),
      openSettings: () => openSettingsModal(),
      openDetailPopup: () => openDetailPopup(),
      openWelcome: () => openWelcomeModal('manual'),
      openTheme: () => openThemeSelector(),
      openProcesses: () => {
        state.filtering = false;
        state.psScroll = 0;
        state.psSelectedPane = 0;
        state.psModal = true;
        state.psModalGen = (Number(state.psModalGen) || 0) + 1;
        render();
        void refreshLiveMuxPanes();
      },
      openNotices: () => openNoticesModal(),
      openBackups: () => actions.openBackupsModal(),
      createManualBackup: () => actions.createManualBackupAction('TUI checkpoint'),
      openHelp: () => {
        state.showHelp = true;
        state.helpScroll = 0;
        render();
      },
      refreshAll: () => refreshAll(true),
      refreshDiscover: () => refreshDiscoverCatalog(true),
      selfUpdate: () => confirmSelfUpdate(),
      runAllDoctors: () => actions.runBatchNativeDoctors(),
      copyDoctorReport: () => actions.copyRedactedDoctorReport(),
      toggleDesktopApps: () => toggleDesktopDetection(),
      toggleDensity: () => toggleDensityAction(),
      toggleReducedMotion: () => toggleReducedMotionAction(),
      cycleIconMode: () => cycleIconModeAction(),
      toggleMouse: () => toggleMouseAction(),
      stopWsl: () => confirmStopWsl(null),
    };
  }

  return {
    buildModalBundle,
    buildTextModalBundle,
    openTroubleshootAgentPicker,
    openDedupePicker,
    openHmShadowedPicker,
    openReleaseNotesModal,
    openSessionsMenu,
    showErrorDetails,
    inspectMultiCopyEntries,
    getMultiCopyEntries,
    summarizeCompanionDiff,
    buildDiffModalForItem,
    buildInstalledEcoPreviewItem,
    openSkillInDoctor,
    previewEcosystemItem,
    previewDoctorMetadataModal,
    previewDoctorItem,
    askAgentForDoctorItem,
    confirmFixArch: actions.confirmFixArch,
    confirmAddDirToPath: actions.confirmAddDirToPath,
    confirmAddToPath: actions.confirmAddToPath,
    jumpToDiscoverForInstall: actions.jumpToDiscoverForInstall,
    confirmRemoveSkillCopy: actions.confirmRemoveSkillCopy,
    validateSafeStaleLockPath: actions.validateSafeStaleLockPath,
    confirmRemoveStaleLock: actions.confirmRemoveStaleLock,
    confirmPruneHarnessCache: actions.confirmPruneHarnessCache,
    confirmApplyDoctorItemFix: actions.confirmApplyDoctorItemFix,
    confirmFixAllSafeAutoDoctorItems: actions.confirmFixAllSafeAutoDoctorItems,
    runBatchNativeDoctors: actions.runBatchNativeDoctors,
    copyRedactedDoctorReport: actions.copyRedactedDoctorReport,
    confirmInstallDiscoverItem: actions.confirmInstallDiscoverItem,
    confirmInstallDiscoverInWsl: actions.confirmInstallDiscoverInWsl,
    toggleDesktopDetection,
    scanTargetWslDistro,
    confirmStopWsl,
    confirmSelfUpdate,
    openThemeSelector,
    openSettingsModal,
    openWelcomeModal,
    scrollDetailPopup,
    openDetailPopup,
    copySelectedItemPrimaryTarget,
    openCommandPalette,
    openNoticesModal,
    openBackupsModal: actions.openBackupsModal,
    createManualBackupAction: actions.createManualBackupAction,
    openBackupSnapshotFiles: actions.openBackupSnapshotFiles,
    openBackupFileDiff: actions.openBackupFileDiff,
    confirmRestoreBackup: actions.confirmRestoreBackup,
    toggleBatchSelectCurrent: actions.toggleBatchSelectCurrent,
    confirmBatchUpdateInstalled: actions.confirmBatchUpdateInstalled,
    confirmBatchInstallDiscover: actions.confirmBatchInstallDiscover,
    previewThemeIndex,
    saveSelectedTheme,
    cancelThemeSelector,
    normalizeSectionFilter,
    switchToTab,
    toggleViewModeAction,
    toggleDensityAction,
    toggleReducedMotionAction,
    cycleIconModeAction,
    getWelcomeCallbacks,
    toggleMouseAction,
    getSettingsCallbacks,
    getCommandPaletteActions,
    refreshLiveMuxPanes,
    focusSelectedMuxPane,
    peekSelectedMuxPane,
    launchHarnessItem,
  };
}

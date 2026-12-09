import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { formatSkillVersionTag } from './ecosystem.js';
import { createSettingsModalState, formatNetworkTimeout, redactRegistryUrl } from './settings.js';
import { loadBundledWhatsNew, createWelcomeModalState } from './welcome.js';
import { createCommandPaletteState } from './palette.js';
import { createBackupModalState } from './backup.js';
import {
  buildTroubleshootingBundle,
  buildShortTroubleshootPrompt,
  getPasteShortcutLabel,
  listTroubleshootingAgents,
} from './troubleshoot.js';
import { compareFilesRedacted } from '../diff.js';
import { redactSecretsText } from '../redaction.js';
import {
  c,
  theme,
  sanitizeText,
  icons,
  getIconMode,
  setIconMode,
  setTheme,
  getTheme,
  listThemes,
} from '../ansi.js';
import { reloadCustomThemes } from '../themes.js';
import { getAppVersion, HM_RELEASES_URL } from '../self-update.js';
import { formatRelativeAge } from '../wsl.js';
import { DEFAULT_CONFIG, getConfigPath } from '../config.js';
import { attachDesktopApps } from '../desktop.js';
import { attachProcessInfo } from '../processes.js';
import { joinProcessesWithMuxPanes } from '../mux/index.js';
import { preflightHarnessBinary } from '../cli/launch.js';
import {
  previewEcosystemItem as buildEcosystemPreview,
  resolveSafeDiffReadPath,
} from '../ecosystem.js';
import {
  runDoctorDiagnostics,
  buildDoctorReport,
  getBatchNativeDoctorTargets,
  isTrustedStaleLockPath,
} from '../doctor.js';
import {
  FIX_TIERS,
  TIER3_FILE_BACKED_PREVIEW_KINDS,
  getItemFixTier,
  planDoctorFix,
  planHmShadowedFix,
  applyDoctorFix,
  planDoctorFixes,
  buildRedactedDoctorPreview,
  buildRedactedDoctorHandoffPrompt,
  redactDoctorText,
} from '../doctor-fixers.js';
import { enforceBashPipefail, formatBytes } from '../updater.js';
import {
  detectMissingInstallPrerequisite,
  resolveInstalledPrerequisiteTarget,
} from '../discover.js';
import { formatDiskFootprint } from '../sessions.js';
import {
  TAB_FILTERS,
  TAB_BY_ID,
  POSIX_SHARED_TMP_ROOT_RE,
  getCanonicalTabIndex,
  getEffectiveUi,
  getVisibleTabs,
  getTabId,
  getTopActiveModal,
  itemKey,
  isBatchSelectableItem,
  toggleBatchSelectItem,
  clearBatchSelection,
  verifyNoSymlinkedAncestors,
  resolveResolvablePathDir,
  redactUrlsInNoticeText,
  applyConfigPinsAndIgnores,
} from './state.js';
import {
  normalizeSkillVersionKey,
  findMatchingSkillDoctorDiagIndex,
  hasSkillDoctorDiagnostic,
  resolveSkillCopyVersionInfo,
  getDiscoverWslInstallCmd,
  getSelectedBatchItems,
  getListForTab,
} from './lists.js';

function isTrustedPosixOwner(uid, myUid) {
  return uid === 0 || (myUid !== null && uid === myUid);
}

function isPosixPathSafeForUserPath(targetDir) {
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const checkAncestorsAndTarget = (dirPath) => {
    let cur = path.normalize(dirPath);
    let isLeaf = true;
    while (true) {
      let lst;
      let st;
      try {
        lst = fs.lstatSync(cur);
        st = lst.isSymbolicLink() ? fs.statSync(cur) : lst;
      } catch {
        return false;
      }
      // For symlinks, check symlink ownership and target directory permissions (not symlink 0777 mode bits).
      if (lst.isSymbolicLink() && !isTrustedPosixOwner(lst.uid, myUid)) return false;
      if (!st.isDirectory()) return false;
      if (!isTrustedPosixOwner(st.uid, myUid)) return false;
      const otherWritable = (st.mode & 0o022) !== 0; // group- or world-writable
      const sticky = (st.mode & 0o1000) !== 0;
      if (isLeaf) {
        if (otherWritable) return false;
      } else if (otherWritable && !sticky) {
        // Non-sticky group/world-writable ancestor lets another user rename/replace our child directory.
        return false;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
      isLeaf = false;
    }
    return true;
  };

  let realDir;
  try {
    realDir = fs.realpathSync(targetDir);
  } catch {
    return false;
  }
  if (path.parse(realDir).root === realDir || POSIX_SHARED_TMP_ROOT_RE.test(realDir)) return false;
  return checkAncestorsAndTarget(targetDir) && checkAncestorsAndTarget(realDir);
}

export function formatSafeAgentName(agent) {
  return (
    sanitizeText(agent?.name || agent?.id || 'agent')
      .replace(/[\r\n]+/g, ' ')
      .trim() || 'agent'
  );
}

const FILE_DELETING_DOCTOR_PLAN_KINDS = new Set([
  'cache-bloat',
  'artifact',
  'stale-lock',
  'state-bloat',
  'duplicate',
  'skill-duplicate',
  'hm-shadowed',
]);

/**
 * Returns true if a planned Doctor fix will delete files or directories on disk,
 * regardless of whether the plan is Tier 1 (`safe-auto`) or Tier 2 (`confirm-with-diff`).
 *
 * @param {any} plan
 * @returns {boolean}
 */
export function doesDoctorPlanDeleteFiles(plan) {
  if (!plan || typeof plan !== 'object') return false;
  if (plan.status && plan.status !== 'planned') return false;
  if (plan.deletesFiles === true || plan.destructive === true) return true;
  if (Array.isArray(plan.deletePaths) && plan.deletePaths.length > 0) return true;
  if (Array.isArray(plan.artifacts) && plan.artifacts.length > 0) return true;
  if (Array.isArray(plan.cacheDirs) && plan.cacheDirs.length > 0) return true;
  if (Array.isArray(plan.prunableEntries) && plan.prunableEntries.length > 0) return true;
  return typeof plan.kind === 'string' && FILE_DELETING_DOCTOR_PLAN_KINDS.has(plan.kind);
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
    updateHostHarness,
    installDiscoverHarness,
    repairHostHarness,
    runNativeDoctor,
    fixHarnessArch,
    addDirToUserPath,
    runStreamingCommand,
    runSelfUpdate,
    pruneHarnessCache,
    scanRecentSessions,
    openSessionInTerminal,
    terminateWslDistro,
    shutdownWsl,
    listBackupSnapshots,
    getBackupSnapshot,
    createBackupSnapshot,
    createPreMutationBackup,
    createPreMutationBackupAsync,
    diffBackupSnapshot,
    restoreBackupSnapshot,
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
    isBackupRestoreActive,
    trackActiveBackupRestore,
    waitForDoctorDiagnostics,
  } = core;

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
    // Symlink target for the identical-file callout: only when the copy itself (or its
    // containing directory, e.g. a linked skill folder) is a symlink per lstat.
    const symlinkTargetOf = (cp) => {
      try {
        const isLink =
          fs.lstatSync(cp.path).isSymbolicLink() || fs.lstatSync(path.dirname(cp.path)).isSymbolicLink();
        return isLink && cp.readPath && cp.readPath !== cp.path ? cp.readPath : null;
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

  function confirmFixArch(harness) {
    const act = harness?.fixArchAction;
    if (!act?.cmd) {
      state.statusMessage = act?.note || 'No automated architecture fix available';
      render();
      return;
    }
    state.confirm = {
      title: act.available ? `Fix arch · ${harness.name} (${harness.hostArch})` : `Check update · ${harness.name}`,
      lines: [
        `Installed: ${theme.warn(harness.arch)} on ${theme.ok(harness.hostArch)} host`,
        act.note ? `Note:      ${theme.subtle(act.note)}` : '',
        `Command:   ${theme.accent2(act.label)}`,
      ].filter(Boolean),
      onConfirm: async () => {
        await runInModal(
          `Fixing arch · ${harness.name}`,
          (onLine, signal) => fixHarnessArch(harness, onLine, { signal }),
          {
            actionLabel: `Fixing arch · ${harness.name}`,
            commandLabel: act.label || null,
            beforeVersion: harness.installedVersion || null,
            versionTarget: { kind: 'harness', id: harness.id, name: harness.name },
          }
        );
      },
    };
    render();
  }

  function confirmAddDirToPath(dir, label = 'Tool') {
    const cleanDir = resolveResolvablePathDir(dir, true);
    if (!cleanDir) {
      setNotice('warn', `Cannot add directory to PATH for ${label}: path is missing, relative, shared temp, UNC, or a filesystem root`);
      render();
      return;
    }
    let targetDir = cleanDir;
    if (!IS_WIN) {
      if (!isPosixPathSafeForUserPath(cleanDir)) {
        setNotice('warn', `Refused to add shared or world-writable directory to PATH for ${label}`);
        render();
        return;
      }
      try {
        targetDir = fs.realpathSync(cleanDir);
      } catch {
        setNotice('warn', `Cannot resolve directory to add to PATH for ${label}`);
        render();
        return;
      }
    }
    state.confirm = {
      title: `Add ${label} to User PATH`,
      lines: [
        `Target:    ${c.bold(theme.text(sanitizeText(label)))}`,
        `Directory: ${theme.accent2(sanitizeText(targetDir))}`,
        IS_WIN
          ? 'Note:      Updates Windows User PATH (open a new terminal to apply everywhere).'
          : 'Note:      Appends directory to your shell profile PATH (open a new terminal to apply).',
      ],
      onConfirm: async () => {
        if (!IS_WIN && !isPosixPathSafeForUserPath(targetDir)) {
          setNotice('warn', `Refused to add shared or world-writable directory to PATH for ${label}`);
          render();
          return;
        }
        await runInModal(`Adding ${label} to User PATH`, (onLine, signal) =>
          addDirToUserPath(targetDir, onLine, { signal })
        );
      },
    };
    render();
  }

  function confirmAddToPath(item) {
    if (!item) {
      state.statusMessage = '';
      render();
      return;
    }
    if (item.addToPathAction?.dir) {
      confirmAddDirToPath(item.addToPathAction.dir, item.name);
      return;
    }
    if (item.itemKind === 'lsp') {
      const l = item.lsp || {};
      const isBroken = Boolean(l.broken || l.status === 'broken' || l.status === 'missing');
      const isWsRel = Boolean(l.workspaceRelative || l.status === 'workspace-relative');
      const addDir = !isBroken && !isWsRel && !l.inPath ? resolveResolvablePathDir(l.path, false) : null;
      if (addDir) {
        confirmAddDirToPath(addDir, l.name || item.name);
        return;
      }
      if (isWsRel) {
        state.statusMessage = `${item.name} is workspace-relative (not managed via global PATH)`;
      } else if (isBroken) {
        state.statusMessage = `${item.name} binary is missing or broken (no folder to add to PATH)`;
      } else if (!l.inPath) {
        state.statusMessage = `${item.name} is off PATH, but its binary folder could not be resolved`;
      } else {
        state.statusMessage = `${item.name} is already on PATH`;
      }
      render();
      return;
    }
    if (item.itemKind === 'mcp' || item.itemKind === 'skill') {
      state.statusMessage = `${item.name} (${item.itemKind.toUpperCase()}) is not managed via PATH`;
      render();
      return;
    }
    if (item.inPath === false) {
      state.statusMessage = `${item.name} is off PATH, but no eligible folder is available to add to PATH`;
      render();
      return;
    }
    state.statusMessage = `${item.name} is already on PATH`;
    render();
  }

  function jumpToDiscoverForInstall(kind = 'all', query = '') {
    const validFilter = TAB_FILTERS.discover.some((f) => f.id === kind) ? kind : 'all';
    state.filter = query ? String(query).trim() : '';
    state.filtering = false;
    state.statusMessage = state.filter
      ? `Discover (${validFilter}) filtered for "${state.filter}"`
      : `Switched to Discover (${validFilter})`;
    switchToTab('discover', validFilter);
  }

  function getAllowedSkillRootSpecs() {
    const home = path.resolve(os.homedir());
    const specs = [
      { rootPath: path.join(home, '.agents', 'skills'), anchor: home },
      { rootPath: path.join(home, '.claude', 'skills'), anchor: home },
      { rootPath: path.join(home, '.gemini', 'antigravity', 'skills'), anchor: home },
      { rootPath: path.join(home, '.hermes', 'skills'), anchor: home },
    ];
    if (IS_WIN) {
      const localAppData = path.resolve(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'));
      const relToHome = path.relative(home, localAppData);
      const localUnderHome = Boolean(relToHome && !relToHome.startsWith('..') && !path.isAbsolute(relToHome));
      specs.push({
        rootPath: path.join(localAppData, 'hermes', 'skills'),
        anchor: localUnderHome ? home : localAppData,
      });
    }
    return specs.map((s) => ({
      ...s,
      rootNorm: normalizeFsPath(path.resolve(s.rootPath)),
    }));
  }

  function collectSkillCopyPaths(skillFilePath, item = null) {
    const resolvedTarget = path.resolve(skillFilePath);
    const resolvedTargetNorm = normalizeFsPath(resolvedTarget);
    const byNorm = new Map();
    const addCopy = (p) => {
      if (typeof p !== 'string' || !p.trim()) return;
      const abs = path.resolve(p.trim());
      const norm = normalizeFsPath(abs);
      if (!byNorm.has(norm)) byNorm.set(norm, abs);
    };

    addCopy(resolvedTarget);
    if (Array.isArray(item?.skill?.paths)) {
      for (const p of item.skill.paths) addCopy(p);
    }
    if (typeof item?.path === 'string') addCopy(item.path);

    const targetName = String(item?.skill?.name || item?.name || '').trim().toLowerCase();
    const targetId = String(item?.skill?.id || '').trim().toLowerCase();
    for (const sk of state.ecosystem?.skills || []) {
      if (!sk || typeof sk !== 'object') continue;
      const skPaths = Array.isArray(sk.paths) && sk.paths.length ? sk.paths : sk.path ? [sk.path] : [];
      const matchesPath = skPaths.some(
        (p) => typeof p === 'string' && normalizeFsPath(path.resolve(p)) === resolvedTargetNorm
      );
      const matchesRef = item?.skill && sk === item.skill;
      const matchesName = targetName && typeof sk.name === 'string' && sk.name.trim().toLowerCase() === targetName;
      const matchesId = targetId && typeof sk.id === 'string' && sk.id.trim().toLowerCase() === targetId;
      if (matchesRef || matchesPath || matchesName || matchesId) {
        for (const p of skPaths) addCopy(p);
      }
    }
    return [...byNorm.values()];
  }

  function validateSafeSkillDirRemoval(skillFilePath, item = null) {
    if (typeof skillFilePath !== 'string' || !skillFilePath.trim()) {
      return { ok: false, error: 'Missing skill path' };
    }
    const resolvedFile = path.resolve(skillFilePath);
    if (path.basename(resolvedFile).toLowerCase() !== 'skill.md') {
      return { ok: false, error: 'Target is not a SKILL.md entry' };
    }
    const skillDir = path.dirname(resolvedFile);
    const parentNorm = normalizeFsPath(path.dirname(skillDir));
    const matchedRoot = getAllowedSkillRootSpecs().find((spec) => spec.rootNorm === parentNorm);
    if (!matchedRoot) {
      return { ok: false, error: 'Refusing to remove directory outside known skill roots' };
    }

    // Resolve realpath for EVERY copy of this skill in state.ecosystem.skills before allowing duplicate deletion
    const allCopyPaths = collectSkillCopyPaths(resolvedFile, item);
    const isDuplicateSkill =
      allCopyPaths.length >= 2 || (Array.isArray(item?.skill?.scopes) && item.skill.scopes.length >= 2);
    if (isDuplicateSkill) {
      const distinctRealDirs = new Set();
      const distinctRealFiles = new Set();
      let targetRealDirNorm = null;
      let copiesSharingTargetRealDir = 0;
      const targetFileNorm = normalizeFsPath(resolvedFile);

      for (const copyPath of allCopyPaths) {
        try {
          const copyRealFile = normalizeFsPath(fs.realpathSync(copyPath));
          const copyRealDir = normalizeFsPath(fs.realpathSync(path.dirname(copyPath)));
          distinctRealFiles.add(copyRealFile);
          distinctRealDirs.add(copyRealDir);
          if (normalizeFsPath(copyPath) === targetFileNorm) {
            targetRealDirNorm = copyRealDir;
          }
        } catch {
          // Missing/broken copy does not count as an independent physical copy
        }
      }

      if (targetRealDirNorm) {
        for (const copyPath of allCopyPaths) {
          try {
            if (normalizeFsPath(fs.realpathSync(path.dirname(copyPath))) === targetRealDirNorm) {
              copiesSharingTargetRealDir += 1;
            }
          } catch {}
        }
      }

      if (distinctRealDirs.size < 2 || distinctRealFiles.size < 2 || copiesSharingTargetRealDir > 1) {
        return {
          ok: false,
          error: 'Cannot delete: both paths resolve to the same physical directory',
        };
      }
    }

    // Reject if skill dir, skill root dir, or ANY ancestor between $HOME and skillDir is a symlink/junction
    const ancestorCheck = verifyNoSymlinkedAncestors(matchedRoot.anchor, skillDir, 'skill');
    if (!ancestorCheck.ok) {
      return ancestorCheck;
    }

    let fileStat;
    try {
      fileStat = fs.lstatSync(resolvedFile);
    } catch (err) {
      return { ok: false, error: `Skill copy not found on disk (${err.code || err.message})` };
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return { ok: false, error: 'Refusing to remove symlinked SKILL.md' };
    }
    try {
      const actualRealFile = normalizeFsPath(fs.realpathSync(resolvedFile));
      const expectedRealFile = normalizeFsPath(path.join(ancestorCheck.realDir, path.basename(resolvedFile)));
      if (actualRealFile !== expectedRealFile) {
        return { ok: false, error: 'Refusing to remove symlinked SKILL.md' };
      }
    } catch (err) {
      return { ok: false, error: `Could not verify SKILL.md realpath (${err.code || err.message})` };
    }

    return { ok: true, skillDir, skillFile: resolvedFile, realDir: ancestorCheck.realDir };
  }

  function confirmRemoveSkillCopy(skillFilePath, item) {
    const check = validateSafeSkillDirRemoval(skillFilePath, item);
    if (!check.ok) {
      setNotice('warn', check.error);
      render();
      return;
    }
    state.confirm = {
      title: `Remove skill copy · ${item?.name || path.basename(check.skillDir)}`,
      destructive: true,
      selected: 1, // Safe default: Cancel
      lines: [
        `Skill:  ${c.bold(theme.text(sanitizeText(item?.name || path.basename(check.skillDir))))}`,
        `Folder: ${theme.warn(sanitizeText(check.skillDir))}`,
        'Effect: Permanently deletes this non-symlink skill copy folder.',
      ],
      onConfirm: async () => {
        const recheck = validateSafeSkillDirRemoval(skillFilePath, item);
        if (!recheck.ok) {
          setNotice('warn', recheck.error);
          render();
          return;
        }
        try {
          let origDirStat;
          try {
            origDirStat = fs.lstatSync(recheck.skillDir);
          } catch (err) {
            setNotice('warn', `Skill copy disappeared before deletion (${err?.code || err?.message})`);
            render();
            return;
          }
          let snapId = null;
          let skippedCount = 0;
          let backupAttempted = false;
          const preBackupFn =
            typeof createPreMutationBackupAsync === 'function'
              ? createPreMutationBackupAsync
              : createPreMutationBackup;
          if (typeof preBackupFn === 'function') {
            backupAttempted = true;
            const snapRes = await Promise.resolve(
              preBackupFn('remove-dup-skill', [recheck.skillDir], {
                note: `Before removing skill ${item?.name || path.basename(recheck.skillDir)}`,
              })
            );
            if (snapRes?.ok && snapRes.snapshot?.id) {
              snapId = snapRes.snapshot.id;
              skippedCount = Array.isArray(snapRes.snapshot.skipped) ? snapRes.snapshot.skipped.length : 0;
            }
          }
          // Revalidate ancestor safety & directory identity immediately before deletion after async backup
          const postBackupCheck = validateSafeSkillDirRemoval(skillFilePath, item);
          if (!postBackupCheck.ok || postBackupCheck.realDir !== recheck.realDir) {
            setNotice('warn', `Aborted skill removal: directory changed during pre-delete backup (${postBackupCheck.error || 'target changed'})`);
            render();
            return;
          }
          let postDirStat;
          try {
            postDirStat = fs.lstatSync(postBackupCheck.skillDir);
          } catch (err) {
            setNotice('warn', `Aborted skill removal: target missing after backup (${err?.code || err?.message})`);
            render();
            return;
          }
          const sameIdentity =
            postDirStat.isDirectory() &&
            !postDirStat.isSymbolicLink() &&
            (origDirStat.ino === 0 || (postDirStat.ino === origDirStat.ino && postDirStat.dev === origDirStat.dev)) &&
            postDirStat.birthtimeMs === origDirStat.birthtimeMs;
          if (!sameIdentity) {
            setNotice('warn', 'Aborted skill removal: skill directory was replaced while pre-delete backup ran');
            render();
            return;
          }
          fs.rmSync(postBackupCheck.skillDir, { recursive: true, force: false });
          if (snapId && skippedCount > 0) {
            setNotice(
              'warn',
              `Removed skill copy: ${path.basename(recheck.skillDir)} (partial backup: ${snapId}; ${skippedCount} asset(s) skipped)`
            );
          } else if (snapId) {
            setNotice('ok', `Removed skill copy: ${path.basename(recheck.skillDir)} (backup: ${snapId})`);
          } else if (backupAttempted) {
            setNotice('warn', `Removed skill copy: ${path.basename(recheck.skillDir)} (pre-delete backup unavailable)`);
          } else {
            setNotice('ok', `Removed skill copy: ${path.basename(recheck.skillDir)}`);
          }
        } catch (err) {
          showErrorDetails('Remove skill copy', [{ path: recheck.skillDir, error: err?.message || String(err) }]);
        }
        await refreshAll(false);
      },
    };
    render();
  }

  function fallbackIsTrustedStaleLockPath(harness, resolvedLockPath) {
    if (!harness || typeof harness !== 'object') return false;
    const base = path.basename(resolvedLockPath).toLowerCase();
    if (!base.endsWith('.lock') && !base.endsWith('.pid')) return false;

    const home = path.resolve(os.homedir());
    const localAppData = IS_WIN ? path.resolve(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')) : null;
    const allowedDirs = [];
    if (harness.id === 'hermes') {
      allowedDirs.push(path.join(home, '.hermes'));
      if (localAppData) allowedDirs.push(path.join(localAppData, 'hermes'));
    }
    if (Array.isArray(harness.cacheDirs)) {
      for (const d of harness.cacheDirs) {
        if (typeof d === 'string' && d.trim()) allowedDirs.push(d.trim());
      }
    }
    if (typeof harness.activeDir === 'string' && harness.activeDir.trim()) {
      allowedDirs.push(harness.activeDir.trim());
    }
    if (typeof harness.staleLockPath === 'string' && harness.staleLockPath.trim()) {
      if (normalizeFsPath(path.resolve(harness.staleLockPath.trim())) !== normalizeFsPath(resolvedLockPath)) {
        return false;
      }
    }

    const parentNorm = normalizeFsPath(path.dirname(resolvedLockPath));
    const inAllowed = allowedDirs.some((dir) => {
      const dirNorm = normalizeFsPath(path.resolve(dir));
      return parentNorm === dirNorm || parentNorm.startsWith(dirNorm + path.sep);
    });
    if (!inAllowed) return false;

    try {
      const realFile = normalizeFsPath(fs.realpathSync(resolvedLockPath));
      const realParent = normalizeFsPath(fs.realpathSync(path.dirname(resolvedLockPath)));
      if (realFile !== normalizeFsPath(path.join(realParent, path.basename(resolvedLockPath)))) {
        return false;
      }
      const realHome = normalizeFsPath(fs.realpathSync(home));
      const realLocal =
        localAppData && fs.existsSync(localAppData) ? normalizeFsPath(fs.realpathSync(localAppData)) : null;
      const underHome = realFile.startsWith(realHome + path.sep);
      const underLocal = realLocal ? realFile.startsWith(realLocal + path.sep) : false;
      if (!underHome && !underLocal) return false;
    } catch {
      return false;
    }
    return true;
  }

  function validateSafeStaleLockPath(lockPath, harness = null) {
    if (typeof lockPath !== 'string' || !lockPath.trim()) {
      return { ok: false, error: 'Missing lockfile path' };
    }
    const resolved = path.resolve(lockPath.trim());
    const trusted =
      typeof isTrustedStaleLockPath === 'function'
        ? Boolean(isTrustedStaleLockPath(harness, resolved))
        : fallbackIsTrustedStaleLockPath(harness, resolved);
    if (!trusted) {
      return { ok: false, error: 'Refusing to delete untrusted lockfile path' };
    }
    let lst;
    try {
      lst = fs.lstatSync(resolved);
    } catch (err) {
      return { ok: false, error: `Lockfile not found (${err.code || err.message})` };
    }
    if (lst.isSymbolicLink()) {
      return { ok: false, error: 'Refusing to delete symlinked lockfile' };
    }
    if (!lst.isFile()) {
      return { ok: false, error: 'Lock target is not a regular file' };
    }
    return { ok: true, path: resolved, sizeBytes: lst.size };
  }

  function confirmRemoveStaleLock(item) {
    const lockPath = item?.removeLockTarget?.path || item?.path;
    const check = validateSafeStaleLockPath(lockPath, item?.harness);
    if (!check.ok) {
      setNotice('warn', check.error);
      render();
      return;
    }
    state.confirm = {
      title: `Remove stale lockfile · ${item?.harness?.name || path.basename(check.path)}`,
      destructive: true,
      selected: 1, // Safe default: Cancel
      lines: [
        `File: ${theme.warn(sanitizeText(check.path))}`,
        `Size: ${theme.subtle(formatBytes(check.sizeBytes))}`,
        'Note: Verified trusted non-symlink regular lockfile. Ensure the harness is not currently running.',
      ],
      onConfirm: async () => {
        const recheck = validateSafeStaleLockPath(lockPath, item?.harness);
        if (!recheck.ok) {
          setNotice('warn', recheck.error);
          render();
          return;
        }
        try {
          const readLockIdentity = (targetPath) => {
            const MAX_LOCK_BYTES = 2 * 1024 * 1024;
            const flags =
              fs.constants.O_RDONLY |
              (fs.constants.O_NOFOLLOW || 0) |
              (fs.constants.O_NONBLOCK || 0);
            let fd;
            try {
              fd = fs.openSync(targetPath, flags);
              const fst = fs.fstatSync(fd);
              if (!fst.isFile() || fst.size > MAX_LOCK_BYTES) return null;
              const chunks = [];
              let total = 0;
              const buf = Buffer.allocUnsafe(16384);
              while (true) {
                const n = fs.readSync(fd, buf, 0, buf.length, null);
                if (n <= 0) break;
                total += n;
                if (total > MAX_LOCK_BYTES) return null;
                chunks.push(Buffer.from(buf.subarray(0, n)));
              }
              const data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
              return {
                dev: fst.dev,
                ino: fst.ino,
                size: total,
                mtimeMs: fst.mtimeMs,
                sha256: crypto.createHash('sha256').update(data).digest('hex'),
              };
            } finally {
              if (fd !== undefined) {
                try {
                  fs.closeSync(fd);
                } catch {}
              }
            }
          };
          const origLockId = readLockIdentity(recheck.path);
          if (!origLockId) {
            setNotice('warn', 'Aborted stale lockfile removal: lockfile is unreadable or changed');
            render();
            return;
          }
          let snapId = null;
          let backupAttempted = false;
          const preBackupFn =
            typeof createPreMutationBackupAsync === 'function'
              ? createPreMutationBackupAsync
              : createPreMutationBackup;
          if (typeof preBackupFn === 'function') {
            backupAttempted = true;
            const snapRes = await Promise.resolve(
              preBackupFn('remove-stale-lock', [recheck.path], {
                note: `Before removing stale lockfile ${path.basename(recheck.path)}`,
              })
            );
            // Verify lockfile was actually captured as a regular-file entry before claiming backup ID (Round 3 M15)
            const targetNorm = normalizeFsPath(recheck.path);
            const captured = Boolean(
              snapRes?.ok &&
                snapRes.snapshot?.id &&
                Array.isArray(snapRes.snapshot.entries) &&
                snapRes.snapshot.entries.some(
                  (e) => e?.kind === 'file' && typeof e.path === 'string' && normalizeFsPath(e.path) === targetNorm
                )
            );
            if (captured) snapId = snapRes.snapshot.id;
          }
          // Revalidate trusted path & exact lockfile identity/content immediately before unlinking
          const postLockCheck = validateSafeStaleLockPath(lockPath, item?.harness);
          if (!postLockCheck.ok || postLockCheck.path !== recheck.path) {
            setNotice('warn', `Aborted stale lockfile removal: ${postLockCheck.error || 'lockfile changed during backup'}`);
            render();
            return;
          }
          const curLockId = readLockIdentity(postLockCheck.path);
          const sameLockFile =
            curLockId &&
            curLockId.sha256 === origLockId.sha256 &&
            curLockId.size === origLockId.size &&
            curLockId.mtimeMs === origLockId.mtimeMs &&
            (origLockId.ino === 0 || (curLockId.ino === origLockId.ino && curLockId.dev === origLockId.dev));
          if (!sameLockFile) {
            setNotice('warn', 'Aborted stale lockfile removal: lockfile was modified or replaced while backup ran');
            render();
            return;
          }
          fs.unlinkSync(postLockCheck.path);
          if (snapId) {
            setNotice('ok', `Removed stale lockfile: ${path.basename(recheck.path)} (backup: ${snapId})`);
          } else if (backupAttempted) {
            setNotice(
              'warn',
              `Removed stale lockfile: ${path.basename(recheck.path)} (deleted without restorable backup)`
            );
          } else {
            setNotice('ok', `Removed stale lockfile: ${path.basename(recheck.path)}`);
          }
        } catch (err) {
          showErrorDetails('Remove stale lockfile', [{ path: recheck.path, error: err?.message || String(err) }]);
        }
        await refreshAll(false);
      },
    };
    render();
  }

  function confirmPruneHarnessCache(harness, item = null) {
    const target = harness || item?.pruneTarget?.harness;
    const cacheDirs = item?.cacheDirs || item?.pruneTarget?.cacheDirs || target?.cacheDirs || [];
    if (!target || cacheDirs.length === 0) {
      setNotice('info', 'No prunable cache directories found for selected harness');
      render();
      return;
    }
    const rawSize =
      item?.pruneTarget?.cacheBytes !== undefined
        ? item.pruneTarget.cacheBytes
        : target.cacheBytes !== undefined
          ? target.cacheBytes
          : item?.sizeBytes;
    const isCapped = Boolean(item?.footprintCapped || item?.pruneTarget?.footprintCapped || target.diskFootprintCapped);
    const isUnscanned = Boolean(item?.footprintUnscanned || item?.pruneTarget?.footprintUnscanned || target.diskFootprintUnscanned || rawSize === null);
    const sizeLabel = formatDiskFootprint(isUnscanned ? null : rawSize || 0, {
      capped: isCapped,
      unscanned: isUnscanned,
      ascii: getIconMode() === 'ascii',
    });
    const shownDirs = cacheDirs.slice(0, 4);
    const extraDirs = cacheDirs.length - shownDirs.length;
    const ellipsis = getIconMode() === 'ascii' ? '...' : '…';
    state.confirm = {
      title: `Prune cache · ${target.name || target.id}`,
      destructive: true,
      selected: 1, // Safe default: Cancel
      lines: [
        `Size: ${theme.warn(sizeLabel)}`,
        ...shownDirs.map((d) => `• ${theme.muted(sanitizeText(d))}`),
        ...(extraDirs > 0 ? [theme.muted(`${ellipsis} and ${extraDirs} more`)] : []),
      ],
      onConfirm: async () => {
        const homeDir = os.homedir();
        const localAppData = process.env.LOCALAPPDATA ? path.resolve(process.env.LOCALAPPDATA) : null;
        const safeCacheDirs = [];
        for (const dir of cacheDirs) {
          const resolved = path.resolve(dir);
          const anchor =
            localAppData && normalizeFsPath(resolved).startsWith(normalizeFsPath(localAppData) + path.sep)
              ? localAppData
              : homeDir;
          const check = verifyNoSymlinkedAncestors(anchor, resolved, 'cache directory');
          if (!check.ok) {
            setNotice('error', `Refused cache prune: ${check.error || 'unsafe cache path'}`);
            render();
            return;
          }
          safeCacheDirs.push(resolved);
        }
        const r = pruneHarnessCache({ ...target, cacheDirs: safeCacheDirs });
        if (r.errors?.length) {
          showErrorDetails(`Cache cleanup · ${target.name || target.id}`, r.errors, 'Close the running harness and try again if a file is locked.');
        } else {
          setNotice('ok', `Cleared ${r.removedCount} cache item(s), freed ${formatBytes(r.freedBytes)}`);
        }
        await refreshAll(false);
      },
    };
    render();
  }

  async function confirmApplyDoctorItemFix(item, opts = {}) {
    if (!item || typeof item !== 'object') return;
    if (
      item.kind === 'hm-shadowed' &&
      opts.keepIndex === undefined &&
      opts.keepPath === undefined &&
      opts.keepType === undefined &&
      opts.skipPicker !== true
    ) {
      await openHmShadowedPicker(item, opts);
      return;
    }
    const plan = await planDoctorFix(item, {
      cwd: process.cwd(),
      isTrustedStaleLockPath,
      ...opts,
    });
    if (plan.status === 'skipped' || plan.status === 'noop') {
      if (plan.manualGuidance) {
        state.textModal = {
          title: `Manual Guidance · ${item.title || item.kind}`,
          subtitle: item.kind === 'hm-shadowed' ? 'Manual cleanup instructions' : 'Non-destructive POSIX guidance',
          lines: [plan.reason || '', '', ...String(plan.manualGuidance).split('\n')].filter(
            (l, idx, arr) => l !== '' || (idx > 0 && arr[idx - 1] !== '')
          ),
          scrollOffset: 0,
        };
      } else {
        setNotice('info', plan.reason || 'Nothing to fix for selected item');
      }
      render();
      return;
    }
    if (!plan.ok || plan.status !== 'planned') {
      setNotice('warn', plan.error || 'Unable to plan fix for selected item');
      render();
      return;
    }

    const isTier2 = plan.fixTier === FIX_TIERS.CONFIRM_WITH_DIFF;
    const deletesFiles = doesDoctorPlanDeleteFiles(plan);
    const isDestructive = isTier2 || deletesFiles;
    const lines = [];
    if (plan.summary) lines.push(c.bold(theme.text(sanitizeText(plan.summary))));
    if (plan.diffText) {
      lines.push('');
      for (const dl of String(plan.diffText).split('\n').slice(0, 40)) {
        const clean = sanitizeText(dl);
        if (clean.startsWith('+') && !clean.startsWith('+++')) lines.push(theme.ok(clean));
        else if (clean.startsWith('-') && !clean.startsWith('---')) lines.push(theme.err(clean));
        else lines.push(theme.muted(clean));
      }
    } else if (Array.isArray(plan.previewLines) && plan.previewLines.length > 0) {
      lines.push('');
      for (const pl of plan.previewLines) {
        const clean = sanitizeText(pl);
        if (clean.startsWith('KEEP:')) lines.push(theme.ok(clean));
        else if (clean.startsWith('REMOVE:')) lines.push(theme.warn(clean));
        else if (clean.startsWith('Preserved:')) lines.push(theme.accent2(clean));
        else if (clean.startsWith('Warning:')) lines.push(theme.err(clean));
        else lines.push(theme.subtle(clean));
      }
    }

    const isStreamingCmd =
      plan.kind === 'lsp-broken' ||
      plan.kind === 'toolchain' ||
      plan.kind === 'repair' ||
      (plan.kind === 'hm-shadowed' && Boolean(plan.hasStreamingCommands)) ||
      plan.kind === 'npm-allow-scripts';
    state.confirm = {
      title: `${isTier2 ? 'Confirm Fix (Tier 2)' : deletesFiles ? 'Confirm Destructive Fix (Tier 1)' : 'Apply Safe Fix (Tier 1)'} · ${sanitizeText(item.kind || 'doctor')}`,
      destructive: isDestructive,
      selected: isDestructive ? 1 : 0, // Safe Cancel default for all file-deleting or Tier 2 mutations
      lines,
      onConfirm: async () => {
        if (isStreamingCmd) {
          await runInModal(`Fixing ${item.title || item.kind}`, async (onLine, signal) => {
            const r = await applyDoctorFix(plan, {
              cwd: process.cwd(),
              signal,
              onLine,
              isTrustedStaleLockPath,
              ...opts,
            });
            for (const left of Array.isArray(r.leftoverDirs) ? r.leftoverDirs : []) {
              onLine(
                `Partially removed: ${left.path} is still on disk (${left.code}). Remove it manually: ${left.recoveryCommand}`,
                true
              );
            }
            return { ok: Boolean(r.ok), error: r.error };
          });
          await refreshAll(false);
          return;
        }
        const res = await applyDoctorFix(plan, {
          cwd: process.cwd(),
          isTrustedStaleLockPath,
          ...opts,
        });
        if (!res.ok) {
          showErrorDetails(`Doctor Fix · ${item.kind}`, [{ path: plan.targetPath || item.kind, error: res.error || 'Fix failed' }]);
        } else if (res.status === 'skipped' || res.status === 'noop') {
          setNotice('info', res.message || 'No changes needed');
        } else if (res.partial) {
          setNotice('warn', res.message || `Partially applied fix for ${item.kind}`);
        } else {
          setNotice('ok', res.message || `Applied fix for ${item.kind}`);
        }
        await refreshAll(false);
      },
    };
    render();
  }

  async function confirmFixAllSafeAutoDoctorItems() {
    const bundle = await planDoctorFixes(state.doctorDiagnostics, {
      safeOnly: true,
      cwd: process.cwd(),
      isTrustedStaleLockPath,
    });
    if (bundle.tier1.length === 0) {
      state.statusMessage = 'No Tier 1 safe-auto fixes available';
      render();
      return;
    }
    const bullet = getIconMode() === 'ascii' ? '-' : '•';
    const okMark = getIconMode() === 'ascii' ? '+' : icons.check;
    const errMark = getIconMode() === 'ascii' ? 'x' : icons.error;
    const deletesFiles = bundle.tier1.some((p) => doesDoctorPlanDeleteFiles(p));
    state.confirm = {
      title: `Apply ${bundle.tier1.length} Tier 1 Safe-Auto Fix(es)`,
      destructive: deletesFiles,
      selected: deletesFiles ? 1 : 0,
      lines: [
        deletesFiles
          ? 'Includes file/cache deletions — review carefully (Cancel preselected):'
          : 'Safe deterministic fixes (backups created before file edits):',
        '',
        ...bundle.tier1.slice(0, 12).map((p) => `${bullet} [${p.kind}] ${sanitizeText(p.summary || p.title || '')}`),
        ...(bundle.tier1.length > 12 ? [theme.muted(`... and ${bundle.tier1.length - 12} more`)] : []),
      ],
      onConfirm: async () => {
        await runInModal(`Applying ${bundle.tier1.length} safe-auto fix(es)`, async (onLine, signal) => {
          let allOk = true;
          let appliedCount = 0;
          for (const plan of bundle.tier1) {
            if (signal.aborted) return { ok: false, cancelled: true };
            onLine(`[${plan.kind}] ${plan.summary || plan.title}`, false);
            const r = await applyDoctorFix(plan, {
              cwd: process.cwd(),
              signal,
              onLine,
              isTrustedStaleLockPath,
            });
            if (r.ok && r.status === 'applied') {
              appliedCount++;
              if (r.message) onLine(`  ${okMark} ${r.message}`, false);
            } else if (!r.ok) {
              allOk = false;
              onLine(`  ${errMark} ${r.error || 'Failed'}`, true);
            }
          }
          onLine(`\nCompleted: ${appliedCount}/${bundle.tier1.length} applied.`, !allOk);
          return { ok: allOk };
        });
        await refreshAll(false);
      },
    };
    render();
  }

  async function runBatchNativeDoctors() {
    const targets = getBatchNativeDoctorTargets(state.harnesses);
    if (targets.length === 0) {
      setNotice('info', 'No installed harnesses with native doctor commands found.');
      render();
      return;
    }
    await runInModal(`Running ${targets.length} native doctor(s)`, async (onLine, signal) => {
      let allOk = true;
      let passed = 0;
      for (let i = 0; i < targets.length; i++) {
        if (signal.aborted) return { ok: false, cancelled: true };
        const t = targets[i];
        onLine(`\n=== [${i + 1}/${targets.length}] ${t.doctorAction.label} (${t.name}) ===`, false);
        const r = await runNativeDoctor({ ...t.harness, doctorAction: t.doctorAction }, onLine, { signal });
        if (r.cancelled) return { ok: false, cancelled: true };
        if (r.ok) passed += 1;
        else allOk = false;
      }
      onLine(`\n=== Summary: ${passed}/${targets.length} native doctor(s) passed ===`, !allOk);
      return { ok: allOk };
    });
  }

  function emitRedactedDoctorReport(diag, { incompleteFsScan = false } = {}) {
    const rawReport = buildDoctorReport({
      appVersion: state.appVersion || getAppVersion(),
      harnesses: state.harnesses,
      diagnostics: diag,
    });
    const report = incompleteFsScan
      ? `> [!WARNING]\n> Filesystem Doctor checks did not complete before this report was generated; config syntax, PATH hygiene, hm-install, and disk/cache findings may be missing.\n\n${rawReport}`
      : rawReport;
    copyTextToClipboard(report, {
      pendingMessage: 'Copying redacted Doctor report…',
      onResult: (copied) => {
        if (copied) {
          if (incompleteFsScan) {
            setNotice(
              'warn',
              `Copied partial Doctor report (${report.split('\n').length} lines) — filesystem checks were incomplete`
            );
          } else {
            setNotice('ok', `Copied redacted Doctor report to clipboard (${report.split('\n').length} lines)`);
          }
        } else {
          setNotice(
            'warn',
            incompleteFsScan
              ? 'Clipboard unavailable — displaying partial Doctor report (filesystem checks were incomplete)'
              : 'Clipboard unavailable — displaying redacted Doctor report'
          );
          state.textModal = {
            title: incompleteFsScan ? 'Redacted Doctor Report (Partial)' : 'Redacted Doctor Report',
            subtitle: incompleteFsScan
              ? 'Warning: filesystem Doctor checks were incomplete'
              : 'Markdown (secrets & home redacted)',
            url: null,
            scrollOffset: 0,
            lines: report.split(/\r?\n/),
          };
        }
      },
    });
  }

  function copyRedactedDoctorReport() {
    if (state.doctorDiagnostics?.pendingFsScan && typeof waitForDoctorDiagnostics === 'function') {
      state.statusMessage = 'Waiting for Doctor checks to complete…';
      render();
      (async () => {
        try {
          let prevPromise = null;
          for (let attempt = 0; attempt < 5; attempt++) {
            if (runtime.exited) return;
            if (!state.doctorDiagnostics?.pendingFsScan) break;
            const nextPromise = waitForDoctorDiagnostics();
            if (!nextPromise || nextPromise === prevPromise) break;
            prevPromise = nextPromise;
            await Promise.resolve(nextPromise);
          }
          if (runtime.exited) return;
          const readyDiag =
            state.doctorDiagnostics ||
            runDoctorDiagnostics({
              harnesses: state.harnesses,
              artifacts: state.artifacts,
              ecosystem: state.ecosystem,
              desktopInfo: state.desktopInfo,
              detectDesktopApps: state.detectDesktopApps,
            });
          emitRedactedDoctorReport(readyDiag, {
            incompleteFsScan: Boolean(readyDiag?.pendingFsScan),
          });
        } catch {
          if (runtime.exited) return;
          setNotice('warn', 'Doctor checks did not finish — retry copying report shortly');
          render();
        }
      })();
      return;
    }
    const diag =
      state.doctorDiagnostics ||
      runDoctorDiagnostics({
        harnesses: state.harnesses,
        artifacts: state.artifacts,
        ecosystem: state.ecosystem,
        desktopInfo: state.desktopInfo,
        detectDesktopApps: state.detectDesktopApps,
      });
    emitRedactedDoctorReport(diag, {
      incompleteFsScan: Boolean(diag?.pendingFsScan),
    });
  }

  function confirmInstallDiscoverItem(item) {
    if (!item) return;
    if (!item.defaultInstall?.cmd) {
      if (item.homepage) {
        openExternalTarget(item.homepage);
        setNotice('info', `Opened download page for ${item.name} (${item.homepage})`);
      } else {
        setNotice('warn', `${item.name} requires manual installation`);
      }
      render();
      return;
    }

    const discoverKind = item.discoverKind || item.itemKind || 'harness';
    const versionTarget =
      discoverKind === 'utility'
        ? { kind: 'utility', id: item.id, name: item.name }
        : discoverKind === 'harness' || discoverKind === 'cli' || discoverKind === 'tui'
          ? { kind: 'harness', id: item.id, name: item.name }
          : null;

    const prereq = detectMissingInstallPrerequisite(item.defaultInstall, {
      registry: state.registry || undefined,
      targetId: item.id,
      env,
      ...(typeof services.isCommandAvailable === 'function'
        ? { isCommandAvailable: services.isCommandAvailable }
        : {}),
      ...(typeof services.platform === 'string' ? { platform: services.platform } : {}),
      ...(services.hasBrew !== undefined ? { hasBrew: services.hasBrew } : {}),
      ...(typeof services.isWin === 'boolean' ? { isWin: services.isWin } : {}),
    });

    if (prereq) {
      if (!prereq.canAutoInstall || !prereq.installAction?.cmd) {
        const homeHint = prereq.entry?.homepage ? ` or see ${prereq.entry.homepage}` : '';
        setNotice(
          'warn',
          `${item.name} requires ${prereq.tool} (${prereq.catalogId}). Install prerequisite first: hm install ${prereq.catalogId}${homeHint}`
        );
        render();
        return;
      }

      const resolvePostPrereq =
        typeof services.resolveInstalledPrerequisiteTarget === 'function'
          ? services.resolveInstalledPrerequisiteTarget
          : resolveInstalledPrerequisiteTarget;

      state.confirm = {
        title: `Install prerequisite · ${prereq.name}`,
        lines: [
          `Item:         ${c.bold(theme.text(sanitizeText(item.name)))} (${sanitizeText(item.vendor || item.category || 'Tool')})`,
          `Missing tool: ${theme.warn(sanitizeText(prereq.tool))} (${sanitizeText(prereq.catalogId)})`,
          `Step 1:       ${theme.accent2(sanitizeText(prereq.installAction.label))}`,
          `Step 2:       ${theme.accent2(sanitizeText(item.defaultInstall.label))}`,
          '',
          theme.subtle(`Confirm to install ${prereq.name} first, then ${item.name}.`),
        ],
        onConfirm: async () => {
          const prereqItem = {
            ...(prereq.entry || { id: prereq.catalogId, name: prereq.name }),
            discoverKind: 'utility',
            defaultInstall: prereq.installAction,
          };
          await runInModal(
            `Installing ${prereq.name} → ${item.name}`,
            async (onLine, signal) => {
              onLine(`=== Step 1/2: Installing prerequisite ${prereq.name} (${prereq.catalogId}) ===`, false);
              const installPrereq =
                typeof services.runStandaloneDiscoverInstall === 'function'
                  ? services.runStandaloneDiscoverInstall
                  : installDiscoverHarness;
              const prereqRes = await installPrereq(prereqItem, onLine, { signal });
              if (!prereqRes?.ok || prereqRes?.cancelled || signal?.aborted) {
                return prereqRes;
              }
              const postResolve = resolvePostPrereq(item, prereq, {
                env,
                ...(typeof services.isWin === 'boolean' ? { isWin: services.isWin } : {}),
                ...(services.fs ? { fs: services.fs } : {}),
                ...(services.homeDir ? { homeDir: services.homeDir } : {}),
                ...(Array.isArray(services.searchDirs) ? { searchDirs: services.searchDirs } : {}),
                ...(Array.isArray(services.extraDirs) ? { extraDirs: services.extraDirs } : {}),
                ...(typeof services.resolvePrerequisiteExecutable === 'function'
                  ? { resolveExecutable: services.resolvePrerequisiteExecutable }
                  : {}),
                ...(typeof services.readWindowsRegistryPath === 'boolean'
                  ? { readWindowsRegistryPath: services.readWindowsRegistryPath }
                  : {}),
              });
              if (!postResolve?.resolved) {
                const restartMsg =
                  postResolve?.message ||
                  `Installed prerequisite ${prereq.name}, but '${prereq.tool}' is not yet visible in this shell's PATH. Restart your terminal and run 'hm install ${item.id}'.`;
                onLine(`\n${restartMsg}`, true);
                setNotice('warn', restartMsg);
                return {
                  ok: false,
                  code: 1,
                  restartRequired: true,
                  installedPrerequisite: prereq.catalogId,
                  error: restartMsg,
                };
              }
              const step2Item = postResolve.target || item;
              onLine(`\n=== Step 2/2: Installing ${item.name} ===`, false);
              // Step two resolves its installer and child environment outside the active checkout as well
              return installPrereq(step2Item, onLine, {
                signal,
                ...(postResolve.env ? { env: postResolve.env } : {}),
              });
            },
            {
              actionLabel: `Installing ${prereq.name} & ${item.name}`,
              commandLabel: `${prereq.installAction.label} && ${item.defaultInstall.label}`,
              beforeVersion: versionTarget ? item.installedVersion || item.version || null : null,
              versionTarget,
            }
          );
        },
      };
      render();
      return;
    }

    state.confirm = {
      title: `Install ${item.name}`,
      lines: [
        `Item:    ${c.bold(theme.text(sanitizeText(item.name)))} (${sanitizeText(item.vendor || item.category || 'Tool')}${item.category && item.vendor ? ` · ${sanitizeText(item.category)}` : ''})`,
        `Command: ${theme.accent2(sanitizeText(item.defaultInstall.label))}`,
      ],
      onConfirm: async () => {
        await runInModal(
          `Installing ${item.name}`,
          // Resolve the installer outside the active checkout even when no prerequisite is missing
          (onLine, signal) =>
            (typeof services.runStandaloneDiscoverInstall === 'function'
              ? services.runStandaloneDiscoverInstall
              : installDiscoverHarness)(item, onLine, { signal }),
          {
            actionLabel: `Installing ${item.name}`,
            commandLabel: item.defaultInstall?.label || null,
            beforeVersion: versionTarget ? item.installedVersion || item.version || null : null,
            versionTarget,
          }
        );
      },
    };
    render();
  }

  function confirmInstallDiscoverInWsl(item, distroName) {
    const wslCmd = getDiscoverWslInstallCmd(item);
    if (!wslCmd || !distroName) {
      setNotice('warn', `No WSL install command available for ${item?.name || 'item'}`);
      render();
      return;
    }
    const { cmd, args } = enforceBashPipefail('wsl.exe', ['-d', distroName, '--', 'bash', '-lc', wslCmd]);
    state.confirm = {
      title: `Install ${item.name} into WSL (${distroName})`,
      lines: [
        `Distro:  ${c.bold(theme.ok(distroName))}`,
        `Item:    ${c.bold(theme.text(item.name))} (${item.vendor || item.category || 'Tool'})`,
        `Command: ${theme.accent2(wslCmd)}`,
      ],
      onConfirm: async () => {
        await runInModal(
          `Installing ${item.name} in WSL (${distroName})`,
          (onLine, signal) => runStreamingCommand(cmd, args, { onLine, signal }),
          {
            actionLabel: `Installing ${item.name} in WSL (${distroName})`,
            commandLabel: wslCmd,
            beforeVersion: null,
            versionTarget: { kind: 'wsl', distro: distroName, id: item.id, name: item.name },
          }
        );
      },
    };
    render();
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

  let backupListReqId = 0;
  let backupFilesReqId = 0;
  let backupDiffReqId = 0;

  function applyBackupListResult(bm, listed) {
    if (!bm) return;
    bm.snapshots = Array.isArray(listed?.snapshots) ? listed.snapshots : [];
    bm.totalBlobBytes = listed?.totalBlobBytes || 0;
    bm.storeError = listed?.ok === false ? (listed.error || 'Unable to read backup store') : null;
    bm.scanErrors = Array.isArray(listed?.scanErrors) ? listed.scanErrors : [];
    bm.selectedSnap = bm.snapshots.length > 0 ? Math.max(0, Math.min(bm.selectedSnap || 0, bm.snapshots.length - 1)) : 0;
  }

  function openBackupsModal() {
    state.filtering = false;
    state.detailPopup = null;
    const reqId = ++backupListReqId;
    if (typeof listBackupSnapshots !== 'function') {
      state.backupModal = createBackupModalState({ snapshots: [], totalBlobBytes: 0 });
      render();
      return;
    }
    const maybeRes = listBackupSnapshots();
    if (maybeRes && typeof maybeRes.then === 'function') {
      const bm = createBackupModalState({ snapshots: [], totalBlobBytes: 0, loading: true });
      state.backupModal = bm;
      render();
      maybeRes
        .then((listed) => {
          if (runtime.exited || reqId !== backupListReqId || state.backupModal !== bm) return;
          applyBackupListResult(bm, listed);
          bm.loading = false;
          if (listed?.ok === false) {
            setNotice('warn', `Backup store unreadable: ${listed.error || 'read error'}`);
          } else if (Array.isArray(listed?.scanErrors) && listed.scanErrors.length > 0) {
            setNotice('warn', `Backup store has ${listed.scanErrors.length} unreadable manifest(s)`);
          }
          render();
        })
        .catch((err) => {
          if (runtime.exited || reqId !== backupListReqId || state.backupModal !== bm) return;
          bm.loading = false;
          bm.storeError = err?.message || String(err);
          setNotice('warn', `Backup store unreadable: ${bm.storeError}`);
          render();
        });
      return;
    }
    state.backupModal = createBackupModalState({
      snapshots: maybeRes?.snapshots || [],
      totalBlobBytes: maybeRes?.totalBlobBytes || 0,
      storeError: maybeRes?.ok === false ? (maybeRes.error || 'Unable to read backup store') : null,
      scanErrors: Array.isArray(maybeRes?.scanErrors) ? maybeRes.scanErrors : [],
    });
    if (maybeRes?.ok === false) {
      setNotice('warn', `Backup store unreadable: ${maybeRes.error || 'read error'}`);
    } else if (Array.isArray(maybeRes?.scanErrors) && maybeRes.scanErrors.length > 0) {
      setNotice('warn', `Backup store has ${maybeRes.scanErrors.length} unreadable manifest(s)`);
    }
    render();
  }

  async function refreshBackupModalSnapshots(bm) {
    if (!bm || typeof listBackupSnapshots !== 'function') return;
    const reqId = ++backupListReqId;
    try {
      const listed = await Promise.resolve(listBackupSnapshots());
      if (runtime.exited || reqId !== backupListReqId || state.backupModal !== bm) return;
      applyBackupListResult(bm, listed);
      bm.loading = false;
    } catch (err) {
      if (runtime.exited || reqId !== backupListReqId || state.backupModal !== bm) return;
      bm.loading = false;
      bm.storeError = err?.message || String(err);
    }
  }

  async function createManualBackupAction(note = 'TUI checkpoint') {
    if (typeof createBackupSnapshot !== 'function') {
      setNotice('warn', 'Backup engine unavailable');
      render();
      return;
    }
    if (typeof beginBusy === 'function') beginBusy('Creating backup checkpoint…');
    render();
    let res;
    try {
      await new Promise((r) => setImmediate(r));
      res = await Promise.resolve(createBackupSnapshot({ trigger: 'manual', note }));
    } catch (err) {
      res = { ok: false, error: err?.message || String(err) };
    } finally {
      if (typeof endBusy === 'function') endBusy(true);
    }
    if (!res?.ok) {
      setNotice('error', `Backup failed: ${res?.error || 'unknown error'}`);
      render();
      return;
    }
    const snapId = res.snapshot?.id || 'created';
    const fileCount = res.snapshot?.entries?.length || 0;
    if (state.backupModal) {
      await refreshBackupModalSnapshots(state.backupModal);
      state.backupModal.selectedSnap = 0;
      state.backupModal.snapScroll = 0;
    }
    if (res.retentionWarning) {
      setNotice('warn', `Backup checkpoint saved: ${snapId} (${fileCount} file(s)); prune warning: ${res.retentionWarning}`);
    } else {
      setNotice('ok', `Backup checkpoint saved: ${snapId} (${fileCount} file(s))`);
    }
    render();
  }

  function applyBackupSnapshotFilesResult(bm, snapId, res) {
    if (
      runtime.exited ||
      state.backupModal !== bm ||
      bm.view !== 'snapshots' ||
      bm.snapshots?.[bm.selectedSnap]?.id !== snapId
    ) {
      return;
    }
    if (!res?.ok || !res.snapshot) {
      setNotice('error', `Could not load snapshot ${snapId}: ${res?.error || 'read error'}`);
      render();
      return;
    }
    bm.activeSnapshot = res.snapshot;
    bm.selectedFile = 0;
    bm.fileScroll = 0;
    bm.view = 'files';
    render();
  }

  function openBackupSnapshotFiles(bm) {
    if (!bm || typeof getBackupSnapshot !== 'function') return;
    const snapSummary = bm.snapshots?.[bm.selectedSnap];
    if (!snapSummary?.id) return;
    const reqId = ++backupFilesReqId;
    const snapId = snapSummary.id;
    const maybeRes = getBackupSnapshot(snapId);
    if (maybeRes && typeof maybeRes.then === 'function') {
      if (typeof beginBusy === 'function') beginBusy(`Loading snapshot ${snapId}…`);
      render();
      return maybeRes
        .then((res) => {
          if (reqId !== backupFilesReqId) return;
          applyBackupSnapshotFilesResult(bm, snapId, res);
        })
        .catch((err) => {
          if (reqId !== backupFilesReqId || runtime.exited || state.backupModal !== bm) return;
          setNotice('error', `Could not load snapshot ${snapId}: ${err?.message || err}`);
          render();
        })
        .finally(() => {
          if (typeof endBusy === 'function') endBusy(reqId === backupFilesReqId);
          if (!runtime.exited) render();
        });
    }
    applyBackupSnapshotFilesResult(bm, snapId, maybeRes);
  }

  function applyBackupFileDiffResult(bm, snapId, entry, res) {
    if (
      runtime.exited ||
      state.backupModal !== bm ||
      bm.view !== 'files' ||
      bm.activeSnapshot?.id !== snapId ||
      bm.activeSnapshot.entries?.[bm.selectedFile]?.path !== entry.path
    ) {
      return;
    }
    if (!res?.ok) {
      setNotice('error', `Diff failed: ${res?.error || 'unknown error'}`);
      render();
      return;
    }
    const fileDiff = res.files?.[0];
    if (!fileDiff) {
      setNotice('info', 'No diff available for selected file');
      render();
      return;
    }
    if (fileDiff.status === 'error') {
      setNotice('warn', `Cannot diff ${path.basename(entry.path)}: ${fileDiff.error}`);
      render();
      return;
    }
    const safeBase = sanitizeText(path.basename(entry.path)).replace(/[\r\n]+/g, ' ');
    const safePath = sanitizeText(entry.path).replace(/[\r\n]+/g, ' ');
    const safeSnapId = sanitizeText(snapId).replace(/[\r\n]+/g, ' ');
    bm.diffTitle = safeBase;
    bm.diffTargetPath = entry.path;
    bm.diffLines =
      fileDiff.status === 'identical'
        ? Array.isArray(fileDiff.unifiedLines) && fileDiff.unifiedLines.length > 0
          ? fileDiff.unifiedLines
          : [`--- backup:${safeSnapId} (${safePath})`, `+++ live (${safePath})`, '(files are identical)']
        : fileDiff.unifiedLines || [];
    bm.diffScroll = 0;
    bm.view = 'diff';
    render();
  }

  function openBackupFileDiff(bm) {
    if (!bm?.activeSnapshot || typeof diffBackupSnapshot !== 'function') return;
    const entry = bm.activeSnapshot.entries?.[bm.selectedFile];
    if (!entry?.path) return;
    const reqId = ++backupDiffReqId;
    const snapId = bm.activeSnapshot.id;
    const maybeRes = diffBackupSnapshot(snapId, entry.path);
    if (maybeRes && typeof maybeRes.then === 'function') {
      if (typeof beginBusy === 'function') beginBusy(`Diffing ${path.basename(entry.path)}…`);
      render();
      return maybeRes
        .then((res) => {
          if (reqId !== backupDiffReqId) return;
          applyBackupFileDiffResult(bm, snapId, entry, res);
        })
        .catch((err) => {
          if (reqId !== backupDiffReqId || runtime.exited || state.backupModal !== bm) return;
          setNotice('error', `Diff failed: ${err?.message || err}`);
          render();
        })
        .finally(() => {
          if (typeof endBusy === 'function') endBusy(reqId === backupDiffReqId);
          if (!runtime.exited) render();
        });
    }
    applyBackupFileDiffResult(bm, snapId, entry, maybeRes);
  }

  function applyRestoredConfigIfNeeded(restoredItems) {
    if (!Array.isArray(restoredItems) || restoredItems.length === 0) return;
    const activeCfgNorm = normalizeFsPath(getConfigPath());
    const touchedConfig = restoredItems.some(
      (item) => typeof item?.path === 'string' && normalizeFsPath(item.path) === activeCfgNorm
    );
    if (!touchedConfig || typeof loadConfig !== 'function') return;
    const reloaded = loadConfig();
    if (!reloaded || typeof reloaded !== 'object') return;
    reloadCustomThemes();
    setTheme(reloaded.theme || DEFAULT_CONFIG.theme);
    applyConfigPinsAndIgnores(state.harnesses, reloaded);
    applyNoColorMode?.(reloaded.noColor === true);
    applyOscProgressMode?.(reloaded.oscProgress !== false);
    applyNetworkTimeoutConfig?.(reloaded.networkTimeout ?? null);
    resetFrameBuffer?.();
    if (typeof resolveIconMode === 'function') {
      const nextIcon = resolveEffectiveIconWithOverrides(reloaded.icons || DEFAULT_CONFIG.icons, { ignoreOverrides: true });
      setIconMode(nextIcon.mode);
      state.iconInfo = nextIcon;
    }
    if ('mouse' in reloaded) {
      state.mouseEnabled = Boolean(reloaded.mouse);
      if (typeof applyMouseMode === 'function') applyMouseMode(state.mouseEnabled);
    }
    if (typeof reloaded.discoverLimitPerCategory === 'number') {
      state.discoverLimit = reloaded.discoverLimitPerCategory;
    }
    if ('detectDesktopApps' in reloaded) {
      state.detectDesktopApps = Boolean(reloaded.detectDesktopApps);
    }
    if (typeof applyConfigState === 'function') {
      applyConfigState(reloaded, { clearAllClearableOverrides: true });
    } else {
      state.config = reloaded;
    }
  }

  function confirmRestoreBackup(bm, singleFilePath = null) {
    const snap = bm?.activeSnapshot;
    if (!snap?.id || typeof restoreBackupSnapshot !== 'function') return;
    const isSingle = typeof singleFilePath === 'string' && singleFilePath.trim().length > 0;
    const fileCount = isSingle ? 1 : (snap.entries || []).filter((e) => e.kind === 'file').length;
    // Sanitize filename & snapshot ID in confirmation modal title/body (Round 3 H7)
    const safeBase = sanitizeText(path.basename(singleFilePath || '')).replace(/[\r\n]+/g, ' ');
    const safeSnapId = sanitizeText(snap.id).replace(/[\r\n]+/g, ' ');
    const safeTarget = sanitizeText(singleFilePath || '').replace(/[\r\n]+/g, ' ');
    state.confirm = {
      title: isSingle ? `Restore file · ${safeBase}` : `Restore snapshot · ${safeSnapId}`,
      destructive: true,
      selected: 1, // Safe default: Cancel
      lines: [
        `Snapshot: ${c.bold(theme.accent(safeSnapId))}`,
        isSingle
          ? `Target:   ${theme.warn(safeTarget)}`
          : `Scope:    ${theme.warn(`All ${fileCount} backed-up file(s)`)}`,
        'Safety:   A `pre-restore` snapshot of existing live files is taken automatically before writing.',
      ],
      onConfirm: async () => {
        if (typeof isBackupRestoreActive === 'function' && isBackupRestoreActive()) {
          setNotice('warn', 'A backup restore is already in progress — wait for it to finish');
          render();
          return;
        }
        if (typeof beginBusy === 'function') beginBusy('Restoring backup…');
        render();
        let res;
        const restoreCtrl = new AbortController();
        try {
          await new Promise((r) => setImmediate(r));
          const restoreOpts = isSingle
            ? { targetPath: singleFilePath, signal: restoreCtrl.signal }
            : { signal: restoreCtrl.signal };
          const restorePromise = Promise.resolve(restoreBackupSnapshot(snap.id, restoreOpts));
          const tracked =
            typeof trackActiveBackupRestore === 'function'
              ? trackActiveBackupRestore(restorePromise, restoreCtrl)
              : restorePromise;
          res = await tracked;
        } catch (err) {
          res = { ok: false, error: err?.message || String(err) };
        } finally {
          if (typeof endBusy === 'function') endBusy(true);
        }
        if (!res?.ok) {
          if (Array.isArray(res?.restored) && res.restored.length > 0) {
            applyRestoredConfigIfNeeded(res.restored);
          }
          const partialPart =
            Array.isArray(res?.restored) && res.restored.length > 0
              ? ` (${res.restored.length} restored before failure${res.preRestoreSnapshotId ? `; pre-restore: ${res.preRestoreSnapshotId}` : ''})`
              : '';
          setNotice('error', `Restore failed: ${res?.error || 'unknown error'}${partialPart}`);
          render();
          return;
        }
        applyRestoredConfigIfNeeded(res.restored);
        if (state.backupModal) {
          await refreshBackupModalSnapshots(state.backupModal);
          if (state.backupModal?.view === 'diff') {
            const targetModal = state.backupModal;
            const targetSnapId = snap.id;
            const targetDiffPath = targetModal.diffTargetPath;
            const diffReqId = ++backupDiffReqId;
            let liveDiff = null;
            if (typeof diffBackupSnapshot === 'function' && targetDiffPath) {
              try {
                liveDiff = await Promise.resolve(diffBackupSnapshot(targetSnapId, targetDiffPath));
              } catch {
                liveDiff = null;
              }
            }
            const stillSameDiffContext =
              !runtime.exited &&
              diffReqId === backupDiffReqId &&
              state.backupModal === targetModal &&
              targetModal.view === 'diff' &&
              targetModal.activeSnapshot?.id === targetSnapId &&
              targetModal.diffTargetPath === targetDiffPath;
            if (stillSameDiffContext) {
              const fileDiff = liveDiff?.ok ? liveDiff.files?.[0] : null;
              if (fileDiff && fileDiff.status !== 'error') {
                const safePath = sanitizeText(targetDiffPath).replace(/[\r\n]+/g, ' ');
                targetModal.diffLines =
                  fileDiff.status === 'identical'
                    ? Array.isArray(fileDiff.unifiedLines) && fileDiff.unifiedLines.length > 0
                      ? fileDiff.unifiedLines
                      : [`--- backup:${safeSnapId} (${safePath})`, `+++ live (${safePath})`, '(files are identical)']
                    : fileDiff.unifiedLines || [];
                targetModal.diffScroll = 0;
              } else {
                targetModal.view = 'files';
                targetModal.diffLines = [];
                targetModal.diffScroll = 0;
              }
            }
          }
        }
        const prePart = res.preRestoreSnapshotId ? ` (pre-restore: ${res.preRestoreSnapshotId})` : '';
        if (res.retentionWarning) {
          setNotice('warn', `Restored ${res.restored.length} file(s) from ${safeSnapId}${prePart}; prune warning: ${res.retentionWarning}`);
        } else {
          setNotice('ok', `Restored ${res.restored.length} file(s) from ${safeSnapId}${prePart}`);
        }
        await refreshAll(false);
      },
    };
    render();
  }

  function toggleBatchSelectCurrent() {
    const tid = getTabId(state.tab, state);
    if (tid !== 'installed' && tid !== 'discover') {
      setNotice('info', 'Multi-select is available on Installed and Discover tabs');
      render();
      return;
    }
    if (tid === 'installed' && state.tabFilter?.installed === 'wsl') {
      setNotice('info', 'Multi-select applies to host CLI/TUI harnesses (switch off WSL filter)');
      render();
      return;
    }
    const item = getActiveItem(tid);
    if (!item) {
      setNotice('info', 'No item focused to select');
      render();
      return;
    }
    if (!isBatchSelectableItem(tid, item)) {
      const reason =
        tid === 'installed'
          ? item.itemKind === 'app'
            ? `${item.name} is a desktop app (not batch-updatable)`
            : `${item.name} has no automated update or repair command`
          : `${item.name} has no automated install command`;
      setNotice('info', reason);
      render();
      return;
    }
    const selected = toggleBatchSelectItem(state, tid, item);
    const totalSelected = getSelectedBatchItems(state, tid).length;
    setNotice(
      'info',
      selected
        ? `Selected ${item.name} (${totalSelected} queued)`
        : `Deselected ${item.name} (${totalSelected} queued)`
    );
    render();
  }

  function confirmBatchUpdateInstalled(targets) {
    const items = targets.slice();
    state.confirm = {
      title: `Update Selected (${items.length})`,
      scrollOffset: 0,
      lines: [
        `Queued ${items.length} host harness(es) for sequential update/repair:`,
        '',
        ...items.map((h, i) => {
          const isRepair = h.health === 'needs-repair' && h.repairAction?.cmd;
          const act = isRepair ? h.repairAction : h.updateAction;
          const modeTag = isRepair ? theme.err('repair') : theme.ok('update');
          return `${i + 1}. ${c.bold(theme.text(sanitizeText(h.name)))} [${modeTag}] → ${theme.accent2(sanitizeText(act?.label || 'auto'))}`;
        }),
      ],
      onConfirm: async () => {
        clearBatchSelection(state);
        await runInModal(`Update Selected (${items.length})`, async (onLine, signal) => {
          const total = items.length;
          let succeeded = 0;
          let failed = 0;
          const results = [];
          const blockedInstallScripts = [];
          const allowScriptsGroups = [];
          if (state.modal) {
            state.modal.batch = {
              current: 1,
              total,
              completed: 0,
              succeeded: 0,
              failed: 0,
              currentLabel: items[0]?.name || '',
            };
            state.modal.progressPct = 0;
          }
          render();

          for (let i = 0; i < total; i++) {
            if (signal.aborted) {
              if (state.modal?.batch) {
                state.modal.batch.completed = succeeded + failed;
                state.modal.batch.succeeded = succeeded;
                state.modal.batch.failed = failed;
              }
              onLine(`\n=== Cancelled after ${succeeded + failed}/${total} (${succeeded} ok, ${failed} failed) ===`, true);
              return { ok: false, cancelled: true };
            }
            const h = items[i];
            const isRepair = h.health === 'needs-repair' && h.repairAction?.cmd;
            const verb = isRepair ? 'Repairing' : 'Updating';
            if (state.modal) {
              state.modal.batch = {
                current: i + 1,
                total,
                completed: i,
                succeeded,
                failed,
                currentLabel: `${verb} ${h.name}`,
              };
              state.modal.progressPct = Math.round((i / total) * 100);
            }
            render();
            onLine(`\n=== [${i + 1}/${total}] ${verb} ${h.name} ===`, false);
            const r = isRepair
              ? await repairHostHarness(h, onLine, { runDoctorAfter: true, signal })
              : await updateHostHarness(h, onLine, { signal });
            if (r?.cancelled || signal.aborted) {
              if (state.modal?.batch) {
                state.modal.batch.completed = succeeded + failed;
                state.modal.batch.succeeded = succeeded;
                state.modal.batch.failed = failed;
              }
              onLine(`\n=== Cancelled during ${h.name} (${succeeded} ok, ${failed} failed) ===`, true);
              return { ok: false, cancelled: true };
            }
            if (Array.isArray(r?.blockedInstallScripts) && r.blockedInstallScripts.length > 0) {
              blockedInstallScripts.push(...r.blockedInstallScripts);
              if (r.allowScriptsRemediation?.canRunInPrefix && r.allowScriptsRemediation.pkgNames?.length) {
                allowScriptsGroups.push({
                  prefixDir: r.allowScriptsRemediation.prefixDir,
                  pkgNames: r.allowScriptsRemediation.pkgNames,
                  entries: r.blockedInstallScripts,
                  commands: r.allowScriptsRemediation.commands || [],
                });
              }
            }
            if (r?.ok) {
              succeeded += 1;
              results.push({ name: h.name, ok: true });
            } else {
              failed += 1;
              results.push({ name: h.name, ok: false });
            }
            const completed = succeeded + failed;
            if (state.modal) {
              state.modal.batch = {
                current: Math.min(total, i + 1),
                total,
                completed,
                succeeded,
                failed,
                currentLabel: h.name,
              };
              state.modal.progressPct = Math.round((completed / total) * 100);
            }
            render();
          }

          onLine(`\n=== Summary: ${succeeded}/${total} succeeded, ${failed} failed ===`, failed > 0);
          for (const entry of results) {
            onLine(`  ${entry.ok ? icons.check : icons.error} ${entry.name}: ${entry.ok ? 'ok' : 'failed'}`, !entry.ok);
          }
          return {
            ok: failed === 0,
            blockedInstallScripts,
            hasBlockedInstallScripts: blockedInstallScripts.length > 0,
            allowScriptsGroups,
          };
        });
      },
    };
    render();
  }

  function confirmBatchInstallDiscover(targets) {
    const items = targets.slice();
    state.confirm = {
      title: `Install Selected (${items.length})`,
      scrollOffset: 0,
      lines: [
        `Queued ${items.length} Discover item(s) for sequential installation:`,
        '',
        ...items.map(
          (it, i) =>
            `${i + 1}. ${c.bold(theme.text(sanitizeText(it.name)))} → ${theme.accent2(sanitizeText(it.defaultInstall?.label || 'install'))}`
        ),
      ],
      onConfirm: async () => {
        clearBatchSelection(state);
        await runInModal(`Install Selected (${items.length})`, async (onLine, signal) => {
          const total = items.length;
          let succeeded = 0;
          let failed = 0;
          const results = [];
          const blockedInstallScripts = [];
          const allowScriptsGroups = [];
          if (state.modal) {
            state.modal.batch = {
              current: 1,
              total,
              completed: 0,
              succeeded: 0,
              failed: 0,
              currentLabel: items[0]?.name || '',
            };
            state.modal.progressPct = 0;
          }
          render();

          for (let i = 0; i < total; i++) {
            if (signal.aborted) {
              if (state.modal?.batch) {
                state.modal.batch.completed = succeeded + failed;
                state.modal.batch.succeeded = succeeded;
                state.modal.batch.failed = failed;
              }
              onLine(`\n=== Cancelled after ${succeeded + failed}/${total} (${succeeded} ok, ${failed} failed) ===`, true);
              return { ok: false, cancelled: true };
            }
            const it = items[i];
            if (state.modal) {
              state.modal.batch = {
                current: i + 1,
                total,
                completed: i,
                succeeded,
                failed,
                currentLabel: `Installing ${it.name}`,
              };
              state.modal.progressPct = Math.round((i / total) * 100);
            }
            render();
            onLine(`\n=== [${i + 1}/${total}] Installing ${it.name} ===`, false);
            // Same protection as the single-item path: a missing prerequisite stops the item, and the
            // installer is resolved outside the active checkout before it starts.
            const batchPrereq = detectMissingInstallPrerequisite(it.defaultInstall, {
              registry: state.registry || undefined,
              targetId: it.id,
              env,
              ...(typeof services.isCommandAvailable === 'function'
                ? { isCommandAvailable: services.isCommandAvailable }
                : {}),
              ...(typeof services.platform === 'string' ? { platform: services.platform } : {}),
              ...(services.hasBrew !== undefined ? { hasBrew: services.hasBrew } : {}),
              ...(typeof services.isWin === 'boolean' ? { isWin: services.isWin } : {}),
            });
            let r;
            if (batchPrereq) {
              const prereqMsg = `${it.name} requires ${batchPrereq.tool} (${batchPrereq.catalogId}). Install prerequisite first: hm install ${batchPrereq.catalogId}`;
              onLine(prereqMsg, true);
              r = { ok: false, code: 1, error: prereqMsg };
            } else {
              r = await (typeof services.runStandaloneDiscoverInstall === 'function'
                ? services.runStandaloneDiscoverInstall
                : installDiscoverHarness)(it, onLine, { signal });
            }
            if (r?.cancelled || signal.aborted) {
              if (state.modal?.batch) {
                state.modal.batch.completed = succeeded + failed;
                state.modal.batch.succeeded = succeeded;
                state.modal.batch.failed = failed;
              }
              onLine(`\n=== Cancelled during ${it.name} (${succeeded} ok, ${failed} failed) ===`, true);
              return { ok: false, cancelled: true };
            }
            if (Array.isArray(r?.blockedInstallScripts) && r.blockedInstallScripts.length > 0) {
              blockedInstallScripts.push(...r.blockedInstallScripts);
              if (r.allowScriptsRemediation?.canRunInPrefix && r.allowScriptsRemediation.pkgNames?.length) {
                allowScriptsGroups.push({
                  prefixDir: r.allowScriptsRemediation.prefixDir,
                  pkgNames: r.allowScriptsRemediation.pkgNames,
                  entries: r.blockedInstallScripts,
                  commands: r.allowScriptsRemediation.commands || [],
                });
              }
            }
            if (r?.ok) {
              succeeded += 1;
              results.push({ name: it.name, ok: true });
            } else {
              failed += 1;
              results.push({ name: it.name, ok: false });
            }
            const completed = succeeded + failed;
            if (state.modal) {
              state.modal.batch = {
                current: Math.min(total, i + 1),
                total,
                completed,
                succeeded,
                failed,
                currentLabel: it.name,
              };
              state.modal.progressPct = Math.round((completed / total) * 100);
            }
            render();
          }

          onLine(`\n=== Summary: ${succeeded}/${total} succeeded, ${failed} failed ===`, failed > 0);
          for (const entry of results) {
            onLine(`  ${entry.ok ? icons.check : icons.error} ${entry.name}: ${entry.ok ? 'ok' : 'failed'}`, !entry.ok);
          }
          return {
            ok: failed === 0,
            blockedInstallScripts,
            hasBlockedInstallScripts: blockedInstallScripts.length > 0,
            allowScriptsGroups,
          };
        });
      },
    };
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
      openBackups: () => openBackupsModal(),
      createManualBackup: () => createManualBackupAction('TUI checkpoint'),
      openHelp: () => {
        state.showHelp = true;
        state.helpScroll = 0;
        render();
      },
      refreshAll: () => refreshAll(true),
      refreshDiscover: () => refreshDiscoverCatalog(true),
      selfUpdate: () => confirmSelfUpdate(),
      runAllDoctors: () => runBatchNativeDoctors(),
      copyDoctorReport: () => copyRedactedDoctorReport(),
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
    confirmFixArch,
    confirmAddDirToPath,
    confirmAddToPath,
    jumpToDiscoverForInstall,
    confirmRemoveSkillCopy,
    validateSafeStaleLockPath,
    confirmRemoveStaleLock,
    confirmPruneHarnessCache,
    confirmApplyDoctorItemFix,
    confirmFixAllSafeAutoDoctorItems,
    runBatchNativeDoctors,
    copyRedactedDoctorReport,
    confirmInstallDiscoverItem,
    confirmInstallDiscoverInWsl,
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
    openBackupsModal,
    createManualBackupAction,
    openBackupSnapshotFiles,
    openBackupFileDiff,
    confirmRestoreBackup,
    toggleBatchSelectCurrent,
    confirmBatchUpdateInstalled,
    confirmBatchInstallDiscover,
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

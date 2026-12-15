// TUI troubleshooting sandbox launch helper & outbox return-loop controller (#1026).

import path from 'node:path';
import { getCacheDir } from '../platform.js';
import {
  HM_TROUBLESHOOT_SESSION_ACTIVE_ENV,
  HM_TROUBLESHOOT_SESSION_DIR_ENV,
  HM_TROUBLESHOOT_SESSION_TOKEN_ENV,
  ackTroubleshootOutboxFile,
  appendFieldFixRecord,
  createTroubleshootSession,
  drainTroubleshootOutbox,
  sanitizeSessionText,
  verifyTroubleshootSession,
} from '../troubleshoot-session.js';
import { checkRecheckDetectorCoverage, filterDoctorItemsForRecheck } from '../mcp-server-session.js';
import {
  buildSafeHandoffEnv,
  buildSandboxTroubleshootPrompt,
  resolveEffectiveTroubleshootAllowWrite,
} from './troubleshoot.js';
import { getTopActiveModal as defaultGetTopActiveModal } from './state.js';

export const TROUBLESHOOT_OUTBOX_POLL_MS = 1500;

/**
 * Prepare an isolated sandbox session and prompt/env builders for a TUI `[a]` agent launch.
 *
 * @param {{
 *   agent: Record<string, any>,
 *   bundle: string,
 *   shortPrompt: string,
 *   copied: boolean,
 *   troubleshootContext?: Record<string, any> | null,
 *   state: Record<string, any>,
 *   remoteReadOnly?: boolean,
 *   allowMutations?: boolean,
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   createSession?: typeof createTroubleshootSession,
 * }} opts
 */
export function prepareTroubleshootSessionLaunch({
  agent,
  bundle,
  shortPrompt,
  copied,
  troubleshootContext = null,
  state,
  remoteReadOnly = false,
  allowMutations = true,
  platform = process.platform,
  env = process.env,
  createSession = createTroubleshootSession,
}) {
  const allowWrite = resolveEffectiveTroubleshootAllowWrite({
    config: state?.config,
    remoteReadOnly,
    allowMutations,
  });
  const ctxInput = troubleshootContext && typeof troubleshootContext === 'object' ? troubleshootContext : {};
  let session = null;
  let sessionError = null;
  try {
    session = createSession({
      ...ctxInput,
      bundle,
      allowWrite,
      appVersion: ctxInput.appVersion || state?.appVersion,
      platform: ctxInput.platform || platform,
    });
  } catch (err) {
    // Never fall back to launching inside process.cwd(); surface the error so the caller aborts safely.
    session = null;
    sessionError = err?.message || 'Unable to create isolated troubleshooting scratch workspace.';
  }

  const effectivePrompt = session
    ? buildSandboxTroubleshootPrompt({
        ok: ctxInput.ok,
        cancelled: Boolean(ctxInput.cancelled),
        exitCode: Number.isInteger(ctxInput.exitCode) ? ctxInput.exitCode : null,
        signal: ctxInput.signal || null,
        clipboardCopied: copied,
        platform,
      })
    : shortPrompt;

  const buildArgs = (muxBackend = null) =>
    typeof agent?.argsBuilder === 'function'
      ? agent.argsBuilder(effectivePrompt, { session, muxBackend, platform })
      : [];

  const effectiveCacheDir =
    typeof env?.HM_CACHE_DIR === 'string' && env.HM_CACHE_DIR.trim()
      ? path.resolve(env.HM_CACHE_DIR.trim())
      : getCacheDir();

  const splitPaneEnv = session
    ? {
        [HM_TROUBLESHOOT_SESSION_ACTIVE_ENV]: '1',
        [HM_TROUBLESHOOT_SESSION_DIR_ENV]: session.sessionDir,
        ...(effectiveCacheDir ? { HM_CACHE_DIR: effectiveCacheDir } : {}),
      }
    : {};

  const buildFullscreenEnv = (baseEnv = process.env) => {
    const safe = buildSafeHandoffEnv(baseEnv, { platform });
    if (!session) return safe;
    return {
      ...safe,
      [HM_TROUBLESHOOT_SESSION_ACTIVE_ENV]: '1',
      [HM_TROUBLESHOOT_SESSION_DIR_ENV]: session.sessionDir,
      [HM_TROUBLESHOOT_SESSION_TOKEN_ENV]: session.token,
    };
  };

  // Never include session tokens (even inherited ones) in mux split env/argv/shell scrollback;
  // pass only non-secret session markers and the effective cache root.
  const buildSplitEnv = (baseEnv = process.env) => {
    const safe = { ...buildSafeHandoffEnv(baseEnv, { platform }) };
    for (const key of Object.keys(safe)) {
      if (key.toUpperCase() === HM_TROUBLESHOOT_SESSION_TOKEN_ENV) delete safe[key];
    }
    return {
      ...safe,
      ...splitPaneEnv,
    };
  };

  return {
    session,
    sessionError,
    allowWrite,
    effectivePrompt,
    splitPaneEnv,
    buildArgs,
    buildFullscreenEnv,
    buildSplitEnv,
  };
}

async function resolveFixRecheckStatus(event, session, { runTargetedRecheck, refreshDoctor }) {
  // Without a Doctor target (e.g. run-modal/text-modal command failure), Doctor cannot verify resolution.
  if (!event?.ruleId && !event?.harness) {
    if (typeof refreshDoctor === 'function') {
      try { await refreshDoctor(); } catch { /* Best-effort TUI refresh. */ }
    }
    return { verifiedStatus: 'unverified', remainingCount: null };
  }
  // If the MCP server checked an explicit cwd that differs from the TUI's workspace,
  // never overwrite it using the TUI's process.cwd(); report unverified unless runTargetedRecheck handles it.
  if (event?.explicitCwdUsed === true && typeof runTargetedRecheck !== 'function') {
    if (typeof refreshDoctor === 'function') {
      try { await refreshDoctor(); } catch { /* Best-effort TUI refresh. */ }
    }
    return { verifiedStatus: 'unverified', remainingCount: null };
  }
  const filter = { kind: event.ruleId || null, harness: event.harness || null };
  let items = null;
  let diagObj = null;
  if (typeof runTargetedRecheck === 'function') {
    try {
      const res = await runTargetedRecheck(filter, session);
      diagObj = res && typeof res === 'object' && !Array.isArray(res) ? res : null;
      items = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : null;
    } catch {
      // Failed recheck must stay unverified rather than falling back to stale cached items.
      return { verifiedStatus: 'unverified', remainingCount: null };
    }
    if (typeof refreshDoctor === 'function') {
      try {
        await refreshDoctor();
      } catch {
        // Best-effort Doctor view refresh after targeted recheck.
      }
    }
  } else if (typeof refreshDoctor === 'function') {
    try {
      const refreshed = await refreshDoctor();
      diagObj = refreshed && typeof refreshed === 'object' && !Array.isArray(refreshed) ? refreshed : null;
      // Only trust diagnostics actually produced by this completed refresh, never stale cached state.
      items = Array.isArray(refreshed)
        ? refreshed
        : Array.isArray(refreshed?.items)
          ? refreshed.items
          : null;
    } catch {
      return { verifiedStatus: 'unverified', remainingCount: null };
    }
  } else {
    return { verifiedStatus: 'unverified', remainingCount: null };
  }

  if (items === null) {
    return { verifiedStatus: 'unverified', remainingCount: null };
  }
  const coverage = checkRecheckDetectorCoverage({
    kind: filter.kind,
    primaryKey: session?.primaryKey || null,
    triggerScope: 'host',
    targetCwd: process.cwd(),
    diagnostics: diagObj,
    detectors: diagObj?.detectors || null,
  });
  if (!coverage.covered) {
    return { verifiedStatus: 'unverified', remainingCount: null };
  }
  const matching = filterDoctorItemsForRecheck(items, filter);
  return {
    verifiedStatus: matching.length === 0 ? 'resolved' : 'still-detected',
    remainingCount: matching.length,
  };
}

async function dispatchReturnEvent(event, session, deps) {
  const { state, setNotice, render, refreshDoctor, runTargetedRecheck, configDir, homeDir, isExited, presentOrQueueModal } = deps;
  if (isExited() || !event || typeof event !== 'object') return false;
  if (event.type === 'recheck') {
    const safeKind = event.kind ? sanitizeSessionText(event.kind, { homeDir, maxLen: 60, singleLine: true }) : null;
    let refreshed = null;
    let refreshFailed = false;
    if (typeof refreshDoctor === 'function') {
      try {
        refreshed = await refreshDoctor();
      } catch {
        refreshFailed = true;
      }
    }
    if (isExited()) return false;
    if (refreshFailed) {
      setNotice('warn', `Agent recheck${safeKind ? ` (${safeKind})` : ''}: Doctor refresh failed (unverified)`);
      render();
      return true;
    }
    if (event.explicitCwdUsed === true) {
      setNotice('info', `Agent recheck${safeKind ? ` (${safeKind})` : ''} for explicit workspace — Doctor refreshed`);
      render();
      return true;
    }
    const diagObj = refreshed && typeof refreshed === 'object' && !Array.isArray(refreshed) ? refreshed : null;
    const freshItems = Array.isArray(refreshed)
      ? refreshed
      : Array.isArray(refreshed?.items)
        ? refreshed.items
        : null;
    if (freshItems !== null) {
      const coverage = checkRecheckDetectorCoverage({
        kind: event.kind || null,
        primaryKey: session?.primaryKey || null,
        triggerScope: 'host',
        targetCwd: process.cwd(),
        diagnostics: diagObj,
        detectors: diagObj?.detectors || null,
      });
      if (!coverage.covered) {
        setNotice('warn', `Agent recheck${safeKind ? ` (${safeKind})` : ''}: detector did not run (unverified) — Doctor refreshed`);
      } else {
        const matching = filterDoctorItemsForRecheck(freshItems, { kind: event.kind || null, harness: event.harness || null });
        if (matching.length === 0) {
          setNotice('ok', `Agent recheck: ${safeKind || 'Doctor finding'} resolved — Doctor refreshed`);
        } else {
          setNotice('info', `Agent recheck: ${matching.length} matching ${safeKind ? `${safeKind} ` : ''}finding(s) remaining — Doctor refreshed`);
        }
      }
    } else {
      setNotice('info', 'Agent triggered Doctor recheck — refreshing diagnostics (unverified)');
    }
    render();
    return true;
  }
  if (event.type === 'bug-draft') {
    const bugOpts = { contextKind: 'troubleshoot-bug', troubleshootEvent: event, titleOverride: event.title, includeDiagnostics: false };
    const status = presentOrQueueModal('bug-draft', bugOpts, event, 'Agent drafted a redacted bug report — close the current modal to review it');
    return status !== 'exited';
  }
  if (event.type === 'fix-report') {
    const { verifiedStatus, remainingCount } = await resolveFixRecheckStatus(event, session, { runTargetedRecheck, refreshDoctor });
    if (isExited()) return false;
    const enriched = { ...event, verifiedStatus, remainingCount };
    const logRes = appendFieldFixRecord(
      { ...enriched, appVersion: state?.appVersion, platform: process.platform, arch: process.arch },
      { configDir, homeDir }
    );
    const statusLabel = verifiedStatus === 'resolved' ? 'Resolved' : verifiedStatus === 'still-detected' ? 'Still detected' : 'Unverified';
    const bugOpts = { contextKind: 'troubleshoot-fix', troubleshootEvent: enriched, includeDiagnostics: false };
    const logWarn = logRes?.ok === false ? ' (field-fixes.jsonl log skipped)' : '';
    const status = presentOrQueueModal(
      'fix-report', bugOpts, enriched,
      `Field Fix / Rule Improvement ready (${statusLabel})${logWarn} — close the current modal to review it`,
      { level: verifiedStatus === 'resolved' ? 'ok' : 'warn', text: `Field fix rechecked: ${statusLabel}${logWarn} — review before sharing` }
    );
    return status !== 'exited';
  }
  return false;
}

const MAX_WATCHED_SESSIONS = 8;

function pruneExpiredWatchedSessions(watchedSessions, currentDir, now) {
  if (watchedSessions.size < MAX_WATCHED_SESSIONS) return;
  for (const [dir, entry] of watchedSessions.entries()) {
    if (dir === currentDir) continue;
    const v = verifyTroubleshootSession(dir, { now, token: entry?.token || null });
    if (!v.ok) watchedSessions.delete(dir);
  }
}

/**
 * Create the TUI troubleshooting return-loop controller:
 * - Polls `<sessionDir>/outbox/` every 1.5s while a mux split session is active.
 * - Drains `<sessionDir>/outbox/` synchronously when a full-screen agent exits and TUI resumes.
 * - Handles `recheck`, `bug-draft`, and `fix-report` without clobbering active user modals.
 *
 * @param {{
 *   state: Record<string, any>,
 *   setNotice: (level: string, text: string) => void,
 *   render: () => void,
 *   openBugReportModal: (bugOpts: Record<string, any>) => void,
 *   refreshDoctor?: () => Promise<any> | any,
 *   runTargetedRecheck?: (filter: { kind: string | null, harness: string | null }, session: any) => Promise<any[] | { items?: any[] } | null>,
 *   getTopActiveModal?: (state: Record<string, any>) => string | null,
 *   isExited?: () => boolean,
 *   pollIntervalMs?: number,
 *   configDir?: string,
 *   homeDir?: string,
 *   now?: () => number,
 * }} deps
 */
export function createTroubleshootReturnController(deps) {
  const {
    state,
    setNotice,
    render,
    openBugReportModal,
    refreshDoctor,
    runTargetedRecheck,
    configDir,
    homeDir,
  } = deps;
  const getTopModal = typeof deps.getTopActiveModal === 'function' ? deps.getTopActiveModal : defaultGetTopActiveModal;
  const isExited = typeof deps.isExited === 'function' ? deps.isExited : () => false;
  const getNow = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const pollIntervalMs =
    Number.isFinite(deps.pollIntervalMs) && Number(deps.pollIntervalMs) >= 20
      ? Math.floor(Number(deps.pollIntervalMs))
      : TROUBLESHOOT_OUTBOX_POLL_MS;

  /** @type {Map<string, any>} */
  const watchedSessions = new Map();
  /** @type {ReturnType<typeof setInterval> | null} */
  let pollTimer = null;
  /** @type {Promise<any>} */
  let drainChain = Promise.resolve();
  let pollInFlight = false;
  let modalOpenedInDrain = false;
  /** @type {Array<{ kind: 'bug-draft' | 'fix-report', bugOpts: Record<string, any>, event: Record<string, any> }>} */
  const pendingDrafts = [];

  function syncPendingState() {
    if (state && typeof state === 'object') {
      state.pendingTroubleshootDraft = pendingDrafts.length > 0 ? pendingDrafts[0].bugOpts : null;
      state.pendingTroubleshootDraftCount = pendingDrafts.length;
    }
  }

  function presentOrQueueModal(kind, bugOpts, event, noticeWhenQueued, noticeWhenOpened = null) {
    if (isExited()) return 'exited';
    if (getTopModal(state) || modalOpenedInDrain) {
      pendingDrafts.push({ kind, bugOpts, event });
      syncPendingState();
      setNotice('info', noticeWhenQueued);
      render();
      return 'queued';
    }
    openBugReportModal(bugOpts);
    modalOpenedInDrain = true;
    if (noticeWhenOpened) {
      setNotice(noticeWhenOpened.level, noticeWhenOpened.text);
    }
    render();
    return 'opened';
  }

  const handleEvent = (event, session) =>
    dispatchReturnEvent(event, session, {
      state, setNotice, render, refreshDoctor, runTargetedRecheck, configDir, homeDir, isExited, presentOrQueueModal,
    });

  async function runDrainPass(session = null) {
    const targets = session?.sessionDir ? [session] : [...watchedSessions.values()];
    if (isExited() || targets.length === 0) {
      return { ok: false, drainedCount: 0, events: [], rejected: [] };
    }
    modalOpenedInDrain = false;
    const processedEvents = [];
    const allRejected = [];
    let anyOk = false;
    let lastCode = null;
    try {
      for (const target of targets) {
        if (isExited() || !target?.sessionDir) break;
        const res = drainTroubleshootOutbox(target.sessionDir, {
          token: target.token || null,
          homeDir,
          now: getNow(),
          autoAck: false,
        });
        if (!res.ok) {
          lastCode = res.code || null;
          if (res.code === 'SESSION_EXPIRED' || res.code === 'ENOENT') {
            watchedSessions.delete(target.sessionDir);
          }
          continue;
        }
        anyOk = true;
        if (Array.isArray(res.rejected)) allRejected.push(...res.rejected);
        for (const entry of res.entries || []) {
          if (isExited()) break;
          try {
            const handled = await handleEvent(entry.event, target);
            if (!handled || isExited()) break;
            ackTroubleshootOutboxFile(entry.filePath, {
              sessionDir: entry.sessionDir,
              fileName: entry.fileName,
              expectedStat: entry.stat,
              expectedEventId: entry.eventId,
            });
            processedEvents.push(entry.event);
          } catch (err) {
            if (!isExited()) {
              setNotice('warn', `Failed to process troubleshooting event: ${err?.message || 'handler error'}`);
              render();
            }
            // Stop processing this session's remaining batch so delivery preserves insertion order on retry.
            break;
          }
        }
      }
      if (watchedSessions.size === 0 && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (!isExited() && pendingDrafts.length > 0 && !getTopModal(state) && !modalOpenedInDrain) {
        openNextPendingDraft();
      }
      return {
        ok: anyOk,
        drainedCount: processedEvents.length,
        events: processedEvents,
        rejected: allRejected,
        ...(lastCode ? { code: lastCode } : {}),
      };
    } finally {
      modalOpenedInDrain = false;
    }
  }

  /**
   * Drain queued outbox events for `session`, queuing explicit calls behind any active drain so a
   * fullscreen resume drain is never dropped during an overlapping split-session refresh.
   *
   * @param {{ sessionDir: string, token?: string | null } | null | undefined} [session]
   */
  function drainNow(session = null) {
    const isImplicitPoll = !session?.sessionDir;
    if (isImplicitPoll && pollInFlight) {
      return Promise.resolve({ ok: false, drainedCount: 0, events: [], rejected: [] });
    }
    if (isImplicitPoll) pollInFlight = true;
    const run = drainChain.then(() => runDrainPass(session));
    drainChain = run
      .catch(() => {})
      .finally(() => {
        if (isImplicitPoll) pollInFlight = false;
      });
    return run;
  }

  function stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    watchedSessions.clear();
  }

  function watchSplitSession(session) {
    if (!session?.sessionDir || isExited()) return;
    pruneExpiredWatchedSessions(watchedSessions, session.sessionDir, getNow());
    watchedSessions.set(session.sessionDir, session);
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        if (isExited()) {
          stop();
          return;
        }
        void drainNow(null).catch(() => {
          // Never allow background outbox polling errors to surface as unhandled rejections.
        });
      }, pollIntervalMs);
      pollTimer.unref?.();
    }
  }

  function openNextPendingDraft() {
    if (isExited() || pendingDrafts.length === 0 || getTopModal(state)) return false;
    const next = pendingDrafts[0];
    if (!next) return false;
    openBugReportModal(next.bugOpts);
    pendingDrafts.shift();
    syncPendingState();
    render();
    return true;
  }

  return {
    watchSplitSession,
    drainNow,
    stop,
    openNextPendingDraft,
    getPendingCount: () => pendingDrafts.length,
    getWatchedSession: () => [...watchedSessions.values()].at(-1) || null,
    getWatchedCount: () => watchedSessions.size,
  };
}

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
  buildSandboxClipboardBundle,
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
  const ctxCacheDir = typeof ctxInput.cacheDir === 'string' && ctxInput.cacheDir.trim()
    ? path.resolve(ctxInput.cacheDir.trim())
    : null;
  const hasExplicitEnv = env !== process.env;
  const hasEnvCacheDir = typeof env?.HM_CACHE_DIR === 'string' && env.HM_CACHE_DIR.trim().length > 0;
  const effectiveCacheDir = ctxCacheDir || path.resolve(getCacheDir({ env }));
  let session = null;
  let sessionError = null;
  try {
    session = createSession({
      ...ctxInput,
      originCwd: ctxInput.originCwd ?? process.cwd(),
      ...((ctxCacheDir || hasEnvCacheDir || hasExplicitEnv) && !ctxInput.baseDir ? { cacheDir: effectiveCacheDir } : {}),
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

  const clipboardBundle =
    session && agent?.usesClipboardOnly
      ? buildSandboxClipboardBundle(bundle, {
          allowWrite,
          trigger: session.trigger,
          triggerScope: session.triggerScope,
          originCwd: session.redactCwd || session.originCwd || null,
          homeDir: ctxInput.homeDir,
        })
      : bundle;

  const buildArgs = (muxBackend = null) =>
    typeof agent?.argsBuilder === 'function'
      ? agent.argsBuilder(effectivePrompt, { session, muxBackend, platform })
      : [];

  const splitPaneEnv = session
    ? {
        [HM_TROUBLESHOOT_SESSION_ACTIVE_ENV]: '1',
        [HM_TROUBLESHOOT_SESSION_DIR_ENV]: session.sessionDir,
        ...(effectiveCacheDir ? { HM_CACHE_DIR: effectiveCacheDir } : {}),
      }
    : {};

  const stripEnvKeysCI = (envObj, upperKeys) => {
    const out = { ...envObj };
    for (const key of Object.keys(out)) {
      if (upperKeys.has(key.toUpperCase())) delete out[key];
    }
    return out;
  };

  const buildFullscreenEnv = (baseEnv = process.env) => {
    const safe = buildSafeHandoffEnv(baseEnv, { platform });
    if (!session) return safe;
    const cleaned = effectiveCacheDir ? stripEnvKeysCI(safe, new Set(['HM_CACHE_DIR'])) : safe;
    return {
      ...cleaned,
      [HM_TROUBLESHOOT_SESSION_ACTIVE_ENV]: '1',
      [HM_TROUBLESHOOT_SESSION_DIR_ENV]: session.sessionDir,
      [HM_TROUBLESHOOT_SESSION_TOKEN_ENV]: session.token,
      ...(effectiveCacheDir ? { HM_CACHE_DIR: effectiveCacheDir } : {}),
    };
  };

  // Never include session tokens (even inherited ones) in mux split env/argv/shell scrollback;
  // pass only non-secret session markers and the effective cache root.
  const buildSplitEnv = (baseEnv = process.env) => {
    const stripKeys = new Set([HM_TROUBLESHOOT_SESSION_TOKEN_ENV]);
    if (effectiveCacheDir) stripKeys.add('HM_CACHE_DIR');
    const safe = stripEnvKeysCI(buildSafeHandoffEnv(baseEnv, { platform }), stripKeys);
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
    clipboardBundle,
    splitPaneEnv,
    buildArgs,
    buildFullscreenEnv,
    buildSplitEnv,
  };
}

function resolveCoverageScope(session, diagObj) {
  const triggerScope = session?.triggerScope === 'workspace' ? 'workspace' : 'host';
  if (diagObj && Object.prototype.hasOwnProperty.call(diagObj, 'targetCwd')) {
    return { triggerScope, targetCwd: diagObj.targetCwd ?? null };
  }
  return {
    triggerScope,
    targetCwd: triggerScope === 'workspace' ? (session?.originCwd ?? null) : null,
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
  const filter = {
    kind: event.ruleId || null,
    harness: event.harness || null,
    explicitCwdUsed: event?.explicitCwdUsed === true,
  };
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
    if (typeof refreshDoctor === 'function' && diagObj?.alreadyRefreshedTui !== true) {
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
  const { triggerScope, targetCwd } = resolveCoverageScope(session, diagObj);
  const coverage = checkRecheckDetectorCoverage({
    kind: filter.kind,
    harness: filter.harness,
    primaryKey: session?.primaryKey || null,
    triggerScope,
    targetCwd,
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
    const hasTarget = Boolean(event.kind || event.harness);
    if (!hasTarget) {
      let targetlessFailed = false;
      if (typeof refreshDoctor === 'function') {
        try {
          await refreshDoctor();
        } catch {
          targetlessFailed = true;
        }
      }
      if (isExited()) return false;
      if (targetlessFailed) {
        setNotice('warn', 'Agent triggered Doctor recheck — Doctor refresh failed (unverified)');
      } else {
        setNotice('info', 'Agent triggered Doctor recheck — Doctor refreshed (unverified: no target finding)');
      }
      render();
      return true;
    }
    let refreshed = null;
    let refreshFailed = false;
    if (event.explicitCwdUsed === true) {
      if (typeof refreshDoctor === 'function') {
        try {
          await refreshDoctor();
        } catch {
          refreshFailed = true;
        }
      }
      if (isExited()) return false;
      if (refreshFailed) {
        setNotice('warn', `Agent recheck${safeKind ? ` (${safeKind})` : ''}: Doctor refresh failed (unverified)`);
      } else {
        setNotice('info', `Agent recheck${safeKind ? ` (${safeKind})` : ''} for explicit workspace — Doctor refreshed`);
      }
      render();
      return true;
    }
    if (typeof runTargetedRecheck === 'function') {
      try {
        refreshed = await runTargetedRecheck(
          { kind: event.kind || null, harness: event.harness || null, explicitCwdUsed: false },
          session
        );
      } catch {
        refreshFailed = true;
      }
      if (isExited()) return false;
      if (!refreshFailed && typeof refreshDoctor === 'function' && refreshed?.alreadyRefreshedTui !== true) {
        try {
          await refreshDoctor();
        } catch {
          // Best-effort full Doctor display refresh after scoped verification.
        }
      }
    } else if (typeof refreshDoctor === 'function') {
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
    const diagObj = refreshed && typeof refreshed === 'object' && !Array.isArray(refreshed) ? refreshed : null;
    const freshItems = Array.isArray(refreshed)
      ? refreshed
      : Array.isArray(refreshed?.items)
        ? refreshed.items
        : null;
    if (freshItems !== null) {
      const { triggerScope, targetCwd } = resolveCoverageScope(session, diagObj);
      const coverage = checkRecheckDetectorCoverage({
        kind: event.kind || null,
        harness: event.harness || null,
        primaryKey: session?.primaryKey || null,
        triggerScope,
        targetCwd,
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
    const status = await presentOrQueueModal('bug-draft', bugOpts, event, 'Agent drafted a redacted bug report — close the current modal to review it');
    return status !== 'exited' && status !== 'failed';
  }
  if (event.type === 'fix-report') {
    const { verifiedStatus, remainingCount } = await resolveFixRecheckStatus(event, session, { runTargetedRecheck, refreshDoctor });
    if (isExited()) return false;
    const enriched = { ...event, verifiedStatus, remainingCount };
    const logRes = appendFieldFixRecord(
      { ...enriched, appVersion: state?.appVersion, platform: process.platform, arch: process.arch },
      { configDir, homeDir, originCwd: session?.redactCwd || session?.originCwd || null }
    );
    const statusLabel = verifiedStatus === 'resolved' ? 'Resolved' : verifiedStatus === 'still-detected' ? 'Still detected' : 'Unverified';
    const bugOpts = { contextKind: 'troubleshoot-fix', troubleshootEvent: enriched, includeDiagnostics: false };
    const logWarn = logRes?.ok === false ? ' (field-fixes.jsonl log skipped)' : '';
    const status = await presentOrQueueModal(
      'fix-report', bugOpts, enriched,
      `Field Fix / Rule Improvement ready (${statusLabel})${logWarn} — close the current modal to review it`,
      { level: verifiedStatus === 'resolved' ? 'ok' : 'warn', text: `Field fix rechecked: ${statusLabel}${logWarn} — review before sharing` }
    );
    return status !== 'exited' && status !== 'failed';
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

async function drainTargetSessions(targets, ctx) {
  const { watchedSessions, retryOnlySessions, homeDir, getNow, isExited, handleEvent, setNotice, render } = ctx;
  const processedEvents = [];
  const allRejected = [];
  const needsRetryTargets = [];
  let anyOk = false;
  let lastCode = null;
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
        retryOnlySessions.delete(target.sessionDir);
      }
      continue;
    }
    anyOk = true;
    if (Array.isArray(res.rejected)) allRejected.push(...res.rejected);
    let targetInterrupted = false;
    for (const entry of res.entries || []) {
      if (isExited()) break;
      try {
        const handled = await handleEvent(entry.event, target);
        if (!handled || isExited()) {
          if (!isExited()) targetInterrupted = true;
          break;
        }
        const acked = ackTroubleshootOutboxFile(entry.filePath, {
          sessionDir: entry.sessionDir,
          fileName: entry.fileName,
          expectedStat: entry.stat,
          expectedEventId: entry.eventId,
        });
        if (!acked) {
          targetInterrupted = true;
          if (!isExited()) {
            setNotice('warn', 'Failed to acknowledge troubleshooting outbox event — pausing batch for retry');
            render();
          }
          break;
        }
        processedEvents.push(entry.event);
      } catch (err) {
        targetInterrupted = true;
        if (!isExited()) {
          setNotice('warn', `Failed to process troubleshooting event: ${err?.message || 'handler error'}`);
          render();
        }
        // Stop processing this session's remaining batch so delivery preserves insertion order on retry.
        break;
      }
    }
    if (targetInterrupted && !isExited()) {
      needsRetryTargets.push(target);
    } else if (!targetInterrupted && retryOnlySessions.has(target.sessionDir)) {
      watchedSessions.delete(target.sessionDir);
      retryOnlySessions.delete(target.sessionDir);
    }
  }
  return { anyOk, processedEvents, allRejected, lastCode, needsRetryTargets };
}

function openPendingDraftEntry(ctx) {
  const { pendingDrafts, openBugReportModal, isExited, syncPendingState, setNotice, render, setInFlight } = ctx;
  const next = pendingDrafts[0];
  if (!next) return false;
  setInFlight(true);
  const finishSuccess = () => {
    if (pendingDrafts[0] === next) {
      pendingDrafts.shift();
      syncPendingState();
    }
    if (!isExited()) render();
  };
  const finishFailure = (err) => {
    if (!isExited()) {
      setNotice('warn', `Failed to open queued troubleshooting draft: ${err?.message || 'modal unavailable'}`);
      render();
    }
  };
  try {
    const res = openBugReportModal(next.bugOpts);
    if (res && typeof res.then === 'function') {
      return Promise.resolve(res)
        .then((opened) => {
          setInFlight(false);
          if (isExited() || opened === false) {
            if (!isExited()) finishFailure(null);
            return false;
          }
          finishSuccess();
          return true;
        })
        .catch((err) => {
          setInFlight(false);
          finishFailure(err);
          return false;
        });
    }
    setInFlight(false);
    if (res === false) {
      finishFailure(null);
      return false;
    }
    finishSuccess();
    return true;
  } catch (err) {
    setInFlight(false);
    finishFailure(err);
    return false;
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
 *   openBugReportModal: (bugOpts: Record<string, any>) => any,
 *   refreshDoctor?: () => Promise<any> | any,
 *   runTargetedRecheck?: (filter: { kind: string | null, harness: string | null, explicitCwdUsed?: boolean }, session: any) => Promise<any[] | { items?: any[] } | null>,
 *   getTopActiveModal?: (state: Record<string, any>) => string | null,
 *   isExited?: () => boolean,
 *   pollIntervalMs?: number,
 *   configDir?: string,
 *   homeDir?: string,
 *   now?: () => number,
 * }} deps
 */
export function createTroubleshootReturnController(deps) {
  const { state, setNotice, render, openBugReportModal, refreshDoctor, runTargetedRecheck, configDir, homeDir } = deps;
  const getTopModal = typeof deps.getTopActiveModal === 'function' ? deps.getTopActiveModal : defaultGetTopActiveModal;
  const isExited = typeof deps.isExited === 'function' ? deps.isExited : () => false;
  const getNow = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const pollIntervalMs =
    Number.isFinite(deps.pollIntervalMs) && Number(deps.pollIntervalMs) >= 20
      ? Math.floor(Number(deps.pollIntervalMs))
      : TROUBLESHOOT_OUTBOX_POLL_MS;

  /** @type {Map<string, any>} */
  const watchedSessions = new Map();
  /** @type {Set<string>} */
  const retryOnlySessions = new Set();
  /** @type {ReturnType<typeof setInterval> | null} */
  let pollTimer = null;
  /** @type {Promise<any>} */
  let drainChain = Promise.resolve();
  let pollInFlight = false;
  let modalOpenedInDrain = false;
  let modalOpeningInFlight = false;
  /** @type {Array<{ kind: 'bug-draft' | 'fix-report', bugOpts: Record<string, any>, event: Record<string, any> }>} */
  const pendingDrafts = [];

  function syncPendingState() {
    if (state && typeof state === 'object') {
      state.pendingTroubleshootDraft = pendingDrafts.length > 0 ? pendingDrafts[0].bugOpts : null;
      state.pendingTroubleshootDraftCount = pendingDrafts.length;
    }
  }

  async function presentOrQueueModal(kind, bugOpts, event, noticeWhenQueued, noticeWhenOpened = null) {
    if (isExited()) return 'exited';
    if (getTopModal(state) || modalOpenedInDrain || modalOpeningInFlight) {
      pendingDrafts.push({ kind, bugOpts, event });
      syncPendingState();
      setNotice('info', noticeWhenQueued);
      render();
      return 'queued';
    }
    modalOpeningInFlight = true;
    try {
      const opened = await openBugReportModal(bugOpts);
      if (isExited()) return 'exited';
      if (opened === false) {
        setNotice('warn', 'Failed to open troubleshooting preview modal — will retry');
        render();
        return 'failed';
      }
      modalOpenedInDrain = true;
      if (noticeWhenOpened) setNotice(noticeWhenOpened.level, noticeWhenOpened.text);
      render();
      return 'opened';
    } finally {
      modalOpeningInFlight = false;
    }
  }

  const handleEvent = (event, session) =>
    dispatchReturnEvent(event, session, {
      state, setNotice, render, refreshDoctor, runTargetedRecheck, configDir, homeDir, isExited, presentOrQueueModal,
    });

  function openNextPendingDraft() {
    if (isExited() || pendingDrafts.length === 0 || getTopModal(state) || modalOpeningInFlight) return false;
    return openPendingDraftEntry({
      pendingDrafts, openBugReportModal, isExited, syncPendingState, setNotice, render,
      setInFlight: (v) => { modalOpeningInFlight = v; },
    });
  }

  async function runDrainPass(session = null) {
    const targets = session?.sessionDir ? [session] : [...watchedSessions.values()];
    if (isExited() || targets.length === 0) {
      return { ok: false, drainedCount: 0, events: [], rejected: [] };
    }
    modalOpenedInDrain = false;
    try {
      const { anyOk, processedEvents, allRejected, lastCode, needsRetryTargets } = await drainTargetSessions(targets, {
        watchedSessions, retryOnlySessions, homeDir, getNow, isExited, handleEvent, setNotice, render,
      });
      // Schedule automatic background retry when a one-shot fullscreen drain hit a transient modal/ack failure.
      for (const retryTarget of needsRetryTargets) {
        if (!watchedSessions.has(retryTarget.sessionDir)) {
          retryOnlySessions.add(retryTarget.sessionDir);
          watchSplitSession(retryTarget, { isRetryOnly: true });
        }
      }
      if (watchedSessions.size === 0 && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (!isExited() && pendingDrafts.length > 0 && !getTopModal(state) && !modalOpenedInDrain && !modalOpeningInFlight) {
        await openNextPendingDraft();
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
    retryOnlySessions.clear();
  }

  function watchSplitSession(session, { isRetryOnly = false } = {}) {
    if (!session?.sessionDir || isExited()) return;
    if (!isRetryOnly) retryOnlySessions.delete(session.sessionDir);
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

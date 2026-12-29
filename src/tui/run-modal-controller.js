import { normalizeModalVersion, appendLogModalLine, finalizeLogModalLines } from './modals.js';
import { getAppVersion } from '../app-version.js';
import { inferTuiActivity, recordTuiActivity } from './actions.js';
import { loadUpdaterModule } from './default-services.js';
import { stripAnsi } from '../ansi.js';
import { formatLogStatus } from '../bug-report-log.js';
import { redactErrorText } from '../error-journal.js';
import { redactSensitiveOutput } from '../redaction.js';

/** @param {Record<string, any>} result */
function modalExitCode(result) {
  if (Number.isInteger(result?.code)) return result.code;
  return Number.isInteger(result?.exitCode) ? result.exitCode : null;
}

/**
 * #1436: winget can return a signed Windows status with no stderr. The
 * streaming runner reserves -1 for launch failures. Don't copy stdout or argv.
 * @param {string} label
 * @param {Record<string, any> | null} result
 * @param {string} lastErrLine
 */
function updateFailure(label, result, lastErrLine) {
  const code = modalExitCode(result);
  const signal = typeof result?.signal === 'string' && /^SIG[A-Z0-9]{1,16}$/.test(result.signal) ? result.signal : null;
  const exitCode = signal || code === -1 || code === 0 ? null : code;
  const status = formatLogStatus({ ok: false, cancelled: false, exitCode, signal });
  const reason = [result?.error?.message, result?.error, lastErrLine, result?.failureReason]
    .find(value => typeof value === 'string' && value.trim());
  // The secret redactor needs the original ANSI boundaries to recognize adjacent tokens.
  const detail = reason ? redactErrorText(redactSensitiveOutput(reason)) : '';
  return { exitCode, error: `${label} ${status}${detail ? `: ${detail}` : ''}` };
}

function buildModalActivityPayload(activity, actionLabel, startedAt, outcome, err, lastErrLine, result) {
  const backupId = result?.backupId || result?.backupSnapshotId || result?.preRestoreSnapshotId;
  const resolvedBackupId =
    typeof backupId === 'string' && backupId.trim()
      ? backupId.trim()
      : typeof activity.backupId === 'string' && activity.backupId.trim()
        ? activity.backupId.trim()
        : null;
  const entry = {
    ...activity,
    outcome,
    durationMs: Date.now() - startedAt,
    summary: actionLabel,
    ...(resolvedBackupId ? { backupId: resolvedBackupId } : {}),
  };
  if (err) return { ...entry, error: err?.message || String(err) };
  if (outcome !== 'failed') return entry;
  if (activity.action === 'update') return { ...entry, ...updateFailure(actionLabel, result, lastErrLine) };
  return lastErrLine ? { ...entry, error: lastErrLine } : entry;
}

export class RunModalController {
  /** @param {import('./session.js').TuiSession} session */
  constructor(session) {
    this.session = session;
  }

  probeModalAfterVersion = async (target, signal) => {
    const { state } = this.session;
    const { scanHostHarnesses, scanInstalledUtilitiesAsync, scanWslDistro } = this.session.services;
    if (!target || signal?.aborted) return null;
    if (target.kind === 'self') {
      return normalizeModalVersion(getAppVersion());
    }
    if (target.kind === 'harness') {
      const scanRes = await scanHostHarnesses({ signal });
      if (signal?.aborted) return null;
      const list = Array.isArray(scanRes?.harnesses) ? scanRes.harnesses : [];
      const match =
        list.find((h) => h && target.id && h.id === target.id) ||
        list.find((h) => h && target.name && h.name === target.name) ||
        null;
      if (match?.fromVersionCache) return null;
      return normalizeModalVersion(match?.installedVersion || match?.version);
    }
    if (target.kind === 'utility') {
      const list = await scanInstalledUtilitiesAsync({
        registry: state.latestRemoteRegistry,
        installedHarnesses: state.harnesses,
        probeVersions: true,
        signal,
      });
      if (signal?.aborted) return null;
      const arr = Array.isArray(list) ? list : [];
      const match =
        arr.find((u) => u && target.id && u.id === target.id) ||
        arr.find((u) => u && target.name && u.name === target.name) ||
        null;
      return normalizeModalVersion(match?.version || match?.installedVersion);
    }
    if (target.kind === 'wsl' && target.distro) {
      const scanRes = await scanWslDistro(target.distro, { signal });
      if (signal?.aborted) return null;
      const list = Array.isArray(scanRes?.harnesses) ? scanRes.harnesses : [];
      const match =
        list.find((h) => h && target.id && h.id === target.id) ||
        list.find((h) => h && target.name && h.name === target.name) ||
        null;
      if (match?.fromVersionCache) return null;
      return normalizeModalVersion(match?.installedVersion || match?.version);
    }
    return null;
  };

  runInModal = async (title, fn, modalOpts = {}) => {
    const { state, inventory, screen, lifecycle } = this.session;
    const controller = new AbortController();
    const now = Date.now();
    const actionLabel = modalOpts.actionLabel || title;
    const beforeVersion = normalizeModalVersion(modalOpts.beforeVersion);
    const modal = {
      title,
      actionLabel,
      commandLabel: modalOpts.commandLabel || null,
      lines: [],
      running: true,
      done: false,
      ok: false,
      cancelled: false,
      exitCode: null,
      signal: null,
      elapsedMs: null,
      beforeVersion,
      afterVersion: null,
      allowRestart: Boolean(modalOpts.allowRestart),
      blockedInstallScripts: [],
      allowScriptsPrefix:
        typeof modalOpts.allowScriptsPrefix === 'string' && modalOpts.allowScriptsPrefix.trim()
          ? modalOpts.allowScriptsPrefix.trim()
          : null,
      allowScriptsRemediation: null,
      allowScriptsGroups: [],
      startedAt: now,
      lastOutputAt: now,
      finalElapsed: null,
      follow: true,
      scrollOffset: 0,
      controller,
      _streamLiveIdx: { stdout: -1, stderr: -1 },
      _hasCommandOutput: false,
      _probeController: null,
      _noticeEmitted: false,
      // What the command touched (#266): closing the modal re-probes only this, not every tool.
      refreshTarget: modalOpts.refreshTarget || modalOpts.versionTarget || null,
      onClose: typeof modalOpts.onClose === 'function' ? modalOpts.onClose : null,
      // Esc cancels while running (x always does). Opt-in: an update must not stop on a stray Esc.
      escCancels: Boolean(modalOpts.escCancels),
    };
    state.modal = modal;
    // Every command modal can change the host (install, update, repair, dedupe, clean, fix): invalidate the
    // affected inventory cache entries BEFORE the command runs. `modalOpts.invalidates` narrows the target;
    // `false` opts a read-only command out.
    const pendingInvalidation = modalOpts.invalidates !== false ? inventory.invalidateInventory(modalOpts.invalidates || { buckets: ['harnesses', 'utilities', 'desktopApps'] }, { signal: controller.signal }) : null;
    screen.render();

    // Persist one redacted activity record per mutating Log Modal run (#255), even if the modal was dismissed early.
    const activity = modalOpts.activity === null ? null : modalOpts.activity || inferTuiActivity(actionLabel);
    // The last stderr line explains a failure that returns no error object (#675).
    let lastErrLine = '';
    let batchError = '';
    const logModalActivity = (outcome, err = null, result = null) => {
      if (!activity) return;
      recordTuiActivity(
        buildModalActivityPayload(activity, actionLabel, now, outcome, err, lastErrLine || batchError, result),
        { config: state.config }
      );
    };

    const onLine = (line, isErr, meta = {}) => {
      if (meta?.previousItemFailed && lastErrLine) batchError = lastErrLine;
      if (typeof meta?.previousItemFailed === 'boolean' || meta?.isRetryStart) lastErrLine = '';
      else if (isErr && meta?.stream !== 'meta' && typeof line === 'string' && line.trim()) lastErrLine = line.trim();
      if (state.modal !== modal) return;
      appendLogModalLine(modal, line, isErr, meta);
      // Meta lines (command echo, cancel notices) paint at once; command output coalesces.
      if (meta?.stream === 'meta') screen.render({ reuseDerived: true });
      else screen.streamRepaint.request();
    };

    try {
      if (pendingInvalidation) await pendingInvalidation;
      const [res, updaterMod] = controller.signal.aborted ? [{ ok: false, cancelled: true }, null] : await Promise.all([fn(onLine, controller.signal), loadUpdaterModule()]);
      // Success wins: pressing cancel after the command already finished must not relabel a completed run.
      logModalActivity(
        res?.ok ? 'ok' : res?.cancelled || controller.signal.aborted ? 'cancelled' : 'failed',
        null,
        res
      );
      if (state.modal !== modal) return;
      const elapsedMs = Math.max(0, Date.now() - modal.startedAt);
      modal.running = false;
      modal.done = true;
      modal.cancelled = Boolean(res?.cancelled || (!res?.ok && controller.signal.aborted));
      modal.ok = Boolean(res?.ok) && !modal.cancelled;
      modal.signal = res?.signal || null;
      modal.doctorFixFailures = Array.isArray(res?.doctorFixFailures) ? res.doctorFixFailures : null;
      modal.doctorFixBatchSummary = res?.doctorFixBatchSummary || null;
      const rawExitCode = modalExitCode(res);
      modal.exitCode = rawExitCode !== null && rawExitCode >= 0 ? rawExitCode : null;
      modal.elapsedMs = elapsedMs;
      modal.finalElapsed = (elapsedMs / 1000).toFixed(1);
      const directAfter = normalizeModalVersion(res?.afterVersion ?? res?.afterVer ?? modalOpts.afterVersion);
      if (directAfter) {
        modal.afterVersion = directAfter;
      }
      const rawBlocked = Array.isArray(res?.blockedInstallScripts)
        ? res.blockedInstallScripts
        : modal.ok && res?.blockedInstallScripts === undefined
          ? updaterMod.parseNpmBlockedInstallScripts(modal.lines.map((l) => stripAnsi(String(l ?? ''))).join('\n'))
          : [];
      modal.blockedInstallScripts = rawBlocked;
      modal.blockedUpdate = res?.failureReason === 'npm-scripts-blocked';
      if (rawBlocked.length > 0) {
        const prefixFromRes =
          typeof res?.allowScriptsRemediation?.prefixDir === 'string' && res.allowScriptsRemediation.prefixDir.trim()
            ? res.allowScriptsRemediation.prefixDir.trim()
            : null;
        modal.allowScriptsPrefix = prefixFromRes || modal.allowScriptsPrefix || null;
        modal.allowScriptsRemediation =
          res?.allowScriptsRemediation ||
          updaterMod.buildNpmAllowScriptsRemediation(rawBlocked, modal.allowScriptsPrefix);
        if (modal.allowScriptsRemediation?.withheldReason) {
          appendLogModalLine(modal, modal.allowScriptsRemediation.withheldReason, true, {
            replace: false,
            stream: 'meta',
            final: true,
          });
        }
        if (Array.isArray(res?.allowScriptsGroups) && res.allowScriptsGroups.length > 0) {
          modal.allowScriptsGroups = res.allowScriptsGroups;
        } else if (modal.allowScriptsRemediation?.canRunInPrefix && modal.allowScriptsRemediation.pkgNames.length > 0) {
          modal.allowScriptsGroups = [
            {
              ...modal.allowScriptsRemediation,
              entries: rawBlocked,
            },
          ];
        }
      }
      finalizeLogModalLines(modal);
    } catch (err) {
      logModalActivity(controller.signal.aborted ? 'cancelled' : 'failed', err);
      if (state.modal === modal) {
        appendLogModalLine(modal, `Error: ${err?.message || err}`, true, {
          replace: false,
          stream: 'meta',
          final: true,
        });
        const elapsedMs = Math.max(0, Date.now() - modal.startedAt);
        modal.running = false;
        modal.done = true;
        modal.cancelled = Boolean(controller.signal.aborted);
        modal.ok = false;
        modal.signal = null;
        modal.exitCode = null;
        modal.elapsedMs = elapsedMs;
        modal.finalElapsed = (elapsedMs / 1000).toFixed(1);
        finalizeLogModalLines(modal);
      }
    }
    // Finish paints at once: this render also satisfies any pending coalesced repaint.
    screen.streamRepaint.cancel();
    screen.render();

    if (
      !lifecycle.exited &&
      state.modal === modal &&
      modal.ok &&
      !modal.cancelled &&
      !modal.afterVersion &&
      (typeof modalOpts.probeAfterVersion === 'function' || modalOpts.versionTarget)
    ) {
      const probeCtrl = new AbortController();
      modal._probeController = probeCtrl;
      const probeFn =
        typeof modalOpts.probeAfterVersion === 'function'
          ? () => modalOpts.probeAfterVersion(probeCtrl.signal)
          : () => this.probeModalAfterVersion(modalOpts.versionTarget, probeCtrl.signal);
      Promise.resolve()
        .then(probeFn)
        .then((probed) => {
          if (lifecycle.exited || probeCtrl.signal.aborted || state.modal !== modal) return;
          const nextVer = normalizeModalVersion(probed);
          if (nextVer) {
            modal.afterVersion = nextVer;
            screen.render();
          }
        })
        .catch(() => {})
        .finally(() => {
          if (modal._probeController === probeCtrl) {
            modal._probeController = null;
          }
        });
    }
  };
}

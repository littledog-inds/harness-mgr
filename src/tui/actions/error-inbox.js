// TUI actions for the Recorded Errors tab (#675): open, upload all new errors in one batch, refresh linked
// GitHub issue status, dismiss one error. Every action reports into the tab's status row and never throws.
import { isOfflineMode } from '../../net.js';
import { checkGhCliAvailabilityAsync } from '../../bug-report.js';
import { patchErrorEntries } from '../../error-journal.js';
import { refreshErrorStatuses, uploadErrorBatch } from '../../error-upload.js';
import { createErrorInboxState, loadErrorInbox } from '../error-inbox.js';

/**
 * @param {{ state: Record<string, any>, render: () => void, setNotice?: (level: string, text: string) => void, authorize?: (operation: string) => boolean, deps?: Record<string, any> }} ctx
 *   `authorize` is the remote mutation gate: it refuses each action that came from remote input unless mutations are allowed.
 */
export function createErrorInboxActions({ state, render, setNotice, authorize, deps = {} }) {
  const journalOpts = () => (deps.configDir ? { configDir: deps.configDir } : {});
  const setStatus = (inbox, kind, message) => {
    inbox.statusKind = kind;
    inbox.statusMessage = message;
  };
  const allowed = (inbox, operation) => {
    if (typeof authorize !== 'function' || authorize(operation)) return true;
    setStatus(inbox, 'error', `Refused: remote input cannot ${operation}.`);
    render();
    return false;
  };
  const reload = (bm) => {
    const fresh = loadErrorInbox(journalOpts());
    const inbox = bm.errorInbox;
    inbox.entries = fresh.entries;
    inbox.unfiled = fresh.unfiled;
    inbox.selected = Math.max(0, Math.min(inbox.selected || 0, fresh.entries.length - 1));
    state.errorInboxUnfiled = fresh.unfiled;
  };
  const isLive = (bm) => state.bugReportModal === bm && bm.view === 'errors';

  /** Switch the bug-report modal to the Recorded Errors tab. */
  function openRecordedErrors(bm) {
    if (!bm) return;
    bm.errorInbox = createErrorInboxState(journalOpts());
    bm.view = 'errors';
    state.errorInboxUnfiled = bm.errorInbox.unfiled;
    render();
  }

  /**
   * @feature network
   * @boundary Files every new recorded error as a GitHub issue through gh (shell: false) after the user pressed U twice, linking issues that already exist for the fingerprint.
   */
  async function uploadRecordedErrors(bm) {
    const inbox = bm?.errorInbox;
    if (!inbox || inbox.busy) return;
    if (!allowed(inbox, 'create a GitHub issue')) return;
    // Upload only what the user saw when confirming; reload so anything another hm process filed since is skipped.
    const shown = new Set(inbox.entries.filter((e) => e.state === 'new').map((e) => e.fingerprint));
    reload(bm);
    const pending = inbox.entries.filter((e) => e.state === 'new' && shown.has(e.fingerprint));
    if (pending.length === 0) {
      setStatus(inbox, 'info', 'No new errors to upload.');
      render();
      return;
    }
    if (state.config?.bugReportEnabled === false) {
      setStatus(inbox, 'warn', 'Issue filing is OFF in Preferences ([P] > bug reports).');
      render();
      return;
    }
    if (isOfflineMode({ env: deps.env || process.env })) {
      setStatus(inbox, 'warn', 'Offline mode is active; nothing was sent.');
      render();
      return;
    }
    inbox.busy = 'upload';
    setStatus(inbox, 'info', `Filing ${pending.length} GitHub issue(s)...`);
    render();
    try {
      const checkGh = typeof deps.checkGh === 'function' ? deps.checkGh : checkGhCliAvailabilityAsync;
      const gh = await checkGh({});
      if (!gh?.authenticated) {
        setStatus(inbox, 'error', `gh is not ready: ${gh?.reason || 'unavailable'}. Run hm install util-gh, then gh auth login.`);
        return;
      }
      const res = await uploadErrorBatch(pending, {
        ...journalOpts(),
        runGh: deps.runGh,
        submit: deps.submit,
        ghCmd: gh.ghCmd || undefined,
      });
      const done = res.results.filter((r) => r.action === 'created' || r.action === 'linked' || r.action === 'created-unsaved');
      const failed = res.results.filter((r) => r.action === 'failed');
      const unsaved = res.results.find((r) => r.action === 'created-unsaved');
      const numbers = done.map((r) => (r.issueNumber ? `#${r.issueNumber}` : r.id)).join(', ');
      if (unsaved) {
        setStatus(inbox, 'error', `Filed ${unsaved.issueUrl || 'an issue'} but could not save it; stopped. Run hm errors to check.`);
      } else if (failed.length > 0) {
        setStatus(inbox, 'error', `Filed ${done.length}${numbers ? ` (${numbers})` : ''}; ${failed.length} failed: ${failed[0].error || 'gh error'}`);
      } else {
        setStatus(inbox, 'ok', `Filed ${done.length} issue(s): ${numbers}`);
        setNotice?.('ok', `Filed ${done.length} error issue(s): ${numbers}`);
      }
    } catch (err) {
      setStatus(inbox, 'error', `Upload failed: ${err?.message || String(err)}`);
    } finally {
      inbox.busy = null;
      if (isLive(bm)) reload(bm);
      render();
    }
  }

  /**
   * @feature network
   * @boundary Refreshes the GitHub status of linked recorded errors through gh (shell: false) and caches it in errors.jsonl; makes no request in offline mode.
   */
  async function refreshRecordedErrors(bm) {
    const inbox = bm?.errorInbox;
    if (!inbox || inbox.busy) return;
    if (!allowed(inbox, 'refresh GitHub issue status')) return;
    inbox.busy = 'refresh';
    render();
    try {
      const res = await refreshErrorStatuses(inbox.entries, { force: true, ...journalOpts(), runGh: deps.runGh, env: deps.env });
      if (res.offline) setStatus(inbox, 'warn', 'Offline mode: showing the last known status.');
      else if (res.ghMissing) setStatus(inbox, 'warn', 'gh not found: showing the last known status.');
      else if (res.failed > 0) setStatus(inbox, 'warn', `Refreshed ${res.checked}; ${res.failed} could not be checked.`);
      else setStatus(inbox, 'ok', res.checked ? `Refreshed ${res.checked} issue status(es).` : 'No linked issues to refresh.');
    } catch (err) {
      setStatus(inbox, 'error', `Refresh failed: ${err?.message || String(err)}`);
    } finally {
      inbox.busy = null;
      if (isLive(bm)) reload(bm);
      render();
    }
  }

  /**
   * @feature config-writes
   * @boundary Marks the selected recorded error dismissed in errors.jsonl so it is never uploaded.
   */
  function dismissRecordedError(bm) {
    const inbox = bm?.errorInbox;
    const cur = inbox?.entries?.[inbox.selected || 0];
    if (!inbox || inbox.busy || !cur) return;
    if (!allowed(inbox, 'change the error journal')) return;
    const res = patchErrorEntries({ [cur.fingerprint]: { state: 'dismissed' } }, journalOpts());
    setStatus(inbox, res.ok ? 'ok' : 'error', res.ok ? `Dismissed ${cur.id}.` : 'Could not update the error journal.');
    reload(bm);
    render();
  }

  return { openRecordedErrors, uploadRecordedErrors, refreshRecordedErrors, dismissRecordedError };
}

import { sanitizeText } from '../ansi.js';
import { formatFooterNoticeText } from './hints.js';
import { createLatestSerialRunner, recordNoticeEntry } from './state.js';
import { isRecentTuiFailureToast, recordTuiNotice } from './actions/activity.js';
import { runWithInputSource } from '../remote/capability.js';
import { runWithoutSyncWindowsCoordParent } from '../windows-coord-parent.js';
import { recordError } from '../error-journal.js';
import { createErrorInboxActions } from './actions/error-inbox.js';
import { buildDetailPopupPlainText } from './render.js';

export class NoticeController {
  /** @param {import('./session.js').TuiSession} session */
  constructor(session) {
    this.session = session;
    this.toastTimer = null;
    this.clipboardRunner = createLatestSerialRunner((job, { signal: runnerSignal }) => {
      const text = typeof job === 'string' ? job : job?.text;
      const jobSignal = typeof job === 'object' && job ? job.signal : null;
      if (jobSignal?.aborted || runnerSignal?.aborted) return false;
      if (!jobSignal) {
        return session.services.copyToClipboardAsync(text, { signal: runnerSignal });
      }
      const combined = new AbortController();
      const forwardAbort = () => {
        try {
          combined.abort();
        } catch {
          /* Continue cleanup even if a cancellation listener fails. */
        }
      };
      jobSignal.addEventListener?.('abort', forwardAbort, { once: true });
      runnerSignal?.addEventListener?.('abort', forwardAbort, { once: true });
      return Promise.resolve(session.services.copyToClipboardAsync(text, { signal: combined.signal })).finally(() => {
        try {
          jobSignal.removeEventListener?.('abort', forwardAbort);
          runnerSignal?.removeEventListener?.('abort', forwardAbort);
        } catch {
          /* The settled operation no longer depends on this listener. */
        }
      });
    });
    // Upload, refresh, and dismiss go through the remote mutation gate, and issue creation uses the gated service (#675).
    this.errorInboxActions = createErrorInboxActions({
      state: session.state,
      render: () => session.screen.render(),
      setNotice: (level, text) => this.setNotice(level, text),
      authorize: (operation) => session.mutationGate.authorize(operation),
      deps: { submit: (...args) => session.services.submitBugReportViaGh(...args) },
    });
    /** @type {((ok: boolean) => void) | null} */
    this.pendingAsyncCopyFinish = null;
  }

  clearToastTimer = () => {
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
  };

  recordNoticeHistoryOnly = (level, text) =>
    runWithoutSyncWindowsCoordParent(() => {
      const { state } = this.session;
      if (!text) return;
      const rawStr = String(text);
      if (!rawStr.trim()) return;
      const entry = recordNoticeEntry({ noticeHistory: [] }, level, rawStr);
      if (!entry) return;
      if (!Array.isArray(state.noticeHistory)) state.noticeHistory = [];
      state.noticeHistory.unshift(entry);
      if (state.noticeHistory.length > 50) state.noticeHistory.length = 50;
      recordTuiNotice(entry, { config: state.config });
    });

  /**
   * @param {string} level
   * @param {unknown} text
   * @param {{ displayText?: string, code?: string }} [opts]
   */
  setNotice = (level, text, opts = {}) =>
    runWithoutSyncWindowsCoordParent(() => {
      const { state, lifecycle, screen } = this.session;
      this.clearToastTimer();
      if (!text) {
        state.notice = null;
        state.toast = null;
        return;
      }
      const entry = recordNoticeEntry(state, level, text);
      if (!entry) {
        state.notice = null;
        state.toast = null;
        return;
      }
      const isSevere = entry.level === 'warn' || entry.level === 'error';
      const displayText = opts?.displayText
        ? sanitizeText(String(opts.displayText)).replace(/\r?\n/g, ' ').trim()
        : formatFooterNoticeText(entry.text);
      if (isSevere) {
        // Severe notices own the footer exclusively so they never duplicate in both border toast and footer.
        state.notice = {
          level: entry.level,
          text: displayText || entry.text,
          ...(opts?.code ? { code: opts.code } : {}),
        };
        state.toast = null;
      } else {
        state.notice = null;
      }
      // Skip refused remote input (a policy, not a defect) and a toast that restates a failure the activity log just recorded.
      if (
        entry.level === 'error' &&
        opts?.code !== 'MUTATION_FORBIDDEN' &&
        !/^MUTATION_FORBIDDEN\b/.test(String(entry.text)) &&
        !isRecentTuiFailureToast(entry.text)
      ) {
        this.recordTuiError({ message: entry.text }, 'tui-toast');
      }
      recordTuiNotice(entry, { config: state.config });
      if (!isSevere) {
        runWithInputSource('local', () => {
          this.toastTimer = setTimeout(() => {
            this.toastTimer = null;
            state.toast = null;
            if (!lifecycle.exited) screen.render();
          }, 4000);
        });
        this.toastTimer.unref?.();
      }
    });

  // Record one TUI error in the local error journal (#675). Never throws into the event loop.
  recordTuiError = (err, kind) => {
    const { appVersion } = this.session;
    try {
      recordError(err, { kind, source: 'tui', appVersion });
    } catch {} // A journal failure must not interrupt the TUI event loop.
  };

  /**
   * @param {string} text
   * @param {{ onResult?: (ok: boolean) => void, pendingMessage?: string }} [copyOpts]
   */
  copyTextToClipboard = (text, { onResult, pendingMessage = 'Copying to clipboard…' } = {}) => {
    const { lifecycle, state, screen } = this.session;
    if (lifecycle.exited) return;
    if (this.pendingAsyncCopyFinish) {
      const prev = this.pendingAsyncCopyFinish;
      this.pendingAsyncCopyFinish = null;
      prev(false);
    }
    if (pendingMessage) {
      state.statusMessage = pendingMessage;
      screen.render();
    }
    this.clipboardRunner.enqueue(text, (ok) => {
      if (lifecycle.exited) return;
      if (pendingMessage && state.statusMessage === pendingMessage) {
        state.statusMessage = '';
      }
      onResult?.(Boolean(ok));
      screen.render();
    });
  };

  /**
   * @param {string} text
   * @param {{ signal?: AbortSignal | null }} [copyOpts]
   * @returns {Promise<boolean>}
   */
  copyTextToClipboardAsync = (text, { signal } = {}) => {
    const { lifecycle } = this.session;
    if (lifecycle.exited || signal?.aborted) return Promise.resolve(false);
    if (this.pendingAsyncCopyFinish) {
      const prev = this.pendingAsyncCopyFinish;
      this.pendingAsyncCopyFinish = null;
      prev(false);
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        if (this.pendingAsyncCopyFinish === finish) {
          this.pendingAsyncCopyFinish = null;
        }
        if (signal) {
          try {
            signal.removeEventListener?.('abort', onAbort);
          } catch {
            /* The settled operation no longer depends on this listener. */
          }
        }
        resolve(Boolean(ok));
      };
      const onAbort = () => finish(false);
      this.pendingAsyncCopyFinish = finish;
      if (signal) {
        if (signal.aborted) {
          finish(false);
          return;
        }
        signal.addEventListener?.('abort', onAbort, { once: true });
      }
      const seq = this.clipboardRunner.enqueue({ text, signal }, (ok) => finish(ok));
      if (!seq) finish(false);
    });
  };

  copyDetailPopupContent = () => {
    const { state, screen } = this.session;
    const text = buildDetailPopupPlainText(state);
    if (!text) {
      this.setNotice('info', 'Nothing to copy');
      screen.render();
      return;
    }
    this.copyTextToClipboard(text, {
      onResult: (ok) => {
        this.setNotice(
          ok ? 'ok' : 'warn',
          ok ? 'Copied item details to clipboard (redacted)' : 'Clipboard unavailable'
        );
      },
    });
  };
}

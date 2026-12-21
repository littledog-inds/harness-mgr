import { pendingConfirmation } from './keypress.js';
import { getTopActiveModal } from './state.js';
import {
  cachedSettingsModule,
  loadSettingsModule,
  cachedBugReportModule,
  loadBugReportModule,
} from './default-services.js';
import { handleCommandPalettePaste } from './palette.js';
import { handleBackupModalPaste } from './keypress/backup-modal.js';
import { sanitizeText } from '../ansi.js';
import { createInputDemuxer, isSuspendKey } from './input.js';
import { PassThrough } from 'node:stream';
import readline from 'node:readline';

export class InputController {
  /** @param {import('./session.js').TuiSession} session */
  constructor(session) {
    this.session = session;
    this.keyStream = null;
    this.routedKeyStream = null;
    /** Pending until the backup helper loads, so no edit can run ahead of its snapshot. */
    this.backupHelperLoading = null;
  }

  handlePaste = (pastedText) => {
    const { lifecycle, handoff, screen, state, notices } = this.session;
    if (lifecycle.exited || handoff.tuiSuspended || state.applyProgress || screen.isSmallTerminal()) return;
    screen.hover.clear(true);
    const topModal = getTopActiveModal(state);
    if (topModal) {
      if (topModal === 'settings') {
        if (cachedSettingsModule) {
          if (cachedSettingsModule.handleSettingsModalPaste(state.settingsModal, pastedText)) {
            screen.render();
          }
        } else {
          const targetSm = state.settingsModal;
          loadSettingsModule()
            .then((mod) => {
              if (
                !lifecycle.exited &&
                state.settingsModal === targetSm &&
                mod.handleSettingsModalPaste(targetSm, pastedText)
              ) {
                screen.render();
              }
            })
            .catch(() => {});
        }
        return;
      }
      if (topModal === 'palette') {
        if (handleCommandPalettePaste(state.paletteModal, pastedText)) {
          screen.render();
        }
        return;
      }
      if (topModal === 'bugReport' && state.bugReportModal?.editingDescription) {
        if (cachedBugReportModule) {
          if (cachedBugReportModule.handleBugReportDescriptionPaste(state.bugReportModal, pastedText)) {
            screen.render();
          }
        } else {
          const targetBm = state.bugReportModal;
          loadBugReportModule()
            .then((mod) => {
              if (
                !lifecycle.exited &&
                state.bugReportModal === targetBm &&
                targetBm.editingDescription &&
                mod.handleBugReportDescriptionPaste(targetBm, pastedText)
              ) {
                screen.render();
              }
            })
            .catch(() => {});
        }
        return;
      }
      if (topModal === 'backup') {
        if (handleBackupModalPaste(state.backupModal, pastedText, notices.setNotice)) {
          screen.render();
        }
        return;
      }
      return;
    }
    if (!state.filtering) return;
    const clean = sanitizeText(String(pastedText ?? '').replace(/[\r\n\t]+/g, ' '));
    if (!clean) return;
    state.filter += clean;
    screen.syncSelection(state.tab);
    screen.render();
  };

  handleKeyChunk = (chunk, routed) => {
    const { lifecycle, handoff, screen, state } = this.session;
    if (lifecycle.exited || handoff.tuiSuspended) return;
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
    // Batch multi-character printable/multiline unbracketed pastes directly into the Bug Report
    // description editor BEFORE readline splits on \r/\n or emits per-character redraws.
    // A chunk with printable text followed by a single trailing CR (`x\r`, `word\r`) without LF
    // or earlier CRs comes from typed character(s) + Enter batched over SSH/tmux/terminal reads:
    // keep the printable prefix in editBuffer and forward the trailing CR to the keypress path so
    // Enter commits instead of storing a stray newline.
    if (
      !screen.isSmallTerminal() &&
      getTopActiveModal(state) === 'bugReport' &&
      state.bugReportModal?.editingDescription &&
      text.length > 1 &&
      !text.startsWith('\x1b') &&
      !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) &&
      text.replace(/[\r\n]+/g, '').length > 0
    ) {
      const hasLoneTrailingCr = text.endsWith('\r') && !text.includes('\n') && text.indexOf('\r') === text.length - 1;
      if (hasLoneTrailingCr) {
        const prefix = text.slice(0, -1);
        if (prefix.length > 0) {
          if (cachedBugReportModule) {
            cachedBugReportModule.handleBugReportDescriptionPaste(state.bugReportModal, prefix);
            routed.write('\r');
          } else {
            const targetBm = state.bugReportModal;
            loadBugReportModule()
              .then((mod) => {
                if (!lifecycle.exited && state.bugReportModal === targetBm && targetBm.editingDescription) {
                  mod.handleBugReportDescriptionPaste(targetBm, prefix);
                  routed.write('\r');
                }
              })
              .catch(() => {});
          }
        } else {
          routed.write('\r');
        }
        return;
      }
      if (cachedBugReportModule) {
        if (cachedBugReportModule.handleBugReportDescriptionPaste(state.bugReportModal, text)) {
          screen.render();
        }
      } else {
        const targetBm = state.bugReportModal;
        loadBugReportModule()
          .then((mod) => {
            if (
              !lifecycle.exited &&
              state.bugReportModal === targetBm &&
              targetBm.editingDescription &&
              mod.handleBugReportDescriptionPaste(targetBm, text)
            ) {
              screen.render();
            }
          })
          .catch(() => {});
      }
      return;
    }
    routed.write(chunk);
  };

  /** One demuxer and keypress stream per origin, so remote bytes can never complete a local sequence. */
  createInputChannel = (source, input) => {
    const { lifecycle, handoff, screen, bindings, notices, escapeCodeTimeout } = this.session;
    let chunkPrompt = null;
    const demuxer = createInputDemuxer(
      input,
      (ev) => {
        if (lifecycle.exited || handoff.tuiSuspended) return;
        // Keep all SGR motion (including drags) out of the async action queue.
        if ((ev.btn & 32) !== 0) {
          if (source === 'local' && !ev.release) screen.hover.move(ev.col, ev.row);
          return;
        }
        screen.hover.clear(true);
        const initialPrompt = chunkPrompt;
        const run = () => screen.dispatchInput(source, async (from) => {
          if (pendingConfirmation(this.session.state) !== initialPrompt) return;
          await bindings.handleMouse({ ...ev, source: from });
        });
        (this.backupHelperLoading ? this.backupHelperLoading.then(run) : run()).catch((err) => {
          notices.setNotice('error', `Mouse error: ${err?.message || err}`);
          screen.render();
        });
      },
      (pastedText) => screen.dispatchInput(source, () => this.handlePaste(pastedText)),
      () => { chunkPrompt = pendingConfirmation(this.session.state); }
    );
    const routed = new PassThrough();
    demuxer.on('data', (chunk) => screen.dispatchInput(source, () => this.handleKeyChunk(chunk, routed)));
    readline.emitKeypressEvents(routed, { escapeCodeTimeout });
    routed.on('keypress', async (str, key) => {
      try {
        const initialPrompt = chunkPrompt;
        if (this.session.state.settingsModal?.mode !== 'shortcut' && source === 'local' && key?.name === 'f6' && screen.hover.focusNext(key.shift)) return;
        screen.hover.clear(true);
        if (this.backupHelperLoading) await this.backupHelperLoading;
        await screen.dispatchInput(source, async (from) => {
          if (this.session.state.settingsModal?.mode !== 'shortcut' && isSuspendKey(key, str) && lifecycle.requestJobSuspend()) return;
          await bindings.handleKeypress(str, key ? { ...key, source: from } : key, initialPrompt);
          if (
            !lifecycle.exited &&
            !getTopActiveModal(this.session.state) &&
            (handoff.troubleshootReturn?.getPendingCount() ?? 0) > 0
          ) {
            handoff.troubleshootReturn.openNextPendingDraft();
          }
        });
      } catch (err) {
        notices.setNotice('error', err?.message || String(err));
        screen.render();
      }
    });
    return { demuxer, routed };
  };

  start = () => {
    const { stdin, stdout, screen } = this.session;
    ({ demuxer: this.keyStream, routed: this.routedKeyStream } = this.createInputChannel('local', stdin));
    if (typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
    stdin.resume?.();

    stdout.on?.('resize', screen.onResize);
  };
}

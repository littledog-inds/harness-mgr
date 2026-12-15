// TUI action controller: pickers

import {
  buildShortTroubleshootPrompt,
  getPasteShortcutLabel,
  listTroubleshootingAgents,
} from '../troubleshoot.js';
import { sanitizeText } from '../../ansi.js';
import { planHmShadowedFix } from '../../doctor-fixers.js';
import { buildOriginWorkspaceMaskers } from '../../troubleshoot-context.js';
import { getTabId, getTopActiveModal } from '../state.js';

export function formatSafeAgentName(agent) {
  return (
    sanitizeText(agent?.name || agent?.id || 'agent')
      .replace(/[\r\n]+/g, ' ')
      .trim() || 'agent'
  );
}

/**
 * Show an agent menu with a trailing "Set as default Ask Agent" toggle (#752). Selecting an agent
 * with the toggle ON saves it as `askAgent` before launching; a failed save never blocks the launch.
 */
function openAgentMenu({ state, core }, { title, subtitle, agents, hintFor, launchFor, extra = [] }) {
  const { render, persistConfig } = core;
  let setDefault = false;
  const build = (selected = 0) => {
    const toggleLabel = `Set chosen agent as default Ask Agent: ${setDefault ? 'ON' : 'OFF'}`;
    state.actionMenu = {
      title,
      subtitle,
      selected,
      actions: [
        ...agents.map((agent) => ({
          label: formatSafeAgentName(agent),
          hint: hintFor(agent),
          run: () => {
            if (setDefault && typeof persistConfig === 'function') persistConfig({ askAgent: agent.id });
            return launchFor(agent);
          },
        })),
        {
          label: toggleLabel,
          hint: 'change later in Settings › Ask Agent Default',
          run: () => {
            setDefault = !setDefault;
            build(agents.length);
          },
        },
        ...extra,
      ],
    };
    render();
  };
  build();
}

/**
 * Troubleshooting-agent, dedupe, and shadowed-hm pickers.
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx Shared TUI context; `actions` is the late-bound aggregate of every action controller.
 */
export function createPickerActions(ctx) {
  const { state, runtime, core } = ctx;
  const { setNotice, copyTextToClipboard, getActiveItem, render, launchTroubleshootingAgent } = core;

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
    const { sourceItemKey, forcePicker = false, troubleshootContext = null, ...shortPromptOpts } = promptOpts || {};
    const maskOriginCwd = troubleshootContext?.originCwd || process.cwd();
    const originMaskers = buildOriginWorkspaceMaskers(maskOriginCwd);
    const safeBundle =
      typeof bundle === 'string' && originMaskers.length > 0
        ? originMaskers.reduce((acc, re) => acc.replace(re, '<workspace>'), bundle)
        : bundle;
    const launchExtra = troubleshootContext ? { troubleshootContext } : {};
    const hasSourceItemKey = sourceItemKey !== undefined;
    const isSourceStillActive = () => {
      if (state.tab !== sourceTab) return false;
      if (!hasSourceItemKey) return true;
      return (getActiveItem(getTabId(state.tab, state))?.key ?? null) === sourceItemKey;
    };
    const openRedactedBundleModal = () => {
      state.textModal = {
        title: 'Redacted Troubleshooting Bundle',
        lines: String(safeBundle || '').split('\n'),
        scrollOffset: 0,
      };
      render();
    };

    copyTextToClipboard(safeBundle, {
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

        // Configured default Ask Agent (#752): launch directly, or fall back to the picker with a notice.
        const configuredId = typeof state.config?.askAgent === 'string' ? state.config.askAgent : null;
        if (!forcePicker) {
          if (configuredId) {
            const preferred = agents.find((a) => a.id === configuredId);
            if (preferred && (copied || !preferred.usesClipboardOnly)) {
              launchTroubleshootingAgent(preferred, safeBundle, shortPrompt, { copied, ...launchExtra });
              return;
            }
            if (!preferred) {
              setNotice(
                'warn',
                `Default Ask Agent "${sanitizeText(configuredId)}" is not installed — pick another agent or change it in Settings`
              );
            }
          } else {
            setNotice('info', 'Tip: turn on "Set chosen agent as default Ask Agent" to skip this picker next time');
          }
        }

        if (!copied) {
          const promptAgents = agents.filter((a) => !a.usesClipboardOnly);
          if (promptAgents.length === 0) {
            openRedactedBundleModal();
            setNotice('warn', 'Clipboard unavailable for paste-only agents — showing redacted bundle instead');
            return;
          }
          openAgentMenu(ctx, {
            title: 'Troubleshoot with Agent',
            subtitle: 'Clipboard unavailable — choose a prompt-capable agent or view redacted bundle',
            agents: promptAgents,
            hintFor: () => 'interactive · short prompt (no clipboard)',
            launchFor: (agent) => launchTroubleshootingAgent(agent, safeBundle, shortPrompt, { copied: false, ...launchExtra }),
            extra: [{ label: 'View redacted bundle', hint: 'copy manually from modal', run: openRedactedBundleModal }],
          });
          return;
        }

        openAgentMenu(ctx, {
          title: 'Troubleshoot with Agent',
          subtitle: isPosixTerminal
            ? `Pick an agent, then review & paste (${pastePickerKeys}) in it`
            : `Pick an agent, then review & press ${pasteKey} inside it to paste`,
          agents,
          hintFor: (agent) =>
            agent.usesClipboardOnly ? `interactive · ${pastePickerKeys} paste` : `prompt + ${pastePickerKeys} paste`,
          launchFor: (agent) => launchTroubleshootingAgent(agent, safeBundle, shortPrompt, { copied: true, ...launchExtra }),
        });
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

  return {
    openTroubleshootAgentPicker,
    openDedupePicker,
    openHmShadowedPicker,
  };
}

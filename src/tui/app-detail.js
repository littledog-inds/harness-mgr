// @ts-check
// TUI helpers for rendering desktop app companions, companion arch mismatches, and docs links (#1018).

import { icons, sanitizeText, theme, wrapText } from '../ansi.js';

/**
 * Return the master-panel arch tag for a desktop app row, surfacing companion arch mismatches
 * even when the GUI client itself is native ARM64.
 *
 * @param {any} app
 * @returns {string}
 */
export function formatDesktopRowArchTag(app) {
  if (app?.archMismatch) {
    return app.archStatus === 'incompatible' ? theme.err(` ${app.arch}!`) : theme.warn(` ${app.arch}!`);
  }
  const comp = Array.isArray(app?.companions) ? app.companions.find((x) => x?.installed && x?.archMismatch) : null;
  if (!comp) return '';
  const tag = ` ${comp.name}:${comp.arch}!`;
  return comp.archStatus === 'incompatible' ? theme.err(tag) : theme.warn(tag);
}

/**
 * Append installed companion server rows (with per-component version, arch mismatch styling,
 * distinct path, and actionable remediation `archNote`) to the Desktop App inspector / Detail Popup.
 *
 * @param {string[]} content
 * @param {any} item
 * @param {number} innerW
 * @param {(label: string, val: string, width: number) => string} kvRow
 */
export function appendDesktopCompanionRows(content, item, innerW, kvRow) {
  for (const comp of Array.isArray(item?.companions) ? item.companions : []) {
    if (!comp?.installed) continue;
    const compArch = comp.arch ? ` (${comp.archLabel || comp.arch})` : '';
    const rawVal = sanitizeText(`${comp.name} ${comp.version || 'installed'}${compArch}`);
    const styledVal = comp.archMismatch
      ? comp.archStatus === 'incompatible'
        ? theme.err(`${icons.error} ${rawVal}`)
        : theme.warn(`${icons.warn} ${rawVal}`)
      : theme.text(rawVal);
    content.push(kvRow('Server', styledVal, innerW));
    if (comp.path && comp.path !== item.installPath) {
      content.push(kvRow('Srv Path', theme.muted(sanitizeText(comp.path)), innerW));
    }
    if (comp.archMismatch && comp.archNote && !item.headless) {
      const safeNote = sanitizeText(String(comp.archNote)).trim();
      if (safeNote) {
        const noteStyle = comp.archStatus === 'incompatible' ? theme.err : theme.warn;
        for (const line of wrapText(safeNote, Math.max(8, innerW - 3))) {
          content.push('  ' + noteStyle(line));
        }
      }
    }
  }
  const docsUrl = item?.docsUrl || item?.companions?.find((x) => x?.installed && x?.docsUrl)?.docsUrl || null;
  if (docsUrl && docsUrl !== item?.homepage) {
    content.push(kvRow('Docs', theme.muted(sanitizeText(docsUrl)), innerW));
  }
}

/**
 * Append architecture mismatch / remediation and official docs rows for an installed utility
 * (e.g. `util-rex-server` showing `x64 on ARM64` emulation mismatch + WinGet MSI guidance).
 *
 * @param {string[]} content
 * @param {any} item
 * @param {number} innerW
 * @param {(label: string, val: string, width: number) => string} kvRow
 */
export function appendUtilityArchAndDocsRows(content, item, innerW, kvRow) {
  if (item?.arch) {
    const archVal = item.archMismatch
      ? item.archStatus === 'incompatible'
        ? theme.err(`${icons.error} ${sanitizeText(item.archLabel || item.arch)}`)
        : theme.warn(`${icons.warn} ${sanitizeText(item.archLabel || item.arch)}`)
      : item.archStatus === 'unknown'
        ? theme.muted(`${sanitizeText(item.archLabel || item.arch)} (unknown)`)
        : theme.ok(`${icons.ok} ${sanitizeText(item.archLabel || item.arch)}`);
    content.push(kvRow('Arch', archVal, innerW));
    if (item.archMismatch && item.archNote) {
      const safeNote = sanitizeText(String(item.archNote)).trim();
      if (safeNote) {
        const noteStyle = item.archStatus === 'incompatible' ? theme.err : theme.warn;
        for (const line of wrapText(safeNote, Math.max(8, innerW - 3))) {
          content.push('  ' + noteStyle(line));
        }
      }
    }
  }
  if (item?.docsUrl && item.docsUrl !== item?.homepage) {
    content.push(kvRow('Docs', theme.muted(sanitizeText(item.docsUrl)), innerW));
  }
}

/**
 * Push Discover "Copy install command" action(s), splitting multi-step WinGet guidance
 * (`defaultInstall.copyCommands`) into valid copyable shell commands rather than copying prose.
 *
 * @param {any[]} actions
 * @param {any} item
 * @param {Function} copyTextToClipboard
 * @param {any} state
 */
export function pushDiscoverCopyInstallActions(actions, item, copyTextToClipboard, state) {
  const steps = Array.isArray(item?.defaultInstall?.copyCommands) ? item.defaultInstall.copyCommands : null;
  if (steps && steps.length > 0) {
    for (const step of steps) {
      if (!step?.command) continue;
      actions.push({
        label: step.label || 'Copy install command',
        hint: step.command,
        tier: 'more',
        run: () => {
          copyTextToClipboard(step.command, {
            onResult: (ok) => {
              state.statusMessage = ok ? `Copied command for ${item.name}` : 'Clipboard unavailable';
            },
          });
        },
      });
    }
    return;
  }
  const rawLabel = typeof item?.defaultInstall?.label === 'string' ? item.defaultInstall.label.trim() : '';
  if (!rawLabel) return;
  const isManualLink = !item?.defaultInstall?.cmd && /^(?:Download from|See)\s+https:\/\//i.test(rawLabel);
  if (isManualLink) {
    const urlMatch = rawLabel.match(/https:\/\/\S+/);
    const url = urlMatch ? urlMatch[0] : item.docsUrl || item.homepage || null;
    if (!url) return;
    actions.push({
      label: 'Copy download URL',
      hint: url,
      tier: 'more',
      run: () => {
        copyTextToClipboard(url, {
          onResult: (ok) => {
            state.statusMessage = ok ? `Copied download URL for ${item.name}` : 'Clipboard unavailable';
          },
        });
      },
    });
    return;
  }
  actions.push({
    label: 'Copy install command',
    tier: 'more',
    run: () => {
      copyTextToClipboard(rawLabel, {
        onResult: (ok) => {
          state.statusMessage = ok ? `Copied install command for ${item.name}` : 'Clipboard unavailable';
        },
      });
    },
  });
}

/**
 * Keep the warning ahead of optional filters and counts even in a narrow master panel.
 * @param {any} state
 * @param {string} tab
 * @param {string} filter
 * @param {number} width
 * @param {any[]} list
 */
export function desktopDetectionHint(state, tab, filter, width, list) {
  if (state.detectDesktopApps !== false) return '';
  if (tab !== 'discover' && tab !== 'installed') return '';
  if (filter !== 'app' && !(tab === 'discover' && list.some(item => item.discoverKind === 'app'))) return '';
  if (width < 42) return theme.warn('Desktop scan OFF');
  if (width < 70) return theme.warn('Desktop detection OFF');
  return theme.warn('Desktop app detection is OFF - hm config desktop on');
}

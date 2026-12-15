// Doctor submodule: installed catalog LSPs that a detected harness does not use (#631, #911).

import os from 'node:os';
import path from 'node:path';
import {
  describeOpenCodeLspState,
  findClaudeLspPluginForCommand,
  getCatalogLspWiring,
  mergeOpenCodeLspBlocks,
  OPENCODE_BUILTIN_LSP_SERVERS,
  openCodeConfigPaths,
  readClaudeInstalledLspServers,
} from '../ecosystem/lsp-wiring.js';
import { isPathInsideDir } from '../fs-safe.js';
import { detectLspInstallHarnesses, LSP_HARNESS_LABELS } from '../lsp-install.js';
import { getSandboxProbeGuard } from '../sandbox-probes.js';

const WIN_SCRIPT_SHIM_RE = /\.(?:cmd|bat|ps1)$/i;

/**
 * True when `filePath` is a Windows batch/PowerShell script shim (`.cmd`/`.bat`/`.ps1`) that
 * harnesses cannot start directly without a shell and `resolveLspBinary` refuses.
 *
 * @param {string | null | undefined} filePath
 * @param {string} [platform]
 * @returns {boolean}
 */
export function isWindowsScriptShimPath(filePath, platform = process.platform) {
  return platform === 'win32' && typeof filePath === 'string' && WIN_SCRIPT_SHIM_RE.test(filePath.trim());
}

/**
 * True when an `lsp-unwired` Doctor item must stay `manual-guided` (never promised as Tier 2
 * `confirm-with-diff`), such as a Windows `.cmd`/`.bat`/`.ps1` script shim.
 *
 * @param {any} item
 * @param {string} [platform]
 * @returns {boolean}
 */
export function isLspUnwiredManualOnly(item, platform = process.platform) {
  if (!item || typeof item !== 'object') return false;
  if (item.manualOnly === true || item.scriptShim === true || item.fixTier === 'manual-guided') return true;
  return isWindowsScriptShimPath(item.path || item.lsp?.path, platform);
}

/**
 * Redacted manual wiring steps for a Windows script-shim LSP (`manual-guided`).
 *
 * @param {any} lsp
 * @param {string[]} missingHarnessIds
 * @returns {string[]}
 */
export function buildWindowsShimRemediationSteps(lsp, missingHarnessIds = []) {
  const wiring = getCatalogLspWiring(lsp?.id);
  const shimName = path.basename(String(lsp?.path || lsp?.command || 'language-server').replace(/\\/g, '/'));
  const steps = [
    `${shimName} is a Windows script shim; harnesses launch language servers directly without a shell, so Doctor cannot auto-wire it.`,
  ];
  if (missingHarnessIds.includes('claude')) {
    steps.push(
      'For Claude Code: install an official or third-party LSP plugin (for example `*-lsp@claude-plugins-official`) or configure `lspServers` with `node` and the underlying `.js`/`.mjs` entrypoint.'
    );
  }
  if (missingHarnessIds.includes('opencode')) {
    const builtinHint = wiring && OPENCODE_BUILTIN_LSP_SERVERS.has(wiring.serverName)
      ? 'enable built-in LSPs with `"lsp": true` or '
      : '';
    steps.push(
      `For OpenCode: ${builtinHint}add a \`command\` array (such as \`["node", "<path-to-script>", ...]\` or a native \`.exe\`) in \`~/.config/opencode/opencode.json\`.`
    );
  }
  steps.push('Re-run `hm doctor` after configuring to verify the finding clears.');
  return steps;
}

/**
 * One `lsp-unwired` item per healthy catalog LSP that is missing from a detected LSP-capable harness
 * (OpenCode `lsp`, Claude Code `lspServers` / installed LSP plugins).
 * Respects OpenCode built-in LSPs, `"lsp": false`, per-server `"disabled": true`, custom blocks,
 * and all installed/enabled Claude Code LSP plugins. Downgrades Windows `.cmd`/`.bat`/`.ps1` shims
 * to `info` / `manual-guided` with accurate manual guidance instead of promising auto-fix.
 *
 * @param {any[]} lsps Scanned LSP records.
 * @param {{ homeDir?: string, installedHarnessIds?: string[], platform?: string, cwd?: string | null, env?: Record<string, string | undefined> }} [opts]
 */
export function collectLspUnwiredItems(lsps, opts = {}) {
  const detected = detectLspInstallHarnesses(opts).filter((h) => h.detected);
  if (detected.length === 0) return [];
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const home = path.resolve(opts.homeDir || os.homedir());
  const sandboxRoot = String(env.HM_SANDBOX_ROOT || '').trim();
  const sandboxGuard = sandboxRoot ? getSandboxProbeGuard(env) : null;
  const inScope = (p) => !sandboxRoot || (sandboxGuard ? sandboxGuard.contains(p) : isPathInsideDir(p, sandboxRoot));

  const hasOpenCode = detected.some((h) => h.id === 'opencode');
  const hasClaude = detected.some((h) => h.id === 'claude');
  const ocMerged = hasOpenCode
    ? mergeOpenCodeLspBlocks(openCodeConfigPaths({ homeDir: home, cwd: opts.cwd, env, accept: inScope }))
    : null;
  const claudeInfo = hasClaude
    ? readClaudeInstalledLspServers(home, undefined, { accept: inScope, cwd: opts.cwd })
    : null;

  const items = [];
  for (const l of lsps || []) {
    if (!l || typeof l !== 'object' || l.broken || l.workspaceRelative || !l.path) continue;
    const wiring = getCatalogLspWiring(l.id);
    if (!wiring) continue;
    const wired = new Set(Array.isArray(l.configuredIn) ? l.configuredIn : []);
    const missing = detected.filter((h) => {
      if (wired.has(LSP_HARNESS_LABELS[h.id])) return false;
      if (h.id === 'opencode' && (l.openCodeDisabled === true || describeOpenCodeLspState(wiring, ocMerged) !== null)) {
        return false;
      }
      if (h.id === 'claude' && findClaudeLspPluginForCommand(claudeInfo, wiring.command) !== null) {
        return false;
      }
      return true;
    });
    if (missing.length === 0) continue;
    const missingIds = missing.map((h) => h.id);
    const labels = missing.map((h) => h.label).join(' and ');
    if (isWindowsScriptShimPath(l.path, platform)) {
      const shimName = path.basename(String(l.path).replace(/\\/g, '/'));
      items.push({
        key: `lsp-unwired:${l.id}`,
        kind: 'lsp-unwired',
        severity: 'info',
        fixTier: 'manual-guided',
        manualOnly: true,
        scriptShim: true,
        title: `LSP ${l.name} not wired`,
        subtitle: 'script shim (manual)',
        detail: `${l.name} is installed via a Windows script shim (${shimName}); harnesses start language servers without a shell, so configure it in ${labels} manually rather than using Doctor auto-fix.`,
        harness: missing[0].label,
        path: l.path,
        sizeBytes: 0,
        lsp: l,
        missingHarnesses: missingIds,
        remediationSteps: buildWindowsShimRemediationSteps(l, missingIds),
        discoverQuery: l.command || l.name,
        actions: ['discover'],
      });
      continue;
    }
    items.push({
      key: `lsp-unwired:${l.id}`,
      kind: 'lsp-unwired',
      severity: 'warn',
      title: `LSP ${l.name} not wired`,
      subtitle: 'not wired',
      detail: `${l.name} is installed, but ${labels} ${missing.length > 1 ? 'do' : 'does'} not use it. The Doctor fix adds it to their LSP config after a backup.`,
      harness: missing[0].label,
      path: l.path,
      sizeBytes: 0,
      lsp: l,
      missingHarnesses: missingIds,
      discoverQuery: l.command || l.name,
      actions: ['preview', 'discover'],
    });
  }
  return items;
}

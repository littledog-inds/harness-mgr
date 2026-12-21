import { spawn } from 'node:child_process';
import { IS_WIN, IS_MAC, resolveWindowsExplorerExe } from '../platform.js';
import { withCliCompanions } from '../desktop-cli-companions.js';
import { mergeRegistryDesktopApps } from '../desktop-registry.js';
import { getReproOverlayDesktopApps } from '../repro/overlay.js';
import { DESKTOP_CATALOG, getEffectiveDesktopCatalog } from './catalog.js';
import { isLinuxZedEditorBinary, scanLinuxDesktopApps } from './probe-linux.js';
import { scanMacDesktopAppsAsync } from './probe-mac.js';
import { scanWindowsDesktopApps } from './probe-win.js';
import { createAbortedDesktopResult } from './shared.js';

async function scanDesktopAppsForCatalog(opts) {
  const signal = opts.signal || null;
  if (signal?.aborted) {
    return createAbortedDesktopResult();
  }

  const platform = opts.platform || (IS_MAC ? 'darwin' : IS_WIN ? 'win32' : process.platform);
  if (platform === 'darwin') {
    return scanMacDesktopAppsAsync(opts);
  }
  if (platform !== 'win32') {
    return scanLinuxDesktopApps(opts);
  }
  return scanWindowsDesktopApps({ ...opts, platform });
}

/**
 * Scan the host for companion AI desktop apps & IDEs (Windows MSIX/exe, macOS .app bundles, Linux .desktop/binaries).
 * Without `opts.catalog`, the scan covers DESKTOP_CATALOG plus the registry apps it does not list (#637);
 * every installed app then gets its CLI companions checked (`cliCompanions`).
 *
 * @param {Record<string, any>} [opts]
 */
export async function scanDesktopApps(opts = {}) {
  if ((opts?.env || process.env)?.HM_REPRO_OVERLAY || (opts?.env || process.env)?.HM_SANDBOX_ROOT) {
    const ov = getReproOverlayDesktopApps(opts);
    if (ov) return ov;
  }
  let catalog = opts.catalog;
  if (!Array.isArray(catalog)) {
    let registryApps = opts.registryApps;
    if (!Array.isArray(registryApps)) {
      try {
        // Read-only: a scan (also under `--dry-run`) never rewrites the registry cache.
        registryApps = (await import('../registry.js')).getActiveRegistry({ readOnly: true })?.apps || [];
      } catch {
        registryApps = [];
      }
    }
    catalog = getEffectiveDesktopCatalog(opts, mergeRegistryDesktopApps(DESKTOP_CATALOG, registryApps));
  }
  const res = await scanDesktopAppsForCatalog({ ...opts, catalog });
  if (res.aborted || opts.cliCompanions === false) return res;
  const platform = opts.platform || (IS_MAC ? 'darwin' : IS_WIN ? 'win32' : process.platform);
  let resolveCommand = opts.resolveCommand;
  if (typeof resolveCommand !== 'function') {
    const { resolveCommandOnPath } = await import('../ecosystem/shared.js');
    resolveCommand = (cmd) =>
      resolveCommandOnPath(cmd, {
        ...(opts.pathEnv !== undefined ? { pathEnv: opts.pathEnv } : {}),
        ...(typeof opts.isWsl === 'boolean' ? { isWsl: opts.isWsl } : {}),
      });
  }
  // On Linux a PATH `zed` can be the ZFS event daemon: accept it only when it is the editor.
  const verifyCommand = (comp, cmd, p) =>
    platform !== 'linux' || cmd !== 'zed' || isLinuxZedEditorBinary(p, { fs: opts.fs, home: opts.home, spawnSync: opts.spawnSync, noExec: opts.noExec, signal: opts.signal });
  const apps = withCliCompanions(res.apps, { platform, home: opts.home, fs: opts.fs, resolveCommand, verifyCommand });
  return { ...res, apps, installed: apps.filter((a) => a.installed) };
}

/**
 * Link detected companion desktop apps onto their corresponding CLI harness records.
 */
export function attachDesktopApps(harnesses, desktopResult) {
  const installedApps = desktopResult?.installed || [];
  const byHarness = new Map();
  for (const app of installedApps) {
    if (!app.harnessId) continue;
    if (!byHarness.has(app.harnessId)) byHarness.set(app.harnessId, []);
    byHarness.get(app.harnessId).push(app);
  }
  for (const h of harnesses) {
    const matches = byHarness.get(h.id) || [];
    h.desktopApps = matches;
    h.desktopApp = matches[0] || null;
  }
  return harnesses;
}

/**
 * Launch a detected desktop app detached from the terminal.
 * @feature subprocess
 * @boundary Spawns a detected desktop app detached from the terminal with shell: false.
 */
export function launchDesktopApp(app, opts = {}) {
  const action = app?.launchAction;
  if (!action) return { ok: false, error: 'No launch action available' };
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  try {
    let child;
    if (action.type === 'exe') {
      child = spawnFn(action.exePath, [], { detached: true, stdio: 'ignore', shell: false, windowsHide: false });
    } else if (action.type === 'msix') {
      const resolver = typeof opts.resolveExplorer === 'function' ? opts.resolveExplorer : resolveWindowsExplorerExe;
      const explorerExe = resolver(opts);
      if (!explorerExe) {
        return { ok: false, error: 'Could not locate a trusted Windows explorer.exe' };
      }
      child = spawnFn(explorerExe, [`shell:AppsFolder\\${action.aumid}`], {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false,
      });
    } else if (action.type === 'cmd') {
      child = spawnFn(action.cmd, action.args || [], {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false,
      });
    } else {
      return { ok: false, error: 'Unsupported launch action' };
    }
    child.on?.('error', () => {});
    child.unref?.();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

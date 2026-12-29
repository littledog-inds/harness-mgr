/**
 * Scan the non-harness `hm update` targets (#632): utilities, language servers, npm or uv MCP servers, and desktop apps.
 * Each target carries an `updateAction` for its owning package manager and an `updateStatus`
 * (`outdated` only when the latest version is known), so `hm update --all` can pick them up.
 */
import os from 'node:os';
import path from 'node:path';
import { updateTargetAliases } from './update-target-id.js';

const EXTRA_KINDS = Object.freeze(['utility', 'lsp', 'app', 'mcp']);
const PACKAGE_MANAGERS = new Set(['homebrew', 'scoop', 'winget', 'npm', 'pnpm', 'bun', 'volta', 'pipx', 'uv']);

function utilityToTarget(u) {
  return {
    ...u,
    kind: 'utility',
    name: u.name || u.id,
    installedVersion: u.version || u.installedVersion || null,
    latestVersion: u.latestVersion || null,
    updateStatus: u.updateStatus || 'managed',
  };
}

async function scanUtilityTargets({ signal, checkLatest }) {
  const { getInstalledUtilitiesAsync, checkUtilityLatestVersions } = await import('./utilities.js');
  const list = await getInstalledUtilitiesAsync({ probeVersions: true, signal });
  const installed = (Array.isArray(list) ? list : []).filter((u) => u && u.installed);
  if (checkLatest) await checkUtilityLatestVersions(installed, { force: true, includeStars: false, signal });
  return installed.map(utilityToTarget);
}

async function applyLatestVersions(targets, { signal, checkLatestVersions }) {
  const adapters = targets
    .filter((t) => t.latestSource?.type && t.latestSource.type !== 'none')
    .map((t) => ({ t, a: { id: `${t.kind}:${t.id}`, installed: true, installedVersion: t.installedVersion, latestSource: t.latestSource } }));
  if (adapters.length === 0) return;
  try {
    await checkLatestVersions(
      adapters.map((x) => x.a),
      { force: true, includeStars: false, signal }
    );
  } catch {
    for (const { a } of adapters) a.latestCheckFailed = true;
  }
  for (const { t, a } of adapters) {
    t.latestVersion = a.latestVersion || null;
    t.latestCheckFailed = Boolean(a.latestCheckFailed);
    if (a.latestVersion && t.installedVersion) t.updateStatus = a.updateStatus || 'unknown';
  }
}

async function scanMcpTargets({ signal, checkLatest }) {
  const { installedMcpTargets } = await import('./update-target-mcp.js');
  const targets = installedMcpTargets();
  if (checkLatest && targets.length) {
    const { checkLatestVersions } = await import('./versions.js');
    await applyLatestVersions(targets, { signal, checkLatestVersions });
  }
  return targets;
}

async function scanLspTargets({ signal, checkLatest, onCheckFailed }) {
  const [{ scanLsps, probeLspVersionsAsync }, { checkLatestVersions }, { createLspUpdateTargetResolver, parseBrewOutdated }, { captureSubprocess }] =
    await Promise.all([import('./ecosystem/lsps.js'), import('./versions.js'), import('./update-targets.js'), import('./subprocess.js')]);
  const lsps = scanLsps({ probeVersions: false });
  await probeLspVersionsAsync(lsps, { signal });
  const resolveTarget = createLspUpdateTargetResolver();
  const targets = [];
  const seen = new Set();
  for (const l of lsps) {
    const t = resolveTarget(l);
    if (!t || seen.has(t.id)) continue;
    seen.add(t.id);
    targets.push(t);
  }
  if (!checkLatest) return targets;
  await applyLatestVersions(targets, { signal, checkLatestVersions });
  if (process.platform !== 'win32') await markBrewOutdated(targets, 'formula', { signal, capture: captureSubprocess, parseBrewOutdated, onCheckFailed });
  return targets;
}

/**
 * Mark Homebrew-owned targets outdated from `brew outdated --json=v2` (local tap data, no auto-update).
 * `kind` is `cask` (desktop apps) or `formula` (language servers).
 */
export async function markBrewOutdated(targets, kind, { signal, capture, parseBrewOutdated, onCheckFailed }) {
  const byBrew = new Map();
  for (const t of targets) {
    if (t.packageManager !== 'homebrew' || !t.updateAction?.cmd || !t.packageName) continue;
    if (!byBrew.has(t.updateAction.cmd)) byBrew.set(t.updateAction.cmd, []);
    byBrew.get(t.updateAction.cmd).push(t);
  }
  for (const [brew, list] of byBrew) {
    // Casks that update themselves never appear in `brew outdated`, so they are never auto-updated.
    // Query every installed package, not the named ones: with named packages, brew exits 1 whenever one
    // of them is outdated. Exit 1 with valid JSON is still a result, so accept it too.
    const res = await capture(brew, ['outdated', `--${kind}`, '--json=v2'], {
      timeoutMs: 30000,
      signal,
      env: { ...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_ENV_HINTS: '1' },
    });
    const usable = res?.ok || (res?.code === 1 && !res?.timedOut);
    const outdated = usable ? parseBrewOutdated(res.stdout, kind) : null;
    if (!outdated) {
      // Timed out, failed, or unparsable: these targets were not checked.
      for (const t of list) t.updateStatus = 'unknown';
      onCheckFailed?.();
      continue;
    }
    for (const t of list) {
      if (outdated.has(t.packageName)) {
        t.updateStatus = 'outdated';
        t.latestVersion = outdated.get(t.packageName) || null;
      } else {
        t.updateStatus = 'up-to-date';
      }
    }
  }
}

async function scanAppTargets({ signal, checkLatest, onCheckFailed }) {
  const [{ scanDesktopApps }, { getActiveRegistry }, { captureSubprocess }, { buildAppUpdateTarget, findRegistryAppEntry, parseBrewOutdated }] =
    await Promise.all([import('./desktop.js'), import('./registry.js'), import('./subprocess.js'), import('./update-targets.js')]);
  const res = await scanDesktopApps({ signal });
  const registry = getActiveRegistry();
  const home = os.homedir();
  const targets = (res?.installed || [])
    .map((app) => buildAppUpdateTarget(app, findRegistryAppEntry(registry, app.id), { home }))
    .filter(Boolean);
  if (checkLatest && process.platform === 'darwin') await markBrewOutdated(targets, 'cask', { signal, capture: captureSubprocess, parseBrewOutdated, onCheckFailed });
  return targets;
}

const SCANNERS = Object.freeze({ utility: scanUtilityTargets, lsp: scanLspTargets, app: scanAppTargets, mcp: scanMcpTargets });

/**
 * Scan the requested non-harness kinds. One failing scanner does not hide the others: a kind whose scan
 * threw is listed in `failedKinds` (its items are unknown), and a kind whose latest-version check failed
 * is listed in `uncheckedKinds` (its items are listed but not known to be current). Callers never read
 * either as "nothing installed" or "everything up to date".
 * `checkLatest: false` (one named target) skips the network and Homebrew checks: no status is needed.
 * @param {{ kinds?: string[], signal?: AbortSignal|null, checkLatest?: boolean }} [opts]
 * @returns {Promise<{ targets: Array<Record<string, any>>, failedKinds: string[], uncheckedKinds: string[] }>}
 */
export async function scanExtraUpdateTargets(opts = {}) {
  const kinds = (Array.isArray(opts.kinds) ? opts.kinds : EXTRA_KINDS).filter((k) => EXTRA_KINDS.includes(k));
  const checkLatest = opts.checkLatest !== false;
  const failed = new Set();
  const unchecked = new Set();
  const results = await Promise.all(
    kinds.map((k) =>
      SCANNERS[k]({ signal: opts.signal || null, checkLatest, onCheckFailed: () => unchecked.add(k) }).catch(() => {
        failed.add(k);
        return [];
      })
    )
  );
  const targets = results.flat();
  if (checkLatest) {
    for (const t of targets) {
      if (t.latestCheckFailed) {
        // The version helper may return stale cache data after a failed registry request.
        t.updateStatus = 'unknown';
        unchecked.add(t.kind);
      }
    }
  }
  return {
    targets,
    failedKinds: kinds.filter((k) => failed.has(k)),
    uncheckedKinds: kinds.filter((k) => unchecked.has(k) && !failed.has(k)),
  };
}

/** Accept either the `{ targets, failedKinds }` scan result or a plain target array (test doubles). */
export function normalizeExtraScan(res) {
  if (Array.isArray(res)) return { targets: res, failedKinds: [], uncheckedKinds: [] };
  const kindsOf = (v) => (Array.isArray(v) ? v.filter((k) => typeof k === 'string') : []);
  return {
    targets: Array.isArray(res?.targets) ? res.targets : [],
    failedKinds: kindsOf(res?.failedKinds),
    uncheckedKinds: kindsOf(res?.uncheckedKinds),
  };
}

/**
 * Find targets matching a parsed id (`{ kind, id }` from `parseUpdateTargetId`).
 * @param {Array<Record<string, any>>} targets
 * @param {{ kind: string|null, id: string }} parsed
 */
export function matchExtraUpdateTargets(targets, parsed) {
  if (!parsed?.id) return [];
  return (Array.isArray(targets) ? targets : []).filter(
    (t) => (!parsed.kind || t.kind === parsed.kind) && updateTargetAliases(t).has(parsed.id)
  );
}

/** True when `--all` should run this target: outdated, not ignored or pinned, and with a command. */
export function isAutoUpdatable(t) {
  return Boolean(t && !t.ignored && !t.pinnedVersion && t.updateStatus === 'outdated' && t.updateAction?.cmd);
}

/** Keep one batch action per installed package. Named updates still see every scanned ID. */
export function uniqueBatchUpdates(targets, platform = process.platform) {
  const isWin = platform === 'win32';
  const paths = isWin ? path.win32 : path.posix;
  const seen = new Set();
  return targets.filter((t) => {
    const { cmd, args = [], cwd } = t.updateAction;
    const source = t.packageManager || t.osPackageManager || t.source;
    const manager = source === 'brew' ? 'homebrew' : source;
    const pkg = t.packageName || t.osPackageName || (manager === 'npm' && t.npmPkg);
    const filename = paths.basename(cmd);
    const executable = isWin ? filename.toLowerCase().replace(/\.(?:cmd|exe)$/, '') : filename;
    const managerCommand = manager === 'homebrew' ? 'brew' : manager;
    if (!pkg || !PACKAGE_MANAGERS.has(manager) || executable !== managerCommand) return true;
    let root = cwd || t.installRoot || t.npmPrefix || t.packageDir || t.activeDir || (t.activePath && paths.dirname(t.activePath));
    let scope = cwd ? 'local' : 'global';
    if (manager === 'homebrew') {
      root = t.brewPrefix || (paths.isAbsolute(cmd) && paths.dirname(paths.dirname(cmd)));
      scope = args.includes('--cask') ? 'cask' : 'formula';
    } else if (manager === 'npm' && args.includes('-g')) {
      const index = args.indexOf('--prefix');
      if (index >= 0) {
        root = args[index + 1];
      } else if (!isWin && t.activeDir && paths.basename(t.activeDir) === 'bin' && !t.installRoot && !t.npmPrefix) {
        root = paths.dirname(t.activeDir);
      }
    } else if (manager === 'scoop') {
      scope = args.includes('--global') ? 'global' : 'user';
    }
    if (!root || !paths.isAbsolute(root)) return true;
    const packageName = manager === 'scoop' || manager === 'winget' ? pkg.toLowerCase() : pkg;
    const normalizedRoot = paths.resolve(root);
    const key = JSON.stringify([manager, packageName, isWin ? normalizedRoot.toLowerCase() : normalizedRoot, scope]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** True when `--all` should list this target as a manual update. */
export function isManualUpdate(t) {
  return Boolean(t && !t.ignored && !t.pinnedVersion && t.updateStatus === 'outdated' && !t.updateAction?.cmd);
}

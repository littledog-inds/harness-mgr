// #633: Trust catalog IDs and current host inventory. A diagnostic is never a command source.
import fs from 'node:fs';
import path from 'node:path';
import { HARNESS_CATALOG } from '../catalog.js';
import { redactDoctorText } from '../doctor-tier3.js';

const confirmTier = 'confirm-with-diff';
const manualTier = 'manual-guided';
const hostPlans = new WeakMap();
const directManagers = new Set(['npm', 'uv', 'brew', 'winget', 'cargo', 'pipx']);
const isArch = (kind) => kind === 'arch' || kind === 'arch-mismatch';
const catalogHarness = (id) => HARNESS_CATALOG.find((h) => h.id === id || h.commands.includes(id));

function directInstall(harness, platform) {
  if (!harness || !harness.platforms.includes(platform)) return null;
  const candidates = [platform === 'darwin' && harness.installMac, harness.defaultInstall];
  for (const action of candidates) {
    if (!directManagers.has(action?.cmd)) continue;
    if (action.cmd === 'winget' && platform !== 'win32') continue;
    if (action.cmd === 'brew' && platform !== 'darwin') continue;
    return action;
  }
  // Some built-in harnesses also publish an npm installer for their supported hosts.
  const pkg = harness.npmPackages?.[0];
  return pkg ? { cmd: 'npm', args: ['install', '-g', pkg + '@latest'] } : null;
}

function directArchAction(harness) {
  const act = harness?.fixArchAction;
  // A local npm reinstall requires running npm from the package directory, where
  // project npm configuration can alter the command. Leave those installs guided.
  return act?.cmd && !act.cwd && !act.isCheckOnly && directManagers.has(act.cmd) ? act : null;
}

export function installFindingTier(item) {
  if (isArch(item?.kind)) {
    return catalogHarness(item.harness?.id) && directArchAction(item.harness) ? confirmTier : null;
  }
  if (item?.kind === 'project-harness-missing') {
    return directInstall(catalogHarness(item.harness), process.platform) ? confirmTier : null;
  }
  if (item?.kind === 'project-mcp-missing') return item.canSyncMcp ? confirmTier : null;
  return null;
}

async function readHost(id, opts) {
  const scan = opts.scanHostHarnesses || (await import('../scanner.js')).scanHostHarnesses;
  const inventory = await scan({
    onlyIds: [id], config: {}, useCachedInstalledOnly: true, skipCacheWrite: true,
    signal: opts.signal, discoveryRoots: opts.discoveryRoots, cacheDir: opts.cacheDir,
  });
  opts.signal?.throwIfAborted();
  return inventory?.harnesses?.find((h) => h.id === id);
}

async function hostState(item, cwd, opts) {
  const arch = isArch(item.kind);
  const h = catalogHarness(arch ? item.harness?.id : item.harness);
  if (!h) return { reason: 'No built-in installer matches the harness.' };
  let minVersion = null;
  if (!arch) {
    const { discoverProjectManifest } = await import('../project-manifest.js');
    const manifest = discoverProjectManifest(cwd);
    const requirement = manifest.manifest?.harnesses.find((r) => r.id === item.harness);
    if (!requirement) {
      return { reason: 'The project no longer requests this harness.' };
    }
    minVersion = requirement.minVersion;
  }
  const current = await readHost(h.id, opts);
  if (!current) return { reason: 'The host scan did not return the requested harness.' };
  if (!arch && current.installed && minVersion) {
    const { compareSemverSafe } = await import('../project-manifest.js');
    const cmp = compareSemverSafe(current.installedVersion, minVersion);
    if (cmp === null) return { reason: `The harness is installed, but Doctor could not confirm its minimum version ${minVersion}.` };
    if (cmp < 0) return { reason: `The installed harness is below the required minimum version ${minVersion}. Run Doctor again.` };
  }
  if (arch ? !current.archMismatch || !current.installed : current.installed) {
    return { satisfied: true, reason: 'The requested harness state is already present.' };
  }
  const action = arch ? directArchAction(current) : directInstall(h, opts.platform || process.platform);
  if (!action) return { reason: 'This install needs a manual command on this host.' };
  const args = action.args || [];
  if (arch && action.cmd === 'npm' && !h.npmPackages?.some((pkg) => args.at(-1) === pkg + '@latest')) {
    return { reason: 'The installed npm package differs from the built-in harness catalog.' };
  }
  if (arch) {
    const { collectExcludedCheckoutDirs, isPathInsideExcludedCheckout } = await import('../mux/detect.js');
    const win = (opts.platform || process.platform) === 'win32';
    const roots = collectExcludedCheckoutDirs({ ...opts, cwd, processCwd: process.cwd() }, fs, win);
    const paths = [current.activePath, current.packageDir, current.npmPrefix];
    if (paths.some((p) => p && isPathInsideExcludedCheckout(p, roots, fs, win))) {
      return { reason: 'The harness install belongs to the checkout.' };
    }
  }
  const { resolveStandaloneInstallerCommand } = await import('../utilities.js');
  const executable = resolveStandaloneInstallerCommand(action.cmd, { ...opts, cwd, processCwd: process.cwd() });
  if (!executable.ok) return { reason: 'The installer executable is unavailable outside the checkout.' };
  const signature = JSON.stringify([h.id, minVersion, current.activePath, current.hostArch, executable.path, args]);
  return { h, current, action, executable, signature, minVersion };
}

export async function planInstallFinding(item, opts, io) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const base = { kind: item.kind, key: item.key, title: item.title, fixTier: confirmTier, installFinding: true };
  if (item.kind === 'project-mcp-missing') {
    const { discoverProjectManifest, manifestMcpRequirementKey, collectManifestMcpCandidates, isManifestMcpRequirementSatisfied, buildActiveProjectDirs } =
      await import('../project-manifest.js');
    const { collectRepoMcpServersInChain } = await import('../project-audit.js');
    const { syncMcpConfigs, missingMcpSyncSpec, readProjectMcpSource } = await import('../sync/mcp-sync.js');
    const liveRequirement = () => {
      const manifest = discoverProjectManifest(cwd);
      return { root: manifest.projectRoot, top: manifest.gitRoot || manifest.projectRoot, req: manifest.manifest?.mcp.find((r) => manifestMcpRequirementKey(r) === item.key) };
    };
    const { root, top, req } = liveRequirement();
    const skip = { ...base, ok: true, status: 'skipped', fixTier: manualTier, reason: 'No matching active and safe canonical project MCP entry.' };
    if (!root || !req) return skip;
    const repoServers = () => collectRepoMcpServersInChain(cwd, { projectRoot: root, topDir: top });
    const { scanHarnessConfigsAndMcps } = await import('../ecosystem/mcp.js');
    const activeProjectDirs = buildActiveProjectDirs({ cwd, projectRoot: root, gitRoot: top });
    const satisfied = (requirement, servers) => {
      const ecosystemMcpServers = requirement.scope === 'any' ? scanHarnessConfigsAndMcps({ opts }).mcpServers : [];
      return isManifestMcpRequirementSatisfied(requirement, collectManifestMcpCandidates({
        repoMcpServers: servers, ecosystemMcpServers, activeProjectDirs,
      }));
    };
    const servers = repoServers();
    if (satisfied(req, servers)) {
      return { ...base, ok: true, status: 'noop', reason: 'The project already configures this MCP server.' };
    }
    const spec = await syncMcpConfigs({ projectRoot: root, missingRequirement: req, repoServers: servers });
    if (!spec) return skip;
    const validate = () => {
      const live = liveRequirement();
      if (!live.req || live.root !== root || live.top !== top) return false;
      const current = repoServers();
      if (satisfied(live.req, current)) return false;
      const next = missingMcpSyncSpec(root, live.req, readProjectMcpSource(root), current);
      return next?.path === spec.path && next.sourcePath === spec.sourcePath && next.sourceHash === spec.sourceHash;
    };
    const textPlan = io.planText(item, opts, { ...spec, root, validate, allowMissing: true, createParent: true,
      summary: `Add ${redactDoctorText(req.name, opts)} to ${path.relative(root, spec.path)} from the canonical project MCP config.` });
    if (textPlan && textPlan.status === 'planned') {
      textPlan.serverName = req.name;
      textPlan.workspaceScoped = true;
      textPlan.projectRoot = root;
    }
    return textPlan;
  }

  const state = await hostState(item, cwd, opts);
  if (!state.action) return { ...base, ok: true, status: state.satisfied ? 'noop' : 'skipped', reason: state.reason };
  const summary = redactDoctorText([state.action.cmd, ...state.action.args].join(' '), opts);
  const plan = { ...base, ok: true, status: 'planned', summary,
    previewLines: [summary, 'Back up harness settings before the installer runs. The package manager controls binaries.'] };
  const finding = { kind: item.kind, harness: isArch(item.kind) ? { id: state.h.id } : item.harness };
  hostPlans.set(plan, { item: finding, cwd, signature: state.signature });
  return plan;
}

/**
 * @feature subprocess
 * @boundary Runs the rechecked catalog installer outside the checkout after a #259 settings snapshot.
 */
export async function applyInstallFinding(plan, opts) {
  const tx = hostPlans.get(plan);
  const fail = (error, backupId = null) => ({ ...plan, ok: false, status: 'failed', error, backupId });
  if (!tx || plan.kind !== tx.item.kind) return fail('Run Doctor again to create a current install plan.');
  if (opts.dryRun) return plan;
  const { isOfflineMode } = await import('../net.js');
  if (isOfflineMode({ env: opts.env, offline: opts.offline })) return fail('Offline mode disables package installs.');
  const recheck = async () => {
    const state = await hostState(tx.item, tx.cwd, opts);
    if (state.satisfied) return { stop: { ...plan, ok: true, status: 'noop', reason: state.reason } };
    if (state.signature !== tx.signature) return { stop: fail(state.reason || 'The install changed since preview. Run Doctor again.') };
    return { state };
  };
  let live = await recheck();
  if (live.stop) return live.stop;
  const { harnessBackupTargetsAsync, snapshotBeforeMutation } = await import('../auto-backup.js');
  const targets = await harnessBackupTargetsAsync([live.state.h.id], opts);
  const keepIds = [...new Set([...(Array.isArray(opts.keepSnapshotIds) ? opts.keepSnapshotIds : []), ...(opts.batches?.keepSnapshotIds instanceof Set ? opts.batches.keepSnapshotIds : [])])];
  const backup = await (opts.snapshotBeforeMutation || snapshotBeforeMutation)(
    'doctor-fix-' + plan.kind,
    targets,
    { ...opts, ...(keepIds.length > 0 ? { keepSnapshotIds: keepIds } : {}) }
  );
  if (backup?.backupId && opts.batches?.keepSnapshotIds instanceof Set) opts.batches.keepSnapshotIds.add(backup.backupId);
  if (!backup.ok) return fail('The harness settings backup failed. The installer did not run.');
  live = await recheck();
  if (live.stop) return { ...live.stop, backupId: backup.backupId };
  const { h, current, action, executable, minVersion } = live.state;
  const arch = isArch(plan.kind);
  const updater = await import('../updater.js');
  const run = arch ? opts.fixHarnessArch || updater.fixHarnessArch : opts.installDiscoverHarness || updater.installDiscoverHarness;
  const trustedAction = { ...action, cmd: executable.path, cwd: executable.cwd };
  const target = { id: h.id, name: h.name, hostArch: current.hostArch, [arch ? 'fixArchAction' : 'defaultInstall']: trustedAction };
  const onLine = (line, isErr, meta) => opts.onLine?.(redactDoctorText(line, opts), isErr, meta);
  const res = await run(target, onLine, {
    signal: opts.signal, offline: opts.offline, env: executable.env, cwd: executable.cwd,
  });
  if (!res?.ok) return fail('The package manager failed to install the harness.', backup.backupId);
  const after = await readHost(h.id, opts);
  if (minVersion) {
    const { compareSemverSafe } = await import('../project-manifest.js');
    let cmp = compareSemverSafe(after?.installedVersion, minVersion);
    if (cmp === null && after?.installed && path.isAbsolute(after.activePath || '')) {
      const { probeUtilityVersionAsync, resolveStandaloneInstallerCommand } = await import('../utilities.js');
      const trusted = resolveStandaloneInstallerCommand(after.activePath, { ...opts, cwd: tx.cwd, processCwd: process.cwd() });
      if (trusted.ok && trusted.path) {
        const version = await probeUtilityVersionAsync(trusted.path, {
          env: trusted.env, cwd: trusted.cwd, signal: opts.signal, skipPackageVersion: true,
        });
        cmp = compareSemverSafe(version, minVersion);
      }
    }
    if (cmp === null || cmp < 0) return fail('The host scan could not confirm the minimum harness version.', backup.backupId);
  }
  if (!after?.installed || (arch && after.archMismatch !== false)) {
    return fail('The installer exited successfully, but the host scan did not find the requested state.', backup.backupId);
  }
  return { ...plan, ok: true, status: 'applied', backupId: backup.backupId, settingsBackupOnly: true, message: 'The host scan found the requested harness state.' };
}

// `hm uninstall <id>` core (#614), shared by the CLI and the TUI: plan what an uninstall removes,
// then apply it after one #259 pre-mutation backup. Covers catalog MCP servers (harness config
// entries + package), skills (canonical copy + harness links + lock entries), utilities/LSPs
// (owning package manager), and desktop apps and harnesses (#637, owning manager after a backup
// of the harness config). Commands run with `shell: false` through `runStreamingCommand`.

import os from 'node:os';
import path from 'node:path';
import {
  applyMcpUninstallPlan,
  catalogMcpNames,
  mcpHarnessesStillRegistered,
  planMcpUninstall,
} from './mcp-install.js';
import {
  applySkillUninstallPlan,
  installedSkillNamesForEntry,
  isSafeSkillName,
  planSkillUninstall,
  publicSkillPlan,
  skillPlanHasWork,
  skillUninstallExtraRoots,
} from './skill-uninstall.js';
import { planAppUninstall, planHarnessUninstall } from './uninstall-targets.js';

export const UNINSTALL_KINDS = Object.freeze(['mcp', 'skill', 'utility', 'lsp', 'app', 'harness']);
const HARNESS_KINDS = new Set(['cli', 'tui', 'harness']);

const HM_IDS = new Set(['hm', 'harness-mgr', 'util-hm', 'util-harness-mgr']);
const CMD_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

/** The uninstall kind of a Discover/catalog item, or null when `hm uninstall` does not handle it. */
export function uninstallKindOf(item) {
  const kind = item?.discoverKind || item?._kind || null;
  if (HARNESS_KINDS.has(kind)) return 'harness';
  return UNINSTALL_KINDS.includes(kind) ? kind : null;
}

/** Why hm refuses to uninstall `item`, or null. hm never removes itself. */
export function uninstallRefusal(item) {
  const id = String(item?.id || '').toLowerCase();
  const cmds = [item?.checkCmd, ...(Array.isArray(item?.commands) ? item.commands : [])].map((c) => String(c || '').toLowerCase());
  if (HM_IDS.has(id) || item?.npmPkg === 'harness-mgr' || cmds.includes('hm')) {
    return 'hm does not uninstall itself; use your package manager (for example `npm uninstall -g harness-mgr`).';
  }
  if (!uninstallKindOf(item)) {
    const kind = item?.discoverKind || item?._kind || 'item';
    return `hm uninstall removes MCP servers, skills, utilities, LSPs, desktop apps and harnesses only; "${item?.id}" is a ${kind}. Use its own uninstaller.`;
  }
  return null;
}

const tildify = (p, home) => {
  const rel = path.relative(home, p);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `~/${rel.replaceAll('\\', '/')}` : p;
};

/**
 * Find the installed command of `item` and the package manager that owns it.
 *
 * @param {any} item
 * @param {{ homeDir?: string, platform?: string, pathEnv?: string, resolveCommand?: (cmd: string) => string | null, classify?: (p: string) => string | null }} [opts]
 */
export async function planPackageUninstall(item, opts = {}) {
  const home = path.resolve(opts.homeDir || os.homedir());
  const cmds = [
    item?.checkCmd,
    ...(Array.isArray(item?.altCmds) ? item.altCmds : []),
    item?.mcpConfig?.transport === 'stdio' ? item.mcpConfig.command : null,
    ...(Array.isArray(item?.commands) ? item.commands : []),
  ].filter((c, i, all) => typeof c === 'string' && CMD_NAME_RE.test(c) && all.indexOf(c) === i);
  const { classifyUtilitySource, buildUtilityUninstallAction } = await import('./utilities.js');
  if (item?.id === 'util-rex-server') {
    const { planRexServerPackageUninstall } = await import('./utility-rex.js');
    return planRexServerPackageUninstall(item, opts, { tildify, classifyUtilitySource, buildUtilityUninstallAction });
  }
  let resolve = opts.resolveCommand;
  if (!resolve) {
    const { resolveCommandOnPath } = await import('./ecosystem/shared.js');
    resolve = (cmd) => resolveCommandOnPath(cmd, opts.pathEnv !== undefined ? { pathEnv: opts.pathEnv } : {});
  }
  let activePath = null;
  let command = null;
  for (const cmd of cmds) {
    activePath = resolve(cmd);
    if (activePath) {
      command = cmd;
      break;
    }
  }
  if (!activePath) return { status: 'not-found', command: cmds[0] || null, source: null, path: null, action: null, reason: 'no installed command found on PATH' };
  const shown = tildify(activePath, home);
  const source = opts.classify
    ? opts.classify(activePath)
    : classifyUtilitySource(activePath, path.dirname(activePath), true, null, { platform: opts.platform, npmPkg: item?.npmPkg });
  const action = buildUtilityUninstallAction(item, source, { activePath, ...(opts.platform ? { platform: opts.platform } : {}) });
  if (!action) {
    return { status: 'manual', command, source, path: shown, action: null, reason: `${shown} is managed by ${source || 'an unknown owner'}; remove it with that tool`, _activePath: activePath };
  }
  return { status: 'uninstall', command, source, path: shown, action, reason: `runs \`${action.label}\``, _activePath: activePath };
}

/**
 * Everything `hm uninstall` would do for `item`. Reads only.
 *
 * @param {any} item
 * @param {{ harnessIds?: string[] | null, keepPackage?: boolean, homeDir?: string, platform?: string, pathEnv?: string, resolveCommand?: (cmd: string) => string | null, classify?: (p: string) => string | null, skillNames?: string[], scanDesktop?: () => Promise<any>, fs?: any, brewPrefixes?: string[], realpathSync?: (p: string) => string }} [opts]
 */
export async function planUninstall(item, opts = {}) {
  const kind = uninstallKindOf(item) || (Array.isArray(opts.skillNames) ? 'skill' : null);
  const base = { id: item?.id || null, name: item?.name || item?.id || null, kind, mcp: null, skills: null, package: null, app: null, backupHarnessIds: null };
  const homeOpt = opts.homeDir ? { homeDir: opts.homeDir } : {};
  if (kind === 'app' || kind === 'harness') {
    const res = kind === 'app' ? await planAppUninstall(item, opts) : await planHarnessUninstall(item, opts, planPackageUninstall);
    const pkg = opts.keepPackage ? { status: 'kept', reason: 'kept (--keep-package)', action: null, source: null, path: null, command: null } : res.package;
    return { ...base, name: res.name || base.name, app: res.app || null, package: pkg, backupHarnessIds: res.backupHarnessIds, hasWork: pkg.status === 'uninstall' };
  }
  if (kind === 'skill') {
    const names = Array.isArray(opts.skillNames) ? opts.skillNames.filter(isSafeSkillName) : installedSkillNamesForEntry(item, homeOpt);
    const skills = planSkillUninstall(names, { ...homeOpt, ...(opts.platform ? { platform: opts.platform } : {}) });
    return { ...base, skills, hasWork: skillPlanHasWork(skills) };
  }
  let mcp = null;
  let keepReason = opts.keepPackage ? 'kept (--keep-package)' : null;
  if (kind === 'mcp') {
    mcp = planMcpUninstall(item, { ...homeOpt, ...(opts.harnessIds ? { harnessIds: opts.harnessIds } : {}) });
    const failed = mcp.targets.filter((t) => t.status === 'error').map((t) => t.id);
    // A harness hm cannot update still starts the server, so its package stays (applyUninstall agrees).
    if (!keepReason && failed.length) keepReason = `kept: ${failed.join(', ')} config cannot be updated`;
    if (!keepReason) {
      // A package other harnesses still start must stay installed.
      const removing = new Set(mcp.targets.filter((t) => t.status === 'remove').map((t) => t.absPath));
      const others = mcpHarnessesStillRegistered(mcp.names, homeOpt, removing);
      if (others.length) keepReason = `kept: still registered in ${others.join(', ')}`;
    }
  }
  const pkg = keepReason ? { status: 'kept', reason: keepReason, action: null, source: null, path: null, command: null } : await planPackageUninstall(item, opts);
  const hasWork = Boolean(mcp?.targets.some((t) => t.status === 'remove') || pkg.status === 'uninstall');
  return { ...base, mcp, package: pkg, hasWork };
}

/** The plan as plain JSON (no contents, hashes or absolute home paths). */
export function publicUninstallPlan(plan, applied = null) {
  const strip = ({ content: _c, expectedHash: _h, layerHash: _layer, absPath: _a, rootDir: _r, ...rest }) => rest;
  return {
    id: plan.id,
    name: plan.name,
    kind: plan.kind,
    ...(plan.mcp ? { mcp: { names: [...plan.mcp.names], harnesses: (applied?.mcp?.targets || plan.mcp.targets).map(strip) } } : {}),
    ...(plan.skills ? { skills: publicSkillPlan(plan.skills, applied?.skills?.status || null) } : {}),
    ...(plan.app ? { app: (({ _installPath: _p, _appxFamilyName: _family, ...rest }) => rest)(plan.app) } : {}),
    ...(Array.isArray(plan.backupHarnessIds) ? { backup: { harnesses: [...plan.backupHarnessIds] } } : {}),
    ...(plan.package
      ? {
          package: {
            status: applied?.package?.status || plan.package.status,
            command: plan.package.action?.label || null,
            source: plan.package.source,
            path: plan.package.path,
            reason: applied?.package?.reason || plan.package.reason,
          },
        }
      : {}),
  };
}

/**
 * Apply a plan: back up and rewrite harness configs or remove skills, then run the package uninstall.
 * `snapshot(paths)` is the #259 backup; it throws to abort before any change.
 *
 * @feature subprocess
 * @boundary Runs the owning package manager's uninstall command (npm uninstall -g, uv tool uninstall, cargo uninstall, rustup component remove, brew uninstall [--cask], winget uninstall, scoop uninstall, flatpak uninstall --user) resolved outside the current checkout with shell: false, after the harness config and skill removals or harness config backup that follow one pre-mutation backup.
 * @param {Awaited<ReturnType<typeof planUninstall>>} plan
 * @param {{ snapshot: (paths: string[]) => Promise<string | null>, onLine?: (line: string, isErr?: boolean, meta?: any) => void, signal?: AbortSignal | null, homeDir?: string, runCommand?: Function, resolveCommandOutsideCheckout?: Function, resolveCommand?: (cmd: string) => string | null, scanDesktop?: () => Promise<any> }} opts
 */
export async function applyUninstall(plan, opts) {
  const onLine = opts.onLine || (() => {});
  const homeOpt = opts.homeDir ? { homeDir: opts.homeDir } : {};
  const out = { ok: true, backupId: null, mcp: null, skills: null, package: null };
  if (plan.skills) {
    const res = await applySkillUninstallPlan(plan.skills, { snapshot: opts.snapshot, signal: opts.signal || null });
    out.skills = res;
    out.backupId = res.backupId;
    out.ok = res.ok;
    for (const [name, status] of res.status) onLine(`${name}: ${status}`, status === 'error');
    for (const e of res.errors) onLine(`${e.path}: ${e.reason}`, true);
    return out;
  }
  if (plan.mcp) {
    const res = await applyMcpUninstallPlan(plan.mcp, { snapshot: opts.snapshot, signal: opts.signal || null, ...homeOpt });
    out.mcp = res;
    out.backupId = res.backupId;
    for (const t of res.targets.filter((x) => x.status !== 'absent')) onLine(`${t.label}: ${t.status} (${t.path}: ${t.reason})`, t.status === 'error');
    if (!res.ok) {
      // A harness that could not be updated still starts the server: keep its package.
      out.ok = false;
      out.package = { status: 'kept', reason: 'kept: a harness config was not updated' };
      return out;
    }
  }
  const pkg = plan.package;
  if (!pkg || pkg.status !== 'uninstall') {
    out.package = { status: pkg?.status || 'none', reason: pkg?.reason || null };
    return out;
  }
  if (Array.isArray(plan.backupHarnessIds)) {
    // Apps and harnesses (#637): back up the linked harness config before the package manager runs.
    const { harnessBackupTargetsAsync } = await import('./auto-backup.js');
    const targets = plan.backupHarnessIds.length ? await harnessBackupTargetsAsync(plan.backupHarnessIds, homeOpt) : [];
    out.backupId = await opts.snapshot(targets);
  }
  opts.signal?.throwIfAborted();
  const run = await runPackageAction(pkg.action, { ...opts, onLine });
  if (plan.kind === 'app') {
    out.package = run.ok ? await verifyAppRemoved(plan, pkg, opts) : packageRunFailure(run, pkg);
    out.ok = out.package.status === 'uninstalled';
    if (out.package.status === 'error') onLine(out.package.reason, true);
    return out;
  }
  // rustup keeps its proxy in ~/.cargo/bin after `component remove`, so only the exit code counts there.
  const checkPath = run.ok && path.basename(pkg.action.cmd) !== 'rustup';
  const still = checkPath ? (opts.resolveCommand || (await defaultResolver()))(pkg.command) : null;
  const home = path.resolve(opts.homeDir || os.homedir());
  out.package = !run.ok
    ? packageRunFailure(run, pkg)
    : still && path.resolve(still) === path.resolve(pkg._activePath || '')
      ? { status: 'error', reason: `${pkg.path} is still there after \`${pkg.action.label}\`` }
      : { status: 'uninstalled', reason: `ran \`${pkg.action.label}\``, ...(still ? { note: `another ${pkg.command} remains at ${tildify(still, home)}` } : {}) };
  out.ok = out.package.status === 'uninstalled' && out.ok;
  if (out.package.status === 'error') onLine(out.package.reason, true);
  return out;
}

const packageRunFailure = (run, pkg) => ({
  status: run.cancelled ? 'cancelled' : 'error',
  reason: run.error || `\`${pkg.action.label}\` exited with code ${run.code}`,
});

/** Exit 0 is not proof: rescan and check the app is gone. */
async function verifyAppRemoved(plan, pkg, opts) {
  const scan = opts.scanDesktop || (async () => (await import('./desktop.js')).scanDesktopApps({ cliCompanions: false }));
  let still = false;
  try {
    const res = await scan();
    if (!res || res.aborted) throw new Error('the desktop scan did not finish');
    // An MSIX app is only provably gone when the rescan could query MSIX packages.
    if (plan.app?.source === 'MSIX Store' && res.appxAvailable === false) throw new Error('the MSIX package query was unavailable');
    const copies = (res.installed || []).filter((a) => String(a.id).toLowerCase() === plan.app?.desktopId && !a.headless);
    const removed = plan.app?._installPath || null;
    // MSIX paths change across versions and metadata sources. Distinct
    // package families can share a desktop ID. Fail closed if either is unknown.
    still = copies.some((a) => {
      if (plan.app?.source !== 'MSIX Store' || a.source !== 'MSIX Store') return !removed || a.installPath === removed;
      const family = plan.app._appxFamilyName;
      return !family || !a.appxFamilyName || family.toLowerCase() === a.appxFamilyName.toLowerCase();
    });
    const other = !still && copies.find((a) => a.installPath);
    if (other) return { status: 'uninstalled', reason: `ran \`${pkg.action.label}\``, note: `another copy remains at ${other.installPath}` };
  } catch (err) {
    // `ran` but unverified: the caller must not report a removal it never checked.
    return { status: 'error', reason: `ran \`${pkg.action.label}\`, but could not rescan to confirm the removal (${err?.message || err})` };
  }
  return still
    ? { status: 'error', reason: `${plan.app?.installPath || plan.name} is still there after \`${pkg.action.label}\`` }
    : { status: 'uninstalled', reason: `ran \`${pkg.action.label}\`` };
}

async function defaultResolver() {
  const { resolveCommandOnPath } = await import('./ecosystem/shared.js');
  return (cmd) => resolveCommandOnPath(cmd);
}

/** Resolve the package manager outside the active checkout, then run it with `shell: false`. */
async function runPackageAction(action, opts) {
  let cmd = action.cmd;
  let cwd;
  let env;
  if (!path.isAbsolute(cmd)) {
    const resolver = opts.resolveCommandOutsideCheckout || (await import('./utilities.js')).resolveStandaloneInstallerCommand;
    const safe = resolver(cmd, opts.homeDir ? { homeDir: opts.homeDir } : {});
    if (!safe?.ok || !safe.path) {
      const error = safe?.error || `Refused to run "${cmd}" from inside the current project checkout.`;
      opts.onLine(error, true);
      return { ok: false, code: 1, error };
    }
    cmd = safe.path;
    cwd = safe.cwd;
    env = safe.env;
  }
  const runner = opts.runCommand || (await import('./updater.js')).runStreamingCommand;
  opts.onLine(`$ ${action.label}`, false, { stream: 'meta', isCommandEcho: true });
  return runner(cmd, action.args, { onLine: opts.onLine, signal: opts.signal || null, ...(cwd ? { cwd } : {}), ...(env ? { env } : {}) });
}

/**
 * The #259 snapshot for uninstall. It throws when the backup fails, so nothing changes.
 *
 * @param {AbortSignal | null | undefined} signal
 * @param {{ homeDir?: string, backupDir?: string, extraAllowedRoots?: string[] }} [opts]
 * @returns {(paths: string[]) => Promise<string | null>}
 */
export function requiredUninstallSnapshot(signal, opts = {}) {
  return async (paths) => {
    const { snapshotBeforeMutation } = await import('./auto-backup.js');
    const extraAllowedRoots = Array.isArray(opts.extraAllowedRoots) && opts.extraAllowedRoots.length > 0 ? opts.extraAllowedRoots : undefined;
    const res = await snapshotBeforeMutation('uninstall', paths, {
      ...(signal ? { signal } : {}),
      ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
      ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
      ...(extraAllowedRoots ? { extraAllowedRoots } : {}),
    });
    signal?.throwIfAborted();
    if (!res.ok) {
      throw Object.assign(new Error(`Pre-mutation backup failed (${res.error || 'unknown error'}); nothing was removed.`), { code: 'PRE_BACKUP_FAILED' });
    }
    return res.backupId;
  };
}

/**
 * Plan, back up and apply in one call, streaming lines (TUI uninstall flow).
 *
 * @feature config-writes
 * @boundary Uninstalls one catalog MCP server, skill, utility, LSP, desktop app or harness after a required pre-mutation backup; refuses hm itself.
 * @param {any} item
 * @param {(line: string, isErr?: boolean, meta?: any) => void} onLine
 * @param {{ signal?: AbortSignal | null, homeDir?: string, keepPackage?: boolean, harnessIds?: string[] | null, skillNames?: string[], snapshot?: (paths: string[]) => Promise<string | null>, resolveCommand?: (cmd: string) => string | null, classify?: (p: string) => string | null, runCommand?: Function, resolveCommandOutsideCheckout?: Function, platform?: string, scanDesktop?: () => Promise<any> }} [opts]
 */
export async function runUninstall(item, onLine = () => {}, opts = {}) {
  const refusal = Array.isArray(opts.skillNames) ? null : uninstallRefusal(item);
  if (refusal) {
    onLine(refusal, true);
    return { ok: false, code: 1, error: refusal };
  }
  const plan = await planUninstall(item, opts);
  if (!plan.hasWork) {
    const reason = plan.package?.status === 'manual' ? plan.package.reason : `${plan.name} is not installed`;
    onLine(reason, true);
    return { ok: false, code: 1, error: reason };
  }
  onLine(`=== Uninstalling ${plan.name} ===`, false);
  try {
    const extraAllowedRoots = skillUninstallExtraRoots(plan.skills);
    const res = await applyUninstall(plan, {
      snapshot: opts.snapshot || requiredUninstallSnapshot(opts.signal, { homeDir: opts.homeDir, extraAllowedRoots }),
      onLine,
      signal: opts.signal || null,
      homeDir: opts.homeDir,
      resolveCommand: opts.resolveCommand,
      runCommand: opts.runCommand,
      resolveCommandOutsideCheckout: opts.resolveCommandOutsideCheckout,
      scanDesktop: opts.scanDesktop,
    });
    if (res.backupId) onLine(`Backup: ${res.backupId} (restore with \`hm backup restore ${res.backupId}\`)`, false);
    if (res.package && res.package.status !== 'none') onLine(`Package: ${res.package.status}${res.package.reason ? ` (${res.package.reason})` : ''}`, res.package.status === 'error');
    return { ok: res.ok, code: res.ok ? 0 : 1, backupId: res.backupId };
  } catch (err) {
    if (opts.signal?.aborted || err?.name === 'AbortError') return { ok: false, cancelled: true, code: 130, error: 'Cancelled' };
    const error = String(err?.message || err);
    onLine(error, true);
    return { ok: false, code: 1, error };
  }
}

export { catalogMcpNames };

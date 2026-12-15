// Doctor fixers: unwired and broken LSP fixers.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { isPathInsideDir } from '../../fs-safe.js';
import { planLspUnwiredFixImpl } from '../fix-lsp-unwired.js';
import { applyInstallFix, planInstallFix, resolveCatalogInstallForItem } from './install.js';
import { FIX_TIERS, UTILITIES_MOD_URL, buildRedactedUnifiedDiff, invokeBackupStrict, loadLazyMod } from './shared.js';

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 4b: lsp-unwired + lsp-broken repair (#631)
// ═════════════════════════════════════════════════════════════════════════════

const LSP_INSTALL_MOD_URL = new URL('../../lsp-install.js', import.meta.url);
const LSPS_MOD_URL = new URL('../../ecosystem/lsps.js', import.meta.url);
const LSP_WIRING_MOD_URL = new URL('../../ecosystem/lsp-wiring.js', import.meta.url);

/** A snapshot callback for `applyLspInstallPlan` that uses the Doctor's strict backup (#259). */
function lspDoctorSnapshot(action, opts) {
  return async (paths) => {
    if (paths.length === 0) return null;
    const backup = await invokeBackupStrict(action, paths, opts);
    if (!backup.ok) throw new Error(`Aborted: ${backup.error}`);
    return backup.backupId;
  };
}

function lspUnwiredHarnessIds(item, lspInstall) {
  return (Array.isArray(item?.missingHarnesses) ? item.missingHarnesses : []).filter((id) => lspInstall.LSP_INSTALL_HARNESS_IDS.includes(id));
}

export async function planLspUnwiredFix(item, opts = {}) {
  const lspInstall = await loadLazyMod('lspInstall', LSP_INSTALL_MOD_URL);
  return planLspUnwiredFixImpl(item, opts, {
    lspInstall,
    buildRedactedUnifiedDiff,
    FIX_TIERS,
    harnessIds: lspUnwiredHarnessIds(item, lspInstall),
  });
}

/**
 * @feature config-writes
 * @boundary Adds a catalog language server to the OpenCode and Claude Code LSP configs after a strict pre-mutation backup; never replaces a different existing entry.
 */
export async function applyLspUnwiredFix(plan, opts = {}) {
  const lspInstall = await loadLazyMod('lspInstall', LSP_INSTALL_MOD_URL);
  const { getCatalogLspWiring } = await loadLazyMod('lspWiring', LSP_WIRING_MOD_URL);
  const item = plan.item || {};
  const lsp = item.lsp || {};
  const harnessIds = lspUnwiredHarnessIds(item, lspInstall);
  // Plan again: the files may have changed since the preview.
  const fresh = lspInstall.planLspInstall({ id: lsp.id, name: lsp.name }, { harnessIds, homeDir: opts.homeDir, env: opts.env, platform: opts.platform, cwd: opts.cwd });
  if (!fresh.ok) return { ...plan, ok: false, status: 'failed', error: fresh.error };
  const writtenPaths = [];
  /** @type {Record<string, string>} */
  const writtenHashes = {};
  /** @type {Record<string, number>} */
  const writtenModes = {};
  const isWinPlatform = (opts.platform || process.platform) === 'win32';
  let applied;
  try {
    applied = await lspInstall.applyLspInstallPlan(fresh, {
      signal: opts.signal,
      snapshot: lspDoctorSnapshot('doctor-fix-lsp-unwired', opts),
      onFileWritten: (p, h) => {
        if (!writtenPaths.includes(p)) writtenPaths.push(p);
        writtenHashes[p] = h;
        if (!isWinPlatform) writtenModes[p] = 0o600;
      },
    });
  } catch (err) {
    if (opts.signal?.aborted || err?.name === 'AbortError') throw err;
    return { ...plan, ok: false, status: 'failed', error: String(err?.message || err) };
  }
  const failed = applied.targets.filter((t) => t.status === 'error' || t.status === 'conflict');
  if (failed.length > 0) {
    return { ...plan, ok: false, status: 'failed', backupId: applied.backupId, error: failed.map((t) => `${t.label}: ${t.reason}`).join('; ') };
  }
  const verified = await lspInstall.verifyLspInstall(getCatalogLspWiring(lsp.id)?.command || lsp.command, harnessIds, { homeDir: opts.homeDir, env: opts.env, cwd: opts.cwd });
  const appliedHarnesses = applied.targets.filter((t) => t.status === 'added' || t.status === 'replaced').map((t) => t.id);
  const labels = verified.map((id) => lspInstall.LSP_HARNESS_LABELS[id]).join(', ') || 'no harness';
  return {
    ...plan,
    ok: verified.length > 0,
    status: verified.length > 0 ? 'applied' : 'failed',
    backupId: applied.backupId,
    verifiedHarnesses: verified,
    ...(appliedHarnesses.length > 0 ? { appliedHarnesses } : {}),
    ...(writtenPaths.length ? { targetPaths: writtenPaths, targetPath: writtenPaths[0] } : {}),
    ...(Object.keys(writtenHashes).length ? { afterSha256ByPath: writtenHashes } : {}),
    ...(Object.keys(writtenModes).length ? { afterModeByPath: writtenModes } : {}),
    ...(verified.length > 0 ? { message: `Wired ${lsp.name} into ${labels}${applied.backupId ? ` (backup: ${applied.backupId})` : ''}` } : { error: 'Rescan found the server in no harness config' }),
  };
}

/**
 * A project OpenCode config (not the global one, not OPENCODE_CONFIG) may be committed, so Doctor never
 * writes a machine-specific absolute path into it.
 */
function isProjectLspConfig(lsp, opts) {
  if (lsp?.configFormat !== 'opencode' || !lsp.configPath) return false;
  const home = path.resolve(opts.homeDir || os.homedir());
  const cfg = path.resolve(lsp.configPath);
  const custom = String((opts.env || process.env).OPENCODE_CONFIG || '').trim();
  return path.dirname(cfg) !== path.join(home, '.config', 'opencode') && !(custom && path.resolve(custom) === cfg);
}

/** `env` with the usual toolchain bin directories appended to PATH (installers add them only for new shells). */
async function envWithToolBinDirs(opts) {
  const { getLspExtraBinDirs } = await loadLazyMod('lsps', LSPS_MOD_URL);
  const base = { ...(opts.env || process.env) };
  const key = Object.keys(base).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const isWin = (opts.platform || process.platform) === 'win32';
  const extra = [
    ...getLspExtraBinDirs(path.resolve(opts.homeDir || os.homedir())),
    ...(isWin ? ['C:\\Program Files\\Go\\bin', 'C:\\Program Files\\nodejs'] : ['/usr/local/go/bin', '/opt/homebrew/bin', '/home/linuxbrew/.linuxbrew/bin']),
  ];
  base[key] = [String(base[key] || ''), ...extra].filter(Boolean).join(isWin ? ';' : ':');
  return base;
}

/** The config edit for a configured LSP whose command does not resolve, or null. */
function lspRewriteSpec(lsp, command) {
  if (!lsp?.configPath || !lsp.configKey || lsp.unparsedCommand) return null;
  if (lsp.configFormat !== 'opencode' && lsp.configFormat !== 'claude-plugin') return null;
  return { configPath: lsp.configPath, format: lsp.configFormat, key: lsp.configKey, command };
}

async function findLspReplacementBinary(lsp, opts) {
  const lspInstall = await loadLazyMod('lspInstall', LSP_INSTALL_MOD_URL);
  const { lspCommandBase } = await loadLazyMod('lspWiring', LSP_WIRING_MOD_URL);
  const base = lspCommandBase(lsp?.command);
  if (!base || base === '(unparsed command)') return null;
  const hit = lspInstall.resolveLspBinary({ command: base }, { homeDir: path.resolve(opts.homeDir || os.homedir()), env: opts.env, platform: opts.platform });
  return hit.ok ? hit : null;
}

export async function planLspBrokenFix(item, opts = {}) {
  const lspInstall = await loadLazyMod('lspInstall', LSP_INSTALL_MOD_URL);
  const lsp = item?.lsp || {};
  const home = path.resolve(opts.homeDir || os.homedir());
  // 1. A configured command that points at a missing file, while the binary exists elsewhere: rewrite it.
  const configured = Boolean(lsp.configFormat && lsp.configPath && lsp.configKey) && !lsp.healthError;
  const replacement = configured && !lsp.unparsedCommand ? await findLspReplacementBinary(lsp, opts) : null;
  if (replacement && replacement.command !== lsp.command) {
    const projectCfg = isProjectLspConfig(lsp, opts);
    if (projectCfg && path.isAbsolute(replacement.command)) {
      return {
        kind: 'lsp-broken',
        key: item?.key,
        title: item?.title || 'Repair LSP command',
        fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
        targetPath: lsp.configPath,
        item,
        ok: true,
        status: 'skipped',
        reason: `${lspInstall.tildePath(lsp.configPath, home)} is a project file that may be committed; Doctor does not write a path from this machine into it`,
        remediationSteps: [
          `Put ${path.basename(replacement.path)} on PATH and set the command of lsp.${lsp.configKey} to its bare name, or set the path by hand.`,
        ],
      };
    }
    const spec = lspRewriteSpec(lsp, replacement.command);
    const rw = spec ? lspInstall.planLspCommandRewrite({ ...spec, homeDir: home }) : { ok: false, error: 'unsupported config format' };
    const base = { kind: 'lsp-broken', key: item?.key, title: item?.title || 'Repair LSP command', fixTier: FIX_TIERS.CONFIRM_WITH_DIFF, targetPath: lsp.configPath, item };
    if (!rw.ok) return { ...base, ok: true, status: 'skipped', reason: `Cannot rewrite the command: ${rw.error}` };
    return {
      ...base,
      ok: true,
      status: 'planned',
      fixMode: 'rewrite',
      rewriteSpec: spec,
      installAction: null,
      summary: `Point ${lsp.configKey} at ${rw.after}`,
      previewLines: [
        `Config:  ${rw.path}${projectCfg ? ' (project file)' : ''}`,
        `- command: ${rw.before}`,
        `+ command: ${rw.after}`,
        'Note:    A backup of the config runs first',
      ],
    };
  }
  // 2. Reinstall from the catalog, installing a missing prerequisite (go, uv, npm, cargo) first.
  const plan = /** @type {any} */ (await planInstallFix(item, opts));
  if (plan.status !== 'planned') {
    if (lsp.unparsedCommand) {
      return { ...plan, reason: 'The LSP command could not be parsed; edit it in the config by hand', remediationSteps: [`Open ${lspInstall.tildePath(lsp.configPath || '', home)} and fix the command of "${lsp.configKey}".`] };
    }
    // A custom (non-catalog) server: say how to fix it instead of failing.
    const where = lsp.configPath ? lspInstall.tildePath(lsp.configPath, home) : 'its config';
    const rootKey = lsp.configFormat === 'claude-plugin' ? 'lspServers' : 'lsp';
    return {
      ...plan,
      reason: `${lsp.command || lsp.name} is not in the hm catalog, so Doctor cannot install it`,
      remediationSteps: [
        `Install ${lsp.command || lsp.name} and make sure it is on PATH, then run Doctor again.`,
        ...(lsp.configKey ? [`Or turn this server off: set "disabled": true on ${rootKey}.${lsp.configKey} in ${where}.`] : []),
      ],
    };
  }
  const act = plan.installAction;
  const resolveInstaller =
    typeof opts.resolveInstallerCommand === 'function'
      ? opts.resolveInstallerCommand
      : (await loadLazyMod('utilities', UTILITIES_MOD_URL)).resolveStandaloneInstallerCommand;
  const installer = resolveInstaller(act.cmd, { platform: opts.platform, env: opts.env, homeDir: opts.homeDir, cwd: opts.cwd, processCwd: process.cwd() });
  let prereqAction = null;
  if (!installer.ok) {
    const prereq = await resolveCatalogInstallForItem({ kind: 'toolchain', toolchain: { name: act.cmd } }, opts);
    if (!prereq.installAction?.cmd) {
      return { ...plan, status: 'skipped', reason: `${act.cmd} is needed to run \`${act.label || act.cmd}\`, but it is not installed and hm has no installer for it here` };
    }
    prereqAction = prereq.installAction;
  }
  const rewriteSpec = configured ? lspRewriteSpec(lsp, null) : null;
  return {
    ...plan,
    fixMode: 'install',
    prereqAction,
    rewriteSpec,
    ...(prereqAction
      ? {
          summary: `Install ${act.cmd} via \`${prereqAction.label || prereqAction.cmd}\`, then \`${act.label || act.cmd}\``,
          previewLines: [`Prereq:  ${prereqAction.label || prereqAction.cmd} (${act.cmd} is missing)`, ...plan.previewLines],
        }
      : {}),
  };
}

async function writeLspRewrite(spec, opts) {
  const lspInstall = await loadLazyMod('lspInstall', LSP_INSTALL_MOD_URL);
  const home = path.resolve(opts.homeDir || os.homedir());
  const rw = lspInstall.planLspCommandRewrite({ ...spec, homeDir: home });
  if (!rw.ok) return { ok: false, error: rw.error };
  const backup = await invokeBackupStrict('doctor-fix-lsp-broken', [rw.file.absPath], opts);
  if (!backup.ok) return { ok: false, error: `Aborted: ${backup.error}` };
  const root = isPathInsideDir(rw.file.absPath, home) ? home : path.dirname(rw.file.absPath);
  const res = lspInstall.writeLspConfigFile(root, rw.file, opts.signal);
  if (!res.ok) return { ok: false, error: res.code === 'CONCURRENT_MODIFICATION' ? `${rw.path} changed during the fix; run Doctor again` : String(res.error || res.code) };
  const afterSha256 = crypto.createHash('sha256').update(String(rw.file.content ?? ''), 'utf8').digest('hex');
  const afterMode = (opts.platform || process.platform) !== 'win32' ? 0o600 : null;
  return { ok: true, backupId: backup.backupId, after: rw.after, path: rw.path, absPath: rw.file.absPath, afterSha256, afterMode };
}

/** Scan LSPs again and report whether the repaired record is healthy now. */
async function rescanLspAfterFix(lsp, opts) {
  try {
    const { scanLsps } = await loadLazyMod('lsps', LSPS_MOD_URL);
    const recs = scanLsps({
      homeDir: opts.homeDir,
      ...(opts.env ? { env: opts.env, pathEnv: opts.env.PATH ?? opts.env.Path ?? '' } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      useVersionCache: false,
      skipCacheWrite: true,
      probeVersions: Boolean(lsp.healthError),
    });
    try {
      const { invalidateInventoryCache } = await import('../../inventory-cache.js');
      invalidateInventoryCache('ecosystem');
    } catch {
      // The TUI cache refreshes on its own.
    }
    const rec = recs.find((r) => r.id === lsp.id);
    if (!rec) return { found: false, healthy: false };
    return { found: true, healthy: !rec.broken, detail: rec.healthError || (rec.broken ? 'binary still not found' : null) };
  } catch (err) {
    return { found: false, healthy: false, detail: String(err?.message || err) };
  }
}

/**
 * @feature subprocess
 * @boundary Repairs a broken LSP: rewrites a configured command after a strict backup, or runs the planned prerequisite and catalog installers, then rescans.
 */
export async function applyLspBrokenFix(plan, opts = {}) {
  const lsp = plan.item?.lsp || {};
  const messages = [];
  let backupId = null;
  let writtenPath = null;
  let writtenAfterSha = null;
  let writtenAfterMode = null;
  if (plan.fixMode === 'rewrite') {
    const res = await writeLspRewrite(plan.rewriteSpec, opts);
    if (!res.ok) return { ...plan, ok: false, status: 'failed', error: res.error };
    backupId = res.backupId;
    writtenPath = res.absPath || plan.rewriteSpec?.configPath || null;
    writtenAfterSha = res.afterSha256 || null;
    writtenAfterMode = Number.isInteger(res.afterMode) ? res.afterMode : null;
    messages.push(`Set ${plan.rewriteSpec.key} command to ${res.after} in ${res.path}`);
  } else {
    let installOpts = opts;
    if (plan.prereqAction?.cmd) {
      const pre = await applyInstallFix({ ...plan, installAction: plan.prereqAction }, opts);
      if (!pre.ok) return { ...plan, ok: false, status: 'failed', error: `Prerequisite install failed: ${pre.error}` };
      messages.push(pre.message);
      // The new tool may be in a directory that only new shells have on PATH.
      const env = await envWithToolBinDirs(opts);
      const resolveInstaller =
        typeof opts.resolveInstallerCommand === 'function'
          ? opts.resolveInstallerCommand
          : (await loadLazyMod('utilities', UTILITIES_MOD_URL)).resolveStandaloneInstallerCommand;
      const act = plan.installAction;
      if (!resolveInstaller(act.cmd, { platform: opts.platform, env, homeDir: opts.homeDir, cwd: opts.cwd, processCwd: process.cwd() })?.ok) {
        return {
          ...plan,
          ok: true,
          status: 'applied',
          needsRerun: true,
          message: `${pre.message}; ${act.cmd} is not on PATH yet, so open a new shell and run Doctor again to install ${lsp.name || 'the LSP'}`,
        };
      }
      installOpts = { ...opts, env };
    }
    const res = await applyInstallFix(plan, installOpts);
    if (!res.ok || res.status !== 'applied') return res;
    messages.push(res.message);
    if (plan.rewriteSpec) {
      const replacement = await findLspReplacementBinary(lsp, opts);
      if (replacement && replacement.command !== lsp.command && isProjectLspConfig(lsp, opts) && path.isAbsolute(replacement.command)) {
        messages.push(`left the project file ${plan.rewriteSpec.key} command unchanged; set it to ${path.basename(replacement.path)} with that binary on PATH`);
      } else if (replacement && replacement.command !== lsp.command) {
        const rw = await writeLspRewrite({ ...plan.rewriteSpec, command: replacement.command }, opts);
        if (!rw.ok) return { ...plan, ok: false, status: 'failed', error: `Installed, but the config was not updated: ${rw.error}` };
        backupId = rw.backupId;
        writtenPath = rw.absPath || plan.rewriteSpec?.configPath || null;
        writtenAfterSha = rw.afterSha256 || null;
        writtenAfterMode = Number.isInteger(rw.afterMode) ? rw.afterMode : null;
        messages.push(`Set ${plan.rewriteSpec.key} command to ${rw.after} in ${rw.path}`);
      }
    }
  }
  const settingsBackupOnly = plan.fixMode !== 'rewrite';
  const rescan = await rescanLspAfterFix(lsp, opts);
  if (rescan.found && !rescan.healthy) {
    return { ...plan, ...(writtenPath ? { targetPath: writtenPath } : {}), ...(settingsBackupOnly ? { settingsBackupOnly: true } : {}), ok: false, status: 'failed', backupId, rescan, error: `${messages.join('; ')}; the rescan still reports ${lsp.name || 'the LSP'} as broken (${rescan.detail})` };
  }
  const tail = rescan.found ? 'rescan: healthy' : 'rescan did not find it; open a new shell if the installer changed PATH';
  return {
    ...plan,
    ...(writtenPath ? { targetPath: writtenPath } : {}),
    ...(writtenPath && writtenAfterSha ? { afterSha256: writtenAfterSha, afterSha256ByPath: { [path.resolve(writtenPath)]: writtenAfterSha } } : {}),
    ...(writtenPath && writtenAfterSha && Number.isInteger(writtenAfterMode) ? { afterModeByPath: { [path.resolve(writtenPath)]: writtenAfterMode } } : {}),
    ...(settingsBackupOnly ? { settingsBackupOnly: true } : {}),
    ok: true,
    status: 'applied',
    backupId,
    rescan,
    message: `${messages.join('; ')} (${tail})`,
  };
}

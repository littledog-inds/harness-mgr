// Doctor submodule: diagnostics.js

import path from 'node:path';
import os from 'node:os';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { isWslInteropDir } from '../inventory-cache.js';
import { lstatSafe } from '../fs-safe.js';
import { getEnvCaseInsensitive } from '../win-system-exe.js';
import { resolveWorkspaceCwd } from '../wsl-workspace.js';
import { auditRulesBudget } from '../ecosystem/rules.js';
import { hostSkillBudgetFindings } from './skill-budget.js';
import { checkGitignoreLeaksSync, collectRepoMcpServersInChain } from '../project-audit.js';
import { discoverProjectManifest, evaluateProjectManifest } from '../project-manifest.js';
import { redactSensitiveOutput } from '../redaction.js';
import { formatBytes, resolveUserPathProfile, resolveWindowsPowerShellExe } from '../updater.js';
import {
  getItemFixTier,
  summarizeFixTiers,
  readWindowsUserPath,
  windowsUserPathEntries,
} from '../doctor-fixers.js';
import { recordDoctorScanPath } from '../doctor-tier3.js';
import { KIND_RANK } from '../doctor-kinds.js';
import { attachDoctorGuidance } from '../doctor-guidance.js';
import { formatLimitBytes } from './helpers.js';
import { readShellPathSettings } from './posix-path-profiles.js';
import { DEFAULT_CACHE_BLOAT_BYTES, MAX_CONFIG_VALIDATION_BYTES } from './constants.js';
import { checkNpmAllowScriptsHygiene } from './npm-scripts.js';
import { validateConfigSyntax } from './syntax.js';
import { checkConfigSecurity } from './security.js';
import { checkEcosystemHealth } from './ecosystem-health.js';
import { reconcileSkillOverlapAndBudgetItems } from './skill-size-guidance.js';
import { applySkillOverridePins, loadSkillOverridePins } from '../skill-drift.js';
import { checkInstructionAndRulesHygiene } from './instructions.js';
import { checkCacheAndLocks } from './locks-cache.js';
import { checkPathAndToolchains } from './toolchains.js';
import { checkHmInstallHygiene } from './installs.js';
import { checkAuthPresence } from './auth.js';
import { buildDuplicateParagraphFinding, shouldEmitDoctorDuplicateParagraph } from './duplicate-paragraph.js';
import { collectDesktopCliItems } from '../desktop-cli-companions.js';
import { collectNodeRuntimeItems } from './node-runtime.js';
import { buildHarnessArchDoctorItem, buildDesktopArchDoctorItem, collectDesktopCompanionArchDoctorItems, collectUtilityArchDoctorItems } from './arch.js';
import { collectArtifactDoctorItems } from './artifacts.js';

const SEVERITY_RANK = { error: 0, warn: 1, info: 2 };

/**
 * @param {{ severity: string, kind: string, title?: string }} a
 * @param {{ severity: string, kind: string, title?: string }} b
 */
function compareDoctorItems(a, b) {
  const sDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
  if (sDiff !== 0) return sDiff;
  const kDiff = (KIND_RANK[a.kind] ?? 99) - (KIND_RANK[b.kind] ?? 99);
  if (kDiff !== 0) return kDiff;
  return String(a.title || '').localeCompare(String(b.title || ''));
}

/**
 * Return installed harnesses that declare a native `doctorAction` command (e.g. `claude doctor`, `goose info -v`).
 */
export function getBatchNativeDoctorTargets(harnesses = []) {
  const targets = [];
  for (const h of harnesses || []) {
    if (!h || !h.installed || !h.doctorAction?.cmd) continue;
    const args = Array.isArray(h.doctorAction.args) ? h.doctorAction.args : [];
    const doctorAction = {
      label: h.doctorAction.label || [h.doctorAction.cmd, ...args].join(' '),
      cmd: h.doctorAction.cmd,
      args,
    };
    targets.push({
      id: h.id,
      name: h.name || h.id,
      doctorAction,
      harness: h,
    });
  }
  return targets;
}

function loadSavedPathSnapshot({ platform, env, homeDir, expandedHome, readUserPath }) {
  const win = platform === 'win32';
  if (win) {
    try {
      if (!readUserPath) return null;
      const record = readUserPath();
      if (typeof record?.value !== 'string') return null;
      const userDirs = windowsUserPathEntries(record, env);
      const hasMachinePath = typeof record.machine === 'string';
      const otherDirs = windowsUserPathEntries({ value: hasMachinePath ? record.machine : '', kind: 'ExpandString' }, env);
      const allDirs = [...userDirs, ...otherDirs];
      return { win: true, userDirs, otherDirs, toolchainDirs: allDirs, complete: true, hasMachinePath, allDirs };
    } catch {
      return null; // An unavailable registry is not evidence of an applied fix.
    }
  }
  const saved = readShellPathSettings(homeDir, env.SHELL, expandedHome, env);
  const profile = saved.complete && resolveUserPathProfile({ isWin: false, homeDir, env });
  const stat = profile && lstatSafe(profile.profilePath);
  return {
    win: false,
    linkedProfile: Boolean(stat && (stat.isSymbolicLink() || stat.nlink > 1)),
    userDirs: saved.managed,
    otherDirs: saved.other,
    toolchainDirs: saved.toolchainDirs,
    complete: saved.complete,
    allDirs: [...saved.managed, ...saved.toolchainDirs, ...saved.other],
  };
}

/**
 * Format title/subtitle/detail strings for a `path-hygiene` finding (`dead` or `duplicates`),
 * matching `checkPathAndToolchains()`.
 *
 * @param {'dead' | 'duplicates' | string} hygieneKind
 * @param {string[]} dirs
 * @returns {{ title: string, subtitle: string, detail: string }}
 */
function formatPathHygieneCopy(hygieneKind, dirs) {
  const n = dirs.length;
  if (hygieneKind === 'duplicates') {
    return {
      title: `PATH has ${n} duplicate entr${n === 1 ? 'y' : 'ies'}`,
      subtitle: `${n} dupes`,
      detail: `${n} duplicate director${n === 1 ? 'y appears' : 'ies appear'} multiple times in PATH (e.g. ${dirs[0]}).`,
    };
  }
  return {
    title: `PATH has ${n} dead director${n === 1 ? 'y' : 'ies'}`,
    subtitle: `${n} dead`,
    detail: `${n} PATH entr${n === 1 ? 'y does' : 'ies do'} not exist on disk (e.g. ${dirs[0]}).`,
  };
}

function markPersistedPathFixes(items, { platform, env, homeDir, expandedHome, readUserPath, getSavedPath }) {
  const findings = items.filter((it) => it.kind === 'path' || it.kind === 'lsp-off-path' ||
    (it.kind === 'path-hygiene' && ['dead', 'duplicates'].includes(it.hygieneKind)));
  if (!findings.length) return;
  const snapshot = typeof getSavedPath === 'function'
    ? getSavedPath()
    : loadSavedPathSnapshot({ platform, env, homeDir, expandedHome, readUserPath });
  if (!snapshot) return;
  const { win, userDirs, otherDirs, toolchainDirs, complete } = snapshot;
  if (!win && !userDirs.length && !otherDirs.length && !toolchainDirs.length && !complete) return;

  const key = (dir) => (win
    ? path.win32.normalize(dir).replace(/\\$/, '').toLowerCase()
    : path.posix.normalize(dir).replace(/\/$/, ''));

  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const dir of [...userDirs, ...otherDirs]) {
    const k = key(dir);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  /** @type {Map<string, number>} */
  const remainingSavedDupes = new Map();
  for (const [k, c] of counts) {
    if (c > 1) remainingSavedDupes.set(k, c - 1);
  }
  // Any saved PATH entry (Windows User/Machine PATH or active POSIX profile export) puts a binary on PATH.
  const allKeys = new Set(counts.keys());
  const toolchainKeys = win ? allKeys : new Set([...allKeys, ...toolchainDirs.map(key)]);
  /** @type {any[]} */
  const extraItems = [];
  for (const item of findings) {
    if (item.kind === 'path-hygiene') {
      // A POSIX managed export prepends to inherited PATH (/etc/profile and other
      // startup files), so a partial parse cannot show that a finding is gone.
      if (!complete) continue;
      /** @type {string[]} */
      const dirs = Array.isArray(item.dirs) ? item.dirs : [];
      if (!dirs.length) continue;
      /** @type {string[]} */
      const savedDirs = [];
      /** @type {string[]} */
      const processOnlyDirs = [];
      if (item.hygieneKind === 'duplicates') {
        for (const dir of dirs) {
          const k = key(dir);
          const rem = remainingSavedDupes.get(k) || 0;
          if (rem > 0) {
            remainingSavedDupes.set(k, rem - 1);
            savedDirs.push(dir);
          } else {
            processOnlyDirs.push(dir);
          }
        }
      } else {
        for (const dir of dirs) {
          if ((counts.get(key(dir)) || 0) > 0) savedDirs.push(dir);
          else processOnlyDirs.push(dir);
        }
      }
      if (!processOnlyDirs.length) continue;
      if (savedDirs.length > 0) {
        const savedCopy = formatPathHygieneCopy(item.hygieneKind, savedDirs);
        item.dirs = savedDirs;
        item.path = savedDirs[0];
        item.title = savedCopy.title;
        item.subtitle = savedCopy.subtitle;
        item.detail = savedCopy.detail;
        const pendingCopy = formatPathHygieneCopy(item.hygieneKind, processOnlyDirs);
        const partialDupe = item.hygieneKind === 'duplicates' && processOnlyDirs.some((d) => (counts.get(key(d)) || 0) > 1);
        const pendingSuffix = partialDupe
          ? `Excess process-only duplicate${processOnlyDirs.length === 1 ? '' : 's'}; open a new terminal to load the saved PATH.`
          : `Saved PATH is already clean for ${processOnlyDirs.length === 1 ? 'this entry' : 'these entries'}; open a new terminal to load the saved PATH.`;
        extraItems.push({
          ...item,
          key: `${item.key}:pending-restart`,
          kind: 'path-pending-restart',
          severity: 'info',
          title: `${pendingCopy.title} (pending shell restart)`,
          subtitle: 'pending shell restart',
          detail: `${pendingCopy.detail} ${pendingSuffix}`,
          path: processOnlyDirs[0],
          dirs: processOnlyDirs,
          actions: [],
        });
        continue;
      }
    } else {
      const validSet = item.toolchain && item.kind === 'path' ? toolchainKeys : allKeys;
      if (!item.addPathDir || !validSet.has(key(item.addPathDir))) continue;
    }
    const wasPathHygiene = item.kind === 'path-hygiene';
    item.kind = 'path-pending-restart';
    item.severity = 'info';
    item.subtitle = 'pending shell restart';
    item.title += ' (pending shell restart)';
    item.detail += wasPathHygiene
      ? ' Saved PATH is already clean; open a new terminal to load the saved PATH.'
      : ' Open a new terminal to load the saved PATH.';
    item.actions = [];
  }
  if (extraItems.length) items.push(...extraItems);
}

/** Project and package-runner bins must not become permanent, even with --yes. */
function inheritedPathAdvice(dir, snapshot, env, key) {
  const getEnv = (name) => snapshot.win ? getEnvCaseInsensitive(env, name) : env[name];
  const normalized = key(dir);
  const parts = normalized.split(snapshot.win ? '\\' : '/');
  const temporary = parts.includes('_npx') || parts.includes('.npx') ||
    (parts.at(-2) === 'node_modules' && parts.at(-1) === '.bin') ||
    (['.venv', 'venv'].includes(parts.at(-2)) && ['bin', 'scripts'].includes(parts.at(-1))) ||
    [getEnv('VIRTUAL_ENV'), getEnv('CONDA_PREFIX')].some((prefix) => typeof prefix === 'string' && prefix &&
      (normalized === key(prefix) || normalized.startsWith(key(prefix) + (snapshot.win ? '\\' : '/'))));
  if (temporary) return 'This directory belongs to a temporary or project environment. Start that environment again instead of saving its PATH.';
  if (snapshot.linkedProfile) return 'Your shell profile is linked. Add this directory through the tool that manages the profile.';
  return null;
}

/** Only a complete snapshot can establish absence. A User-only read can still show a pending restart. */
function collectInheritedPathItems(items, active, harnesses, getSavedPath, isWsl, env) {
  const installed = (harnesses || []).filter((h) => h?.installed && h.inPath);
  if (!active && !installed.length) return;
  const snapshot = getSavedPath();
  if (!snapshot?.complete || (snapshot.win && !snapshot.hasMachinePath)) return;
  const paths = snapshot.win ? path.win32 : path.posix;
  const key = (dir) => snapshot.win
    ? paths.normalize(dir).replace(/\\$/, '').toLowerCase()
    : paths.normalize(dir).replace(/\/$/, '');
  const saved = new Set(snapshot.allDirs.map(key));
  const add = (dir, binary, harness) => {
    if (typeof dir !== 'string' || !paths.isAbsolute(dir) || saved.has(key(dir))) return;
    if (!snapshot.win && isWslInteropDir(paths.normalize(dir), { isWsl })) return;
    const command = harness?.activeCommand || harness?.name || harness?.id || active?.commands?.[0] || 'hm';
    const advice = inheritedPathAdvice(dir, snapshot, env, key);
    items.push({
      key: `path-not-persisted:${harness?.id || 'hm'}`,
      kind: 'path-not-persisted',
      severity: 'warn',
      title: `${command} is missing from the saved PATH`,
      subtitle: 'current shell only',
      detail: 'This command works in the current shell. A new terminal will not find this copy. ' +
        (advice || 'Run hm doctor --fix to review adding its directory to PATH.'),
      harness,
      path: binary || dir,
      addPathDir: dir,
      sizeBytes: 0,
      ...(advice ? { autoAddPath: false, manualOnly: true } : {}),
      actions: advice ? [] : ['add-path'],
    });
  };
  if (active && !active.stale) add(active.binDir, active.execPath, null);
  for (const h of installed) {
    add(h.activeDir || (typeof h.activePath === 'string' && paths.dirname(h.activePath)), h.activePath, h);
  }
}

function isHostDiscoveryDisabled(env = process.env) {
  if (String(getEnvCaseInsensitive(env, 'HM_SANDBOX_ROOT')).trim()) return true;
  return /^(?:1|true|yes)$/i.test(String(getEnvCaseInsensitive(env, 'HM_DISABLE_HOST_DISCOVERY')).trim());
}

/**
 * True only when Doctor should spawn Windows PowerShell to read the host registry PATH.
 * Disabled off Windows, under explicit fixture `pathEnv`/`env`/non-Windows `platform` overrides,
 * inside `HM_SANDBOX_ROOT`, or when `HM_DISABLE_HOST_DISCOVERY` is enabled (#1062).
 *
 * @param {{ hostPlatform?: string, platform?: string, pathEnv?: string, env?: Record<string, string | undefined>, processEnv?: Record<string, string | undefined> }} [opts]
 * @returns {boolean}
 */
export function shouldReadWindowsUserPath({
  hostPlatform = process.platform,
  platform,
  pathEnv,
  env,
  processEnv = process.env,
} = {}) {
  if (hostPlatform !== 'win32') return false;
  if (platform && platform !== 'win32') return false;
  if (pathEnv !== undefined || env !== undefined) return false;
  return !isHostDiscoveryDisabled(processEnv);
}

function collectPathAndToolchains(items, {
  pathEnv,
  pathExt,
  env,
  platform,
  isWsl,
  effectiveCwd,
  effectiveHomeDir,
  isDefaultHomeDir,
  appDataDir,
  localAppDataDir,
  readUserPath,
  harnesses,
  ecosystem,
}) {
  const effectivePlatform = platform || process.platform;
  const effectiveEnv = env || process.env;
  const expandedHome = env?.HOME || effectiveHomeDir;
  const hostDiscoveryDisabled = isHostDiscoveryDisabled(effectiveEnv);
  const effectiveReadUserPath =
    readUserPath ??
    (shouldReadWindowsUserPath({ hostPlatform: IS_WIN ? 'win32' : process.platform, platform, pathEnv, env })
      ? () => readWindowsUserPath(resolveWindowsPowerShellExe())
      : null);
  let cachedSavedPath;
  const getSavedPath = () => {
    if (cachedSavedPath === undefined) {
      cachedSavedPath = loadSavedPathSnapshot({
        platform: effectivePlatform,
        env: effectiveEnv,
        homeDir: effectiveHomeDir,
        expandedHome,
        readUserPath: effectiveReadUserPath,
      });
    }
    return cachedSavedPath;
  };
  const pathAndTools = checkPathAndToolchains({
    pathEnv,
    pathExt,
    env,
    platform,
    ...(typeof isWsl === 'boolean' ? { isWsl } : {}),
    cwd: effectiveCwd,
    homeDir: effectiveHomeDir,
    appDataDir,
    localAppDataDir,
    harnesses,
    ecosystem,
    includeSystemDirs:
      isDefaultHomeDir && pathEnv === undefined && env === undefined && !platform && !hostDiscoveryDisabled,
    getSavedPathDirs: () => getSavedPath()?.allDirs || [],
  });
  items.push(...pathAndTools.items);
  markPersistedPathFixes(items, {
    platform: effectivePlatform,
    env: effectiveEnv,
    homeDir: effectiveHomeDir,
    expandedHome,
    readUserPath: effectiveReadUserPath,
    getSavedPath,
  });
  return { pathAndTools, getSavedPath };
}

/**
 * Unified Diagnostics Collector combining harness install health, config syntax,
 * ecosystem MCP/LSP health, cache bloat, stale lockfiles, PATH hygiene, toolchains, and auth presence.
 * @param {Record<string, any>} [opts]
 */
export function runDoctorDiagnostics({
  harnesses = [],
  artifacts = [],
  ecosystem = null,
  desktopInfo = null,
  detectDesktopApps = false,
  utilities = [],
  homeDir,
  cwd,
  appDataDir,
  localAppDataDir,
  xdgDataHome,
  xdgConfigHome,
  pathEnv,
  pathExt,
  env,
  platform,
  isWsl,
  hmInstallDir,
  argv1,
  readUserPath,
  cacheThresholdBytes = DEFAULT_CACHE_BLOAT_BYTES,
  stateBloatThresholdBytes,
  stateBloatErrorBytes,
  codexTurnDiffRefThreshold,
  stateProbeMaxDepth,
  stateProbeMaxEntries,
  lstatSync,
  configFiles,
  pinnedSkillOverrides,
  nodeRuntime = null,
  keepLatestOldBackup = true,
} = {}) {
  const items = [];
  const isDefaultHomeDir = homeDir === undefined;
  const effectiveHomeDir = homeDir === undefined ? (Array.isArray(configFiles) ? null : os.homedir()) : typeof homeDir === 'string' && homeDir.trim() ? homeDir.trim() : null;
  const effectiveCwd = cwd === undefined ? (Array.isArray(configFiles) ? null : process.cwd()) : typeof cwd === 'string' && cwd.trim() ? cwd : null;
  const wslOpts = { ...(typeof isWsl === 'boolean' ? { isWsl } : {}), platform, env };
  const workspaceCwd = resolveWorkspaceCwd(effectiveCwd, wslOpts);

  // 1. Existing harness health checks
  for (const h of harnesses || []) {
    if (!h || typeof h !== 'object') continue;
    if (h.health === 'needs-repair') {
      items.push({
        key: `repair:${h.id}`,
        kind: 'repair',
        severity: 'error',
        title: `${h.name || h.id} needs repair`,
        subtitle: h.repairAction?.label || 'manual',
        detail: h.healthNote || 'Run repair command',
        harness: h,
        path: h.activePath || null,
        sizeBytes: 0,
        actions: ['repair', ...(h.doctorAction ? ['native-doctor'] : [])],
      });
    }
    if (h.installed && !h.inPath && h.addToPathAction) {
      const addPathDir = h.activeDir || h.addToPathAction.dir || (h.activePath ? path.dirname(h.activePath) : null);
      items.push({
        key: `path:${h.id}`,
        kind: 'path',
        severity: 'warn',
        title: `${h.name || h.id} missing from PATH`,
        subtitle: 'off PATH',
        detail: addPathDir || h.activePath || 'Binary directory is missing from PATH',
        harness: h,
        path: h.activePath || addPathDir || null,
        addPathDir,
        sizeBytes: 0,
        actions: ['add-path'],
      });
    }
    if (h.installed && Array.isArray(h.duplicates) && h.duplicates.length > 0) {
      for (const d of h.duplicates) {
        items.push({
          key: `dup:${h.id}:${d.path}`,
          kind: 'duplicate',
          severity: 'warn',
          title: `${h.name || h.id} · ${d.source}`,
          subtitle: d.sizeBytes ? formatBytes(d.sizeBytes) : d.reason || 'duplicate',
          detail: `${d.reason || 'duplicate install'} — ${d.path}${d.version ? ` (v${d.version})` : ''}`,
          harness: h,
          duplicate: d,
          path: d.path || null,
          sizeBytes: Number(d.sizeBytes || 0),
          actions: ['dedupe', 'remove-dup'],
        });
      }
    }
    if (h.installed && h.archMismatch) {
      items.push(buildHarnessArchDoctorItem(h, { platform }));
    }
    if (h.shimOnly) {
      items.push({
        key: `shim:${h.id}`,
        kind: 'shim',
        severity: 'info',
        title: `${h.name || h.id} (VS Code shim)`,
        subtitle: 'not installed',
        detail: h.activePath || 'Shim only',
        harness: h,
        path: h.activePath || null,
        sizeBytes: 0,
        actions: [],
      });
    }
  }

  if (detectDesktopApps) {
    for (const app of desktopInfo?.installed || []) {
      if (app?.archMismatch) items.push(buildDesktopArchDoctorItem(app, { platform }));
      items.push(...collectDesktopCompanionArchDoctorItems(app, { platform }));
    }
    // #637: editor CLIs (`code`, `zed`...) that the app bundles but PATH does not reach.
    items.push(...collectDesktopCliItems(desktopInfo));
  }
  items.push(...collectUtilityArchDoctorItems(utilities, { platform, existingItems: items }));

  items.push(...collectArtifactDoctorItems(artifacts, { keepLatestOldBackup }));

  // 1b. Zero-spawn npm 11.20+ allowScripts stale-pin / blocked-postinstall hygiene (#363)
  const npmAllowScripts = checkNpmAllowScriptsHygiene(harnesses);
  items.push(...npmAllowScripts.items);

  // 2. Config syntax validation (global + project-scoped workspace configs)
  const configSyntax = validateConfigSyntax({
    homeDir: effectiveHomeDir, _isDefaultHomeDir: isDefaultHomeDir, localAppDataDir, xdgConfigHome,
    ...wslOpts, cwd: workspaceCwd, files: configFiles,
  });
  for (const cfg of configSyntax) {
    const baseName = path.basename(cfg.filePath);
    const scopeSuffix = cfg.scope === 'project' ? ' · project' : '';
    if (cfg.valid === true) {
      if (Array.isArray(cfg.warnings) && cfg.warnings.length > 0) {
        const firstWarn = cfg.warnings[0];
        const isWinTomlBackslash =
          cfg.format === 'toml' && /unescaped windows backslash/i.test(String(firstWarn?.message || ''));
        items.push({
          key: `config-syntax-warn:${cfg.harness}:${cfg.filePath}`,
          kind: 'config-syntax',
          severity: 'warn',
          title: `${cfg.format.toUpperCase()} warning: ${baseName} (${cfg.harness}${scopeSuffix})`,
          subtitle: firstWarn.line ? `line ${firstWarn.line}` : cfg.format.toUpperCase(),
          detail: `${firstWarn.message}${firstWarn.line ? ` (line ${firstWarn.line})` : ''}`,
          harness: cfg.harness,
          path: cfg.filePath,
          sizeBytes: 0,
          configResult: cfg,
          ...(isWinTomlBackslash ? { winTomlBackslash: true } : {}),
          actions: isWinTomlBackslash ? ['fix-mcp-windows', 'preview', 'open-config'] : ['preview', 'open-config'],
        });
      }
      continue;
    }
    if (cfg.status === 'skipped') {
      const limitLabel = formatLimitBytes(cfg.maxBytes ?? MAX_CONFIG_VALIDATION_BYTES);
      items.push({
        key: `config-syntax:${cfg.harness}:${cfg.filePath}`,
        kind: 'config-syntax',
        severity: 'info',
        title: `Skipped (>${limitLabel}): ${baseName} (${cfg.harness}${scopeSuffix})`,
        subtitle: `>${limitLabel}`,
        detail: cfg.errorMessage || `Skipped (>${limitLabel} validation limit)`,
        harness: cfg.harness,
        path: cfg.filePath,
        sizeBytes: Number(cfg.sizeBytes || 0),
        configResult: cfg,
        actions: ['preview', 'open-config'],
      });
      continue;
    }
    if (cfg.status === 'unreadable') {
      items.push({
        key: `config-syntax:${cfg.harness}:${cfg.filePath}`,
        kind: 'config-syntax',
        severity: 'warn',
        title: `Unreadable ${cfg.format.toUpperCase()}: ${baseName} (${cfg.harness}${scopeSuffix})`,
        subtitle: 'unreadable',
        detail: cfg.errorMessage || 'Unable to read config file',
        harness: cfg.harness,
        path: cfg.filePath,
        sizeBytes: 0,
        configResult: cfg,
        actions: ['preview', 'open-config'],
      });
      continue;
    }
    const isWinTomlBackslash =
      cfg.format === 'toml' && /unescaped windows backslash/i.test(String(cfg.errorMessage || ''));
    items.push({
      key: `config-syntax:${cfg.harness}:${cfg.filePath}`,
      kind: 'config-syntax',
      severity: 'error',
      title: `Invalid ${cfg.format.toUpperCase()}: ${baseName} (${cfg.harness}${scopeSuffix})`,
      subtitle: cfg.errorLine ? `line ${cfg.errorLine}` : cfg.format.toUpperCase(),
      detail: `${cfg.errorMessage || 'Syntax error'}${cfg.errorLine ? ` (line ${cfg.errorLine})` : ''}`,
      harness: cfg.harness,
      path: cfg.filePath,
      sizeBytes: 0,
      configResult: cfg,
      ...(isWinTomlBackslash ? { winTomlBackslash: true } : {}),
      actions: isWinTomlBackslash ? ['fix-mcp-windows', 'preview', 'open-config'] : ['preview', 'open-config'],
    });
  }

  // 2b. Config security: plaintext secrets, risky workspace approvals & POSIX auth file permissions (#158)
  const configSecurity = checkConfigSecurity({
    homeDir: effectiveHomeDir,
    _isDefaultHomeDir: isDefaultHomeDir,
    cwd: workspaceCwd,
    appDataDir,
    localAppDataDir,
    xdgDataHome,
    xdgConfigHome,
    env,
    platform,
    ...(typeof isWsl === 'boolean' ? { isWsl } : {}),
    files: configFiles,
    lstatSync,
  });
  items.push(...configSecurity.items);

  // 3. Ecosystem health (MCP, Windows MCP hygiene, LSP, Hooks & Skills)
  const ecosystemHealth = checkEcosystemHealth(ecosystem || {}, {
    installedHarnessIds: (harnesses || []).filter((h) => h?.installed).map((h) => h.id),
    platform,
    homeDir: effectiveHomeDir,
    localAppDataDir,
    cwd: workspaceCwd,
    ...(typeof isWsl === 'boolean' ? { isWsl } : {}),
    appDataDir, env: env ?? (isDefaultHomeDir ? process.env : {}), pathEnv, pathExt,
    xdgConfigHome, _isDefaultHomeDir: isDefaultHomeDir,
  });
  items.push(...ecosystemHealth.items);

  // 3b. Cross-harness instruction precedence, length/truncation caps, @imports & file integrity (#152)
  const instructionHygiene = checkInstructionAndRulesHygiene({
    harnesses,
    ecosystem,
    homeDir: effectiveHomeDir,
    _isDefaultHomeDir: isDefaultHomeDir,
    cwd: workspaceCwd,
    xdgConfigHome,
    env,
    platform,
    ...(typeof isWsl === 'boolean' ? { isWsl } : {}),
  });
  const existingDanglingKeys = new Set(
    items
      .filter((it) => typeof it?.key === 'string' && it.key.startsWith('instruction-hygiene:dangling-symlink:'))
      .map((it) => it.key)
  );
  for (const it of instructionHygiene.items) {
    if (typeof it?.key === 'string' && existingDanglingKeys.has(it.key)) continue;
    items.push(it);
  }

  /** @type {ReturnType<typeof discoverProjectManifest> | null} */
  let manifestDiscoveryCache = null;
  // 3c. Startup rules budget, deprecated .cursorrules, duplicate paragraphs & Git .gitignore leaks (#288)
  if (effectiveCwd) {
    const existingKeys = new Set(items.map((it) => it?.key).filter(Boolean));
    const rulesBudget = auditRulesBudget({
      homeDir: effectiveHomeDir,
      cwd: workspaceCwd,
      includeGlobal: Boolean(effectiveHomeDir),
      ...wslOpts,
    });
    for (const dep of rulesBudget.deprecatedRules) {
      const k = `instruction-hygiene:deprecated-cursorrules:${normalizeFsPath(dep.path)}`;
      if (existingKeys.has(k)) continue;
      existingKeys.add(k);
      items.push({
        key: k,
        kind: 'instruction-hygiene',
        severity: 'warn',
        title: `Deprecated legacy ${dep.fileName}`,
        subtitle: 'deprecated',
        detail: `${dep.path} uses the deprecated legacy .cursorrules format. Migrate to .cursor/rules/*.mdc with YAML frontmatter (description, globs, alwaysApply).`,
        harness: 'cursor',
        path: dep.path,
        sizeBytes: 0,
        actions: ['preview', 'open-config'],
      });
    }
    manifestDiscoveryCache = workspaceCwd ? discoverProjectManifest(workspaceCwd, { platform }) : null;
    const skillFindings = hostSkillBudgetFindings({
      rulesBudget, ecosystem, cwd: workspaceCwd, homeDir: effectiveHomeDir, manifest: manifestDiscoveryCache, formatHostBytes: formatBytes,
    });
    for (const finding of skillFindings) {
      if (existingKeys.has(finding.key)) continue;
      existingKeys.add(finding.key);
      items.push({ ...finding, actions: finding.path ? ['preview', 'open-config'] : [] });
    }
    for (const dup of rulesBudget.duplicateParagraphs.filter(shouldEmitDoctorDuplicateParagraph).slice(0, 5)) {
      const k = `instruction-hygiene:duplicate-paragraph:${dup.hash}`;
      if (existingKeys.has(k)) continue;
      existingKeys.add(k);
      items.push({
        ...buildDuplicateParagraphFinding(dup),
        key: k,
        kind: 'instruction-hygiene',
        harness: null,
        path: dup.files[0] || null,
        sizeBytes: dup.charLength,
        actions: dup.files[0] ? ['preview', 'open-config'] : [],
      });
    }
    const gitignoreLeaks = workspaceCwd ? checkGitignoreLeaksSync(workspaceCwd) : { items: [] };
    for (const it of gitignoreLeaks.items) {
      if (existingKeys.has(it.key)) continue;
      existingKeys.add(it.key);
      items.push(it);
    }
  }

  // 3d. Optional project manifest (`hm.json`) validation (#298)
  let projectManifest = null;
  if (workspaceCwd) {
    const manifestDiscovery = manifestDiscoveryCache || discoverProjectManifest(workspaceCwd, { platform });
    if (manifestDiscovery.found) {
      const existingKeys = new Set(items.map((it) => it?.key).filter(Boolean));
      const repoMcps = collectRepoMcpServersInChain(workspaceCwd, {
        topDir: manifestDiscovery.gitRoot || manifestDiscovery.projectRoot,
        projectRoot: manifestDiscovery.projectRoot,
      });
      // No ecosystem inventory is NOT a completed empty scan: user-scope MCP requirements are skipped, not missing.
      const hasEcosystemInventory = Array.isArray(ecosystem?.mcpServers);
      const manifestEval = evaluateProjectManifest({
        manifestResult: manifestDiscovery,
        cwd: workspaceCwd,
        harnesses,
        repoMcpServers: repoMcps,
        ecosystemMcpServers: hasEcosystemInventory ? ecosystem.mcpServers : [],
        skipUserMcpCheck: !hasEcosystemInventory,
        platform,
      });
      for (const it of manifestEval.items) {
        if (it?.key && existingKeys.has(it.key)) continue;
        if (it?.key) existingKeys.add(it.key);
        // Manifest-derived text is untrusted repo content: redact every display field before it is returned.
        for (const field of ['title', 'subtitle', 'detail', 'remediation', 'relPath', 'harness']) {
          if (typeof it[field] === 'string') it[field] = redactSensitiveOutput(it[field], effectiveHomeDir);
        }
        // `path` stays absolute like every other Doctor finding: secrets are redacted, the home prefix is kept.
        if (typeof it.path === 'string') it.path = redactSensitiveOutput(it.path);
        items.push(it);
      }
      projectManifest = {
        found: manifestEval.found,
        valid: manifestEval.valid,
        status: manifestEval.status,
        // The manifest directory name is repo-controlled: a credential-shaped name must not reach `--json`.
        path: typeof manifestEval.path === 'string' ? redactSensitiveOutput(manifestEval.path) : null,
        relPath:
          typeof manifestEval.relPath === 'string' ? redactSensitiveOutput(manifestEval.relPath, effectiveHomeDir) : null,
        hostChecksSkipped: Boolean(manifestEval.hostChecksSkipped),
        checks: manifestEval.checks,
        errors: (manifestDiscovery.errors || []).map((e) => redactSensitiveOutput(String(e ?? ''), effectiveHomeDir)),
      };
    }
  }

  // 4. Cache bloat, multi-GB harness state bloat & stale lockfiles (#157)
  const cacheAndLocks = checkCacheAndLocks(harnesses, {
    thresholdBytes: cacheThresholdBytes,
    stateBloatThresholdBytes,
    stateBloatErrorBytes,
    codexTurnDiffRefThreshold,
    stateProbeMaxDepth,
    stateProbeMaxEntries,
    homeDir: effectiveHomeDir,
    _isDefaultHomeDir: isDefaultHomeDir,
    cwd: workspaceCwd,
    appDataDir,
    localAppDataDir,
    xdgDataHome,
    xdgConfigHome,
    env,
    platform,
    ...(typeof isWsl === 'boolean' ? { isWsl } : {}),
  });
  items.push(...cacheAndLocks.items);

  // 5. PATH hygiene & toolchain readiness
  const { pathAndTools, getSavedPath } = collectPathAndToolchains(items, {
    pathEnv, pathExt, env, platform, isWsl, effectiveCwd, effectiveHomeDir, isDefaultHomeDir, appDataDir, localAppDataDir, readUserPath, harnesses, ecosystem,
  });

  // 5b. Harness Manager (hm) PATH shadowing & cloud-synced git checkout hygiene (#256)
  // Pass raw PATH and cwd so empty and relative POSIX entries resolve correctly.
  const hmInstall = checkHmInstallHygiene({
    pathEnv,
    pathExt,
    env,
    platform,
    ...(typeof isWsl === 'boolean' ? { isWsl } : {}),
    cwd: effectiveCwd,
    homeDir: effectiveHomeDir,
    localAppDataDir,
    xdgConfigHome,
    hmInstallDir,
    argv1,
    allowRepoRootFallback: pathEnv === undefined && env === undefined,
  });
  items.push(...hmInstall.items);
  collectInheritedPathItems(items, hmInstall.active, harnesses, getSavedPath, isWsl, env || process.env);

  // 5c. Node.js EOL / behind Active LTS with a manager-aware upgrade (#595). The caller resolves the
  // runtime report (cached LTS metadata, optional fetch), so this stays network-free.
  items.push(...collectNodeRuntimeItems(nodeRuntime, { harnesses, hmInstallType: hmInstall.active?.installType ?? null }));

  // 6. Zero-leak auth presence, override conflicts & provider env overrides
  const authPresence = checkAuthPresence(harnesses, ecosystem, { env, cwd: workspaceCwd, homeDir: effectiveHomeDir, _isDefaultHomeDir: isDefaultHomeDir, appDataDir, xdgDataHome, xdgConfigHome, platform });
  items.push(...authPresence.items);

  // Prioritize installed skill-overlap replacements over contradictory skill-budget splits (#1192).
  reconcileSkillOverlapAndBudgetItems(items);

  // Intentional skill overrides the user pinned (#583) stay quiet until the canonical major bumps.
  const unpinned = applySkillOverridePins(items, pinnedSkillOverrides ?? loadSkillOverridePins());
  if (unpinned !== items) items.splice(0, items.length, ...unpinned);
  items.sort(compareDoctorItems);

  const byKind = {};
  let errors = 0;
  let warnings = 0;
  let info = 0;
  for (const it of items) {
    if (!it.fixTier) {
      it.fixTier = getItemFixTier(it, platform ? { platform } : undefined);
    }
    attachDoctorGuidance(it);
    recordDoctorScanPath(it);
    if (it.severity === 'error') errors++;
    else if (it.severity === 'warn') warnings++;
    else info++;
    byKind[it.kind] = (byKind[it.kind] || 0) + 1;
  }
  const byTier = summarizeFixTiers(items);

  const nativeDoctorTargets = getBatchNativeDoctorTargets(harnesses);
  const summary = {
    total: items.length,
    errors,
    warnings,
    info,
    configsChecked: configSyntax.filter((c) => c.valid !== null).length,
    configsInvalid: configSyntax.filter((c) => c.valid === false).length,
    configsSkipped: configSyntax.filter((c) => c.status === 'skipped' || c.status === 'unreadable').length,
    toolchainsReady: pathAndTools.toolchains.filter((t) => t.available).length,
    toolchainsTotal: pathAndTools.toolchains.length,
    deadPathDirs: pathAndTools.pathHygiene.deadDirs.length,
    duplicatePathDirs: pathAndTools.pathHygiene.duplicates.length,
    unprobedPathDirs: pathAndTools.pathHygiene.unprobedDirs.length,
    shadowedHmInstalls: hmInstall.shadowed.length,
    cloudSyncedHmGit: Boolean(hmInstall.cloudSync),
    nativeDoctorTargets: nativeDoctorTargets.length,
    byKind,
    byTier,
  };

  return {
    items,
    summary,
    configSyntax,
    pathHygiene: pathAndTools.pathHygiene,
    hmInstall: {
      active: hmInstall.active,
      shadowed: hmInstall.shadowed,
      installs: hmInstall.installs,
      isShadowed: hmInstall.isShadowed,
      cleanupCommands: hmInstall.cleanupCommands,
      cloudSync: hmInstall.cloudSync,
    },
    toolchains: pathAndTools.toolchains,
    authPresence,
    nativeDoctorTargets,
    keepLatestOldBackup: keepLatestOldBackup !== false,
    ...(nodeRuntime && typeof nodeRuntime === 'object' ? { nodeRuntime } : {}),
    ...(projectManifest ? { projectManifest } : {}),
  };
}

/**
 * Minimally attach opt-in `--live` probe results (MCP handshakes, context-token estimates,
 * and Tier-1 auth health) onto an existing `runDoctorDiagnostics()` payload.
 * Never runs unless invoked explicitly under `hm doctor --live`.
 */
export function attachLiveProbeResults(diagnostics, liveProbes) {
  if (!diagnostics || typeof diagnostics !== 'object' || !liveProbes || !liveProbes.enabled) {
    return diagnostics;
  }

  const existingItems = Array.isArray(diagnostics.items) ? [...diagnostics.items] : [];
  const existingKeys = new Set(existingItems.map((it) => it?.key).filter(Boolean));
  const existingAuthConflicts = new Set(
    existingItems
      .filter((it) => it?.kind === 'auth-conflict')
      .map((it) => {
        const hId = typeof it.harness === 'object' && it.harness ? it.harness.id : it.harnessId || it.harness || '';
        return `${String(hId).toLowerCase()}:${String(it.envVar || '').toUpperCase()}`;
      })
  );

  for (const item of Array.isArray(liveProbes.items) ? liveProbes.items : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.key && existingKeys.has(item.key)) continue;
    if (item.kind === 'live-auth-conflict') {
      const hId = typeof item.harness === 'object' && item.harness ? item.harness.id : item.harnessId || item.harness || '';
      const conflictSig = `${String(hId).toLowerCase()}:${String(item.envVar || '').toUpperCase()}`;
      if (existingAuthConflicts.has(conflictSig)) continue;
    }
    if (item.key) existingKeys.add(item.key);
    existingItems.push(item);
  }

  existingItems.sort(compareDoctorItems);

  const byKind = {};
  let errors = 0;
  let warnings = 0;
  let info = 0;
  for (const it of existingItems) {
    if (!it.fixTier) {
      it.fixTier = getItemFixTier(it);
    }
    attachDoctorGuidance(it);
    recordDoctorScanPath(it);
    if (it.severity === 'error') errors++;
    else if (it.severity === 'warn') warnings++;
    else info++;
    byKind[it.kind] = (byKind[it.kind] || 0) + 1;
  }
  const byTier = summarizeFixTiers(existingItems);

  const mcpSum = liveProbes.summary?.mcp || {};
  const authSum = liveProbes.summary?.auth || {};
  diagnostics.items = existingItems;
  diagnostics.liveProbes = liveProbes;
  diagnostics.summary = {
    ...diagnostics.summary,
    total: existingItems.length,
    errors,
    warnings,
    info,
    byKind,
    byTier,
    liveProbesEnabled: true,
    liveMcpProbed: Number(mcpSum.probed || 0),
    liveMcpHealthy: Number(mcpSum.healthy || 0),
    liveMcpFailed: Number(mcpSum.failed || 0),
    liveMcpTimedOut: Number(mcpSum.timedOut || 0),
    liveMcpSkipped: Number(mcpSum.skipped || 0),
    liveMcpTotalTools: Number(mcpSum.totalTools || 0),
    liveMcpTotalContextTokens: Number(mcpSum.totalContextTokens || 0),
    liveAuthExpired: Number(authSum.expired || 0),
    liveAuthConflicts: Number(authSum.conflicts || 0),
  };
  return diagnostics;
}

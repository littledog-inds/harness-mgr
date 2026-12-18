// Target extraction & deduplication key helpers for post-fix live verification (#1027).

import os from 'node:os';
import path from 'node:path';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { isPathInsideDir, realpathSafe } from '../fs-safe.js';
import { buildSafeMcpChildEnv, expandExplicitEnvRefs, collectLiveMcpTargets, probeMcpServersLive } from '../live-probes.js';
import { confineSandboxChildEnv } from '../sandbox-probes.js';
import { isRemoteTransport } from '../ecosystem/mcp.js';
import { isOfflineMode } from '../net.js';
import {
  expandHomePath,
  isAbsolutePathAnyPlatform,
  isRemoteOrWslUncPath,
  isWorkspaceRelativePath,
  parseJsoncSafe,
} from '../ecosystem/shared.js';
import { claudeLspPaths, getCatalogLspWiring, openCodeGlobalConfigPath } from '../ecosystem/lsp-wiring.js';
import { openAndReadNoFollowSingleFd } from './helpers.js';
import { resolveDoctorFixAction, resolveDoctorFixRuleId, getDoctorRuleVersion } from './fix-ledger.js';
import { inferHarnessesForFix, normalizeHarnessId } from './harness-verify.js';
import {
  checkProbeArgsTrust,
  hasUnsafeLoaderEnvOverrides,
  hasUnsafePkgRunnerEnvOverrides,
  isInsideEnclosingWorkspace,
  isPackageRunnerCommand,
  resolveApprovedWorkspaceScriptArgs,
  resolveLspProbeCommand,
  stripEnclosingWorkspacePathDirs,
  stripUnsandboxedPathDirs,
} from './lsp-live-probe.js';

const MAX_CONFIG_EXTRACT_BYTES = 1024 * 1024;
const LSP_LIVE_KINDS = new Set(['lsp-unwired', 'lsp-broken', 'lsp-off-path']);
const MCP_LIVE_KINDS = new Set(['mcp-windows', 'mcp-broken', 'project-mcp-missing']);

function canonicalEnvKey(env) {
  if (!env || typeof env !== 'object') return '';
  return JSON.stringify(Object.entries(env).sort(([a], [b]) => a.localeCompare(b)));
}

export const lspKeyOf = (t) =>
  `${t.command}\0${(t.args || []).join('\0')}\0${Boolean(t.workspaceScoped)}\0${Boolean(t.missingFromConfig)}\0${Boolean(t.disabled)}\0${t.missingFromConfig || t.disabled ? t.serverId || '' : ''}\0${canonicalEnvKey(t.env)}\0${t.initializationOptions ? JSON.stringify(t.initializationOptions) : ''}`;

export const mcpKeyOf = (t) =>
  `${t.harnessId}\0${t.configPath || ''}\0${t.projectPath || ''}\0${Boolean(t.workspaceScoped)}\0${t.name}`;

const exactPathKey = (p) => {
  const abs = path.resolve(p);
  return IS_WIN ? abs.toLowerCase() : abs;
};

function dedupeAbsolutePaths(raw) {
  const seen = new Set();
  const out = [];
  for (const p of raw) {
    if (typeof p !== 'string' || !p.trim() || p.includes('\0')) continue;
    const abs = path.resolve(p);
    const key = exactPathKey(abs);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(abs);
  }
  return out;
}

function collectProbeConfigPaths(plan, result) {
  const raw = [];
  if (typeof result?.targetPath === 'string' && result.targetPath.trim()) raw.push(result.targetPath);
  if (Array.isArray(result?.targetPaths)) raw.push(...result.targetPaths);
  if (typeof plan?.targetPath === 'string' && plan.targetPath.trim()) raw.push(plan.targetPath);
  if (Array.isArray(plan?.targetPaths)) raw.push(...plan.targetPaths);
  if (typeof plan?.item?.path === 'string' && plan.item.path.trim()) raw.push(plan.item.path);
  if (typeof plan?.item?.lsp?.configPath === 'string' && plan.item.lsp.configPath.trim()) {
    raw.push(plan.item.lsp.configPath);
  }
  return dedupeAbsolutePaths(raw);
}

const ADD_PATH_FIX_KINDS = new Set(['lsp-off-path', 'path', 'not-in-path', 'path-not-persisted']);

/**
 * Collect ONLY file paths actually modified by the applied fix (used for rollback and overlap checks),
 * never mixing in lookup-only diagnostic paths or planned binary directories (`addPathDir`).
 *
 * @param {Record<string, any>} plan
 * @param {Record<string, any>} result
 * @returns {string[]}
 */
export function collectRollbackTargetPaths(plan, result) {
  const kind = String(result?.kind || plan?.kind || '');
  if ((kind === 'state-bloat' || kind === 'artifact') && Array.isArray(result?.targetPaths) && result.targetPaths.length > 0) {
    return dedupeAbsolutePaths(result.targetPaths);
  }
  const resultPaths = [];
  if (typeof result?.targetPath === 'string' && result.targetPath.trim()) resultPaths.push(result.targetPath);
  if (Array.isArray(result?.targetPaths)) resultPaths.push(...result.targetPaths);

  if (ADD_PATH_FIX_KINDS.has(kind)) {
    const addPathDir =
      typeof result?.addPathDir === 'string' && result.addPathDir.trim()
        ? exactPathKey(result.addPathDir)
        : typeof plan?.addPathDir === 'string' && plan.addPathDir.trim()
          ? exactPathKey(plan.addPathDir)
          : null;
    const filtered = dedupeAbsolutePaths(resultPaths).filter(
      (p) => !addPathDir || exactPathKey(p) !== addPathDir
    );
    return filtered;
  }

  if (resultPaths.length > 0) return dedupeAbsolutePaths(resultPaths);

  const planPaths = [];
  if (typeof plan?.targetPath === 'string' && plan.targetPath.trim()) planPaths.push(plan.targetPath);
  if (Array.isArray(plan?.targetPaths)) planPaths.push(...plan.targetPaths);
  return dedupeAbsolutePaths(planPaths);
}

function readJsonObjNoFollow(filePath) {
  const read = openAndReadNoFollowSingleFd(filePath, MAX_CONFIG_EXTRACT_BYTES);
  if (read.status !== 'ok') return null;
  const parsed = parseJsoncSafe(read.text);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

function extractEntryEnvObject(entry, isClaude) {
  if (isClaude) {
    return entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env) ? entry.env : null;
  }
  const raw = entry.environment ?? entry.env;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

function readWiredLspCommandFromConfig(filePath, serverName, formatHint) {
  const obj = readJsonObjNoFollow(filePath);
  if (!obj) return null;
  const isClaude = formatHint === 'claude-plugin' || path.basename(filePath).toLowerCase() === 'plugin.json';
  const map = isClaude ? obj.lspServers : obj.lsp;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
  const entry = serverName && Object.hasOwn(map, serverName) ? map[serverName] : null;
  if (!entry || typeof entry !== 'object') return null;
  if (!isClaude && entry.disabled === true) {
    return { command: '', args: [], env: null, configPath: filePath, disabled: true };
  }
  const env = extractEntryEnvObject(entry, isClaude);
  const rawInit = isClaude ? entry.initializationOptions : entry.initialization ?? entry.initializationOptions;
  const initializationOptions = rawInit && typeof rawInit === 'object' && !Array.isArray(rawInit) ? rawInit : null;
  if (Array.isArray(entry.command) && entry.command.length > 0 && typeof entry.command[0] === 'string') {
    return {
      command: entry.command[0].trim(),
      args: entry.command.slice(1).filter((a) => typeof a === 'string'),
      env,
      initializationOptions,
      configPath: filePath,
    };
  }
  if (typeof entry.command === 'string' && entry.command.trim()) {
    return {
      command: entry.command.trim(),
      args: Array.isArray(entry.args) ? entry.args.filter((a) => typeof a === 'string') : [],
      env,
      initializationOptions,
      configPath: filePath,
    };
  }
  return null;
}

function isWorkspaceConfigSource(configPath, cwd, homeDir, invokingCwd = undefined) {
  if (typeof configPath !== 'string' || !configPath.trim()) return false;
  if (isInsideEnclosingWorkspace(configPath, cwd, homeDir, invokingCwd)) return true;
  const absCfg = path.resolve(configPath.trim());
  const realCfg = realpathSafe(absCfg) || absCfg;
  if (homeDir) {
    const absHome = path.resolve(homeDir);
    const realHome = realpathSafe(absHome) || absHome;
    const isGlobalOpenCode =
      isPathInsideDir(absCfg, path.join(absHome, '.config', 'opencode')) ||
      isPathInsideDir(realCfg, path.join(realHome, '.config', 'opencode'));
    const isGlobalClaude =
      isPathInsideDir(absCfg, path.join(absHome, '.claude')) ||
      isPathInsideDir(realCfg, path.join(realHome, '.claude'));
    if (!isGlobalOpenCode && !isGlobalClaude && !isPathInsideDir(absCfg, absHome) && !isPathInsideDir(realCfg, realHome)) {
      return true;
    }
  }
  return false;
}

function extractUnwiredHarnessLspTargets(plan, result, { lsp, serverName, catalogServerName, serverId, probePaths, homeDir, opts }) {
  const explicitApplied = Array.isArray(result?.appliedHarnesses) ? result.appliedHarnesses : [];
  const explicitVerified = Array.isArray(result?.verifiedHarnesses) ? result.verifiedHarnesses : [];
  const rawHarnesses =
    explicitApplied.length > 0 || explicitVerified.length > 0
      ? [...explicitApplied, ...explicitVerified]
      : Array.isArray(plan?.item?.missingHarnesses) && plan.item.missingHarnesses.length > 0
        ? plan.item.missingHarnesses
        : inferHarnessesForFix(plan, result);
  const repairedHarnesses = [...new Set(rawHarnesses.map((h) => normalizeHarnessId(h)).filter((h) => h === 'opencode' || h === 'claude'))];
  if (repairedHarnesses.length === 0) return null;

  const lookupKeys = [...new Set([catalogServerName, serverName].filter(Boolean))];
  const targets = [];
  for (const h of repairedHarnesses) {
    const isClaude = h === 'claude';
    const fmt = isClaude ? 'claude-plugin' : 'opencode';
    const matchingProbePaths = probePaths.filter((p) => {
      const base = path.basename(p.replace(/\\/g, '/').toLowerCase());
      return isClaude ? base === 'plugin.json' : /^opencode\.jsonc?$/i.test(base);
    });
    const defaultCfg = isClaude ? claudeLspPaths(homeDir).plugin : openCodeGlobalConfigPath(homeDir);
    const candidates = matchingProbePaths.length > 0 ? matchingProbePaths : [defaultCfg];
    if (isClaude && !candidates.some((p) => normalizeFsPath(path.resolve(p)) === normalizeFsPath(path.resolve(defaultCfg)))) {
      candidates.push(defaultCfg);
    }
    let entry = null;
    for (const cfgPath of candidates) {
      for (const kName of lookupKeys) {
        entry = readWiredLspCommandFromConfig(cfgPath, kName, fmt);
        if (entry) break;
      }
      if (entry) break;
    }
    const cfgSrc = entry?.configPath || candidates[0] || lsp.configPath || null;
    const wsScoped = Boolean(
      lsp.workspaceRelative || lsp.status === 'workspace-relative' || isWorkspaceConfigSource(cfgSrc, opts.cwd, homeDir, opts.invokingCwd)
    );
    if (!entry) {
      targets.push({
        serverId: repairedHarnesses.length > 1 ? `${serverId}:${h}` : String(serverId),
        name: `${lsp.name || catalogServerName || serverName || serverId} (${h})`,
        command: '',
        args: [],
        env: null,
        harness: h,
        workspaceScoped: wsScoped,
        missingFromConfig: true,
      });
    } else if (entry.disabled === true) {
      targets.push({
        serverId: repairedHarnesses.length > 1 ? `${serverId}:${h}` : String(serverId),
        name: String(lsp.name || catalogServerName || serverName || serverId),
        command: '',
        args: [],
        env: null,
        harness: h,
        workspaceScoped: wsScoped,
        disabled: true,
      });
    } else {
      targets.push({
        serverId: repairedHarnesses.length > 1 ? `${serverId}:${h}` : String(serverId),
        name: String(lsp.name || catalogServerName || serverName || entry.command),
        command: entry.command,
        args: entry.args.map(String),
        env: entry.env || null,
        ...(entry.initializationOptions ? { initializationOptions: entry.initializationOptions } : {}),
        harness: h,
        workspaceScoped: wsScoped,
      });
    }
  }
  return targets;
}

/**
 * Extract the wired LSP command(s) to live-probe after an LSP fix (`lsp-unwired`, `lsp-broken`, `lsp-off-path`).
 *
 * @param {Record<string, any>} plan
 * @param {Record<string, any>} result
 * @param {{ homeDir?: string, cwd?: string, invokingCwd?: string }} [opts]
 */
export function extractLspTargetsForFix(plan, result, opts = {}) {
  const kind = String(result?.kind || plan?.kind || '');
  if (!LSP_LIVE_KINDS.has(kind)) return [];
  if (result?.needsRerun === true) return [];

  const homeDir = opts.homeDir || os.homedir();
  const lsp = plan?.item?.lsp || {};
  const wiring = getCatalogLspWiring(lsp.id);
  const serverName = lsp.configKey || wiring?.serverName || null;
  const serverId = lsp.id || serverName || lsp.name || lsp.command || 'lsp';
  const probePaths = collectProbeConfigPaths(plan, result);

  if (kind === 'lsp-unwired') {
    const perHarness = extractUnwiredHarnessLspTargets(plan, result, { lsp, serverName, catalogServerName: wiring?.serverName || null, serverId, probePaths, homeDir, opts });
    if (perHarness) return perHarness;
  }

  let fromDisk = null;
  for (const p of probePaths) {
    fromDisk = readWiredLspCommandFromConfig(p, serverName, lsp.configFormat);
    if (fromDisk) break;
  }

  const configSourcePath =
    fromDisk?.configPath || lsp.configPath || (kind === 'lsp-off-path' ? null : probePaths[0] || null);
  const workspaceFromConfig = isWorkspaceConfigSource(configSourcePath, opts.cwd, homeDir, opts.invokingCwd);
  if (fromDisk?.disabled === true) {
    return [
      {
        serverId: String(serverId),
        name: String(lsp.name || serverName || serverId),
        command: '',
        args: [],
        env: null,
        workspaceScoped: Boolean(lsp.workspaceRelative || lsp.status === 'workspace-relative' || workspaceFromConfig),
        disabled: true,
      },
    ];
  }
  const requiresWiredEntry =
    kind === 'lsp-unwired' || (kind === 'lsp-broken' && (plan?.fixMode === 'rewrite' || Boolean(result?.targetPath)));
  if (requiresWiredEntry && !fromDisk) {
    return [
      {
        serverId: String(serverId),
        name: String(lsp.name || serverName || serverId),
        command: '',
        args: [],
        env: null,
        workspaceScoped: Boolean(lsp.workspaceRelative || lsp.status === 'workspace-relative' || workspaceFromConfig),
        missingFromConfig: true,
      },
    ];
  }

  const offPathExe =
    kind === 'lsp-off-path'
      ? typeof lsp.path === 'string' && lsp.path.trim()
        ? lsp.path.trim()
        : typeof plan?.item?.path === 'string' && plan.item.path.trim()
          ? plan.item.path.trim()
          : null
      : null;
  const command =
    offPathExe ||
    fromDisk?.command ||
    (typeof lsp.command === 'string' && lsp.command.trim() ? lsp.command.trim() : null) ||
    wiring?.command ||
    null;
  if (!command) return [];

  const args = fromDisk?.args ?? (Array.isArray(lsp.args) ? lsp.args : wiring?.args ? [...wiring.args] : []);
  return [
    {
      serverId: String(serverId),
      name: String(lsp.name || serverName || command),
      command,
      args: args.map(String),
      env: fromDisk?.env || null,
      ...(fromDisk?.initializationOptions ? { initializationOptions: fromDisk.initializationOptions } : {}),
      workspaceScoped: Boolean(lsp.workspaceRelative || lsp.status === 'workspace-relative' || workspaceFromConfig),
    },
  ];
}

const WIN_CMD_META_RE = /[&|<>^%!\r\n"]/;

function collectMcpHintsForFix(plan, result, opts = {}) {
  const kind = String(result?.kind || plan?.kind || '');
  const baseItems = Array.isArray(plan?.items) && plan.items.length > 0 ? plan.items : plan?.item ? [plan.item] : [];
  const namedServers =
    Array.isArray(plan?.serverNames) && plan.serverNames.length > 0
      ? plan.serverNames
      : plan?.serverName
        ? [plan.serverName]
        : [];
  const planItems =
    baseItems.length > 0
      ? baseItems
      : namedServers.map((serverName) => ({
          serverName,
          path: result?.targetPath || plan.targetPath,
          workspaceScoped: Boolean(plan.workspaceScoped),
          projectPath: plan.projectRoot || null,
        }));
  const hasMcpContext = MCP_LIVE_KINDS.has(kind) || planItems.some((it) => Boolean(it?.mcp?.name || it?.serverName));
  if (!hasMcpContext) return [];

  const changedKeysList = Array.isArray(result?.changedItemKeys) ? result.changedItemKeys : Array.isArray(plan?.changedItemKeys) ? plan.changedItemKeys : null;
  const changedKeySet = changedKeysList && changedKeysList.length > 0 ? new Set(changedKeysList.filter((k) => typeof k === 'string' && k.trim()).map((k) => k.trim())) : null;
  const changedServersList = Array.isArray(result?.changedServerNames) ? result.changedServerNames : Array.isArray(plan?.changedServerNames) ? plan.changedServerNames : null;
  const changedServerSet = changedServersList ? new Set(changedServersList.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())) : null;

  const probePaths = collectProbeConfigPaths(plan, result);
  const harnesses = inferHarnessesForFix(plan, result);
  const primaryHarness = harnesses[0] || 'unknown';
  const hints = [];
  for (const it of planItems) {
    const serverName = String(it?.mcp?.name || it?.serverName || plan?.serverName || '').trim();
    if (!serverName) continue;
    const itemKey = typeof it?.key === 'string' && it.key.trim() ? it.key.trim() : null;
    if (changedKeySet && itemKey) { if (!changedKeySet.has(itemKey)) continue; }
    else if (changedServerSet && !changedServerSet.has(serverName)) continue;
    const cfgPath = it?.mcp?.configPath || it?.path || probePaths[0] || null;
    if (!cfgPath) continue;
    const projectPath = it?.mcp?.projectPath || it?.projectPath || null;
    const harnessId = it?.mcp?.harnessId || it?.harness || primaryHarness;
    const workspaceScoped = Boolean(
      it?.workspaceScoped ||
        plan?.workspaceScoped ||
        it?.mcp?.workspaceScoped ||
        /\b(?:project|workspace)\b/i.test(String(it?.mcp?.source || '')) ||
        isInsideEnclosingWorkspace(cfgPath, opts.cwd, opts.homeDir, opts.invokingCwd)
    );
    hints.push({
      name: serverName,
      source: it?.mcp?.source || harnessId,
      harnessId,
      configPath: cfgPath,
      projectPath,
      workspaceScoped,
    });
  }
  return hints;
}

function toDiscoveryMcpHints(hints, homeDir) {
  const claudeGlobalNorm = homeDir ? normalizeFsPath(path.resolve(path.join(homeDir, '.claude.json'))) : '';
  return hints.map((h) => {
    if (h.projectPath && h.configPath && claudeGlobalNorm && normalizeFsPath(path.resolve(h.configPath)) === claudeGlobalNorm) {
      // Discover ~/.claude.json as a global file so `collectLiveMcpTargets` parses its `projects` map,
      // then select the exact project entry afterward via `matchDiscoveredMcpTarget`.
      return { ...h, projectPath: null, workspaceScoped: false, scope: 'global', source: 'Claude Code' };
    }
    return h;
  });
}

/**
 * Discover all MCP targets once across a batch of applied Doctor fixes so large harness configs
 * are read and parsed only once per batch.
 *
 * @param {Array<{ plan: Record<string, any>, result: Record<string, any> }>} appliedPairs
 * @param {{ homeDir?: string, cwd?: string, invokingCwd?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {Array<Record<string, any>> | null}
 */
export function discoverBatchMcpTargets(appliedPairs, opts = {}) {
  const allHints = [];
  for (const pair of Array.isArray(appliedPairs) ? appliedPairs : []) {
    if (!pair?.result?.ok || pair?.result?.status !== 'applied') continue;
    allHints.push(...collectMcpHintsForFix(pair.plan, pair.result, opts));
  }
  if (allHints.length === 0) return [];
  try {
    return collectLiveMcpTargets({
      ecosystem: { mcpServers: toDiscoveryMcpHints(allHints, opts.homeDir || os.homedir()) },
      homeDir: opts.homeDir,
      cwd: opts.cwd,
      env: opts.env,
    });
  } catch {
    return null;
  }
}

function matchDiscoveredMcpTarget(hint, discovered) {
  if (!Array.isArray(discovered)) return null;
  const normCfg = hint.configPath ? normalizeFsPath(path.resolve(hint.configPath)) : '';
  const normProj = hint.projectPath ? normalizeFsPath(path.resolve(hint.projectPath)) : '';
  const match = discovered.find((d) => {
    if (!d || d.name !== hint.name) return false;
    const dCfg = d.configPath ? normalizeFsPath(path.resolve(d.configPath)) : '';
    const dProj = d.projectPath ? normalizeFsPath(path.resolve(d.projectPath)) : '';
    if (normCfg && dCfg && normCfg !== dCfg) return false;
    if (dProj !== normProj) return false;
    return true;
  });
  if (!match) return null;
  if (!match.command && !match.url && !match.configUnreadableReason && !match.unsupportedConfig && !match.disabled) {
    return null;
  }
  if (hint.workspaceScoped && !match.workspaceScoped) {
    return { ...match, workspaceScoped: true, scope: 'workspace' };
  }
  return match;
}

/**
 * Extract ONLY the fixed MCP server(s) for a Doctor fix so `probeMcpServersLive` is strictly scoped
 * while reusing `collectLiveMcpTargets`'s full JSON/JSONC/TOML/YAML parser and harness policy rules.
 *
 * @param {Record<string, any>} plan
 * @param {Record<string, any>} result
 * @param {{ homeDir?: string, cwd?: string, invokingCwd?: string, env?: Record<string, string | undefined>, discoveredMcpTargets?: Array<Record<string, any>> | null }} [opts]
 */
export function extractMcpTargetsForFix(plan, result, opts = {}) {
  const hints = collectMcpHintsForFix(plan, result, opts);
  if (hints.length === 0) return [];

  let discovered = opts.discoveredMcpTargets;
  if (discovered === undefined) {
    try {
      discovered = collectLiveMcpTargets({
        ecosystem: { mcpServers: toDiscoveryMcpHints(hints, opts.homeDir || os.homedir()) },
        homeDir: opts.homeDir,
        cwd: opts.cwd,
        env: opts.env,
      });
    } catch {
      return [];
    }
  }
  if (!Array.isArray(discovered)) return [];

  const out = [];
  const seen = new Set();
  for (const hint of hints) {
    const policyTarget = matchDiscoveredMcpTarget(hint, discovered);
    const target = policyTarget || {
      name: hint.name,
      harnessId: hint.harnessId,
      source: hint.source,
      configPath: hint.configPath,
      projectPath: hint.projectPath,
      workspaceScoped: hint.workspaceScoped,
      command: null,
      url: null,
      missingFromConfig: true,
    };
    const dedupeKey = mcpKeyOf(target);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(target);
  }
  return out;
}

/**
 * Record structured target metadata for an applied Doctor fix before batch verification.
 *
 * @param {Record<string, any>} plan
 * @param {Record<string, any>} result
 * @param {{ homeDir?: string, cwd?: string, invokingCwd?: string, env?: Record<string, string | undefined>, fsOps?: typeof import('node:fs'), discoveredMcpTargets?: Array<Record<string, any>> | null }} [opts]
 */
export function buildAppliedFixTargetRecord(plan, result, opts = {}) {
  const kind = String(result?.kind || plan?.kind || '');
  const ruleId = resolveDoctorFixRuleId(plan, result);
  const ruleVersion = getDoctorRuleVersion(ruleId);
  const fixAction = resolveDoctorFixAction(plan, result);
  const harnesses = inferHarnessesForFix(plan, result);
  const targetPaths = collectRollbackTargetPaths(plan, result);
  const lspTargets = extractLspTargetsForFix(plan, result, opts);
  const mcpTargets = extractMcpTargetsForFix(plan, result, opts);
  const serverId = lspTargets[0]?.serverId || mcpTargets[0]?.name || null;
  const backupId = result?.backupId || plan?.backupId || null;
  /** @type {Record<string, string>} */
  const afterSha256ByPath = {};
  if (result?.afterSha256ByPath && typeof result.afterSha256ByPath === 'object') {
    for (const [p, h] of Object.entries(result.afterSha256ByPath)) {
      if (typeof p === 'string' && p.trim() && typeof h === 'string') {
        const trimmed = h.trim();
        if (trimmed === '__ABSENT__') afterSha256ByPath[path.resolve(p)] = '__ABSENT__';
        else if (/^[0-9a-f]{64}$/i.test(trimmed)) afterSha256ByPath[path.resolve(p)] = trimmed.toLowerCase();
      }
    }
  }
  /** @type {Record<string, number>} */
  const afterModeByPath = {};
  if (result?.afterModeByPath && typeof result.afterModeByPath === 'object') {
    for (const [p, m] of Object.entries(result.afterModeByPath)) {
      if (typeof p === 'string' && p.trim() && Number.isInteger(m) && m >= 0 && m <= 0o777) {
        afterModeByPath[path.resolve(p)] = m;
      }
    }
  }
  const primaryTarget = targetPaths[0] || null;
  const extraAllowedRoots = [
    ...new Set(
      [
        result?.workspaceAnchor,
        plan?.workspaceAnchor,
        result?.projectRoot,
        plan?.projectRoot,
        ...(Array.isArray(result?.extraAllowedRoots) ? result.extraAllowedRoots : []),
        ...(Array.isArray(plan?.extraAllowedRoots) ? plan.extraAllowedRoots : []),
      ]
        .filter((r) => typeof r === 'string' && r.trim())
        .map((r) => path.resolve(r))
    ),
  ];

  return {
    key: result?.key ?? plan?.key ?? null,
    kind,
    ruleId,
    ruleVersion,
    fixAction,
    title: result?.title ?? plan?.title ?? kind,
    harness: harnesses[0] || null,
    harnesses,
    serverId,
    targetPath: primaryTarget,
    targetPaths,
    backupId,
    ...(typeof result?.addedProcessPathDir === 'string' && result.addedProcessPathDir ? { addedProcessPathDir: result.addedProcessPathDir } : {}),
    ...(Object.keys(afterSha256ByPath).length > 0 ? { afterSha256ByPath } : {}),
    ...(Object.keys(afterModeByPath).length > 0 ? { afterModeByPath } : {}),
    ...(extraAllowedRoots.length > 0 ? { extraAllowedRoots } : {}),
    lspTargets,
    mcpTargets,
    plan,
    result,
  };
}

function mergePathEnv(baseEnv, targetEnv) {
  const merged = { ...baseEnv };
  if (targetEnv && typeof targetEnv === 'object') {
    for (const [k, v] of Object.entries(targetEnv)) {
      if (typeof v === 'string') merged[k] = v;
    }
  }
  return merged;
}

function makeSkippedMcpRecord(mcpTarget, skippedReason) {
  return {
    name: mcpTarget.name,
    harnessId: mcpTarget.harnessId,
    status: 'skipped',
    skippedReason,
    latencyMs: 0,
    error: null,
  };
}

function expandMcpRecordOnce(rec, baseEnv) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return rec;
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(rec)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (typeof v === 'string') out[k] = expandExplicitEnvRefs(v, baseEnv);
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = String(v);
  }
  return out;
}

function applyMcpSandboxConfinement(mcpTarget, effectiveMcpTarget, effectiveMcpEnv, { rawBaseEnv, sandboxGuard, allowWorkspaceMcp, homeDir, opts }) {
  let confinedCwd = null;
  if (typeof effectiveMcpTarget.cwd === 'string' && effectiveMcpTarget.cwd.trim()) {
    const expandedCwd = expandHomePath(effectiveMcpTarget.cwd.trim(), homeDir);
    if (isRemoteOrWslUncPath(expandedCwd) || !isAbsolutePathAnyPlatform(expandedCwd)) {
      return { skip: makeSkippedMcpRecord(mcpTarget, 'sandbox-confined') };
    }
    const absCwd = path.resolve(expandedCwd);
    const realCwd = realpathSafe(absCwd) || absCwd;
    if (!sandboxGuard.contains(absCwd) || !sandboxGuard.contains(realCwd)) {
      return { skip: makeSkippedMcpRecord(mcpTarget, 'sandbox-confined') };
    }
    confinedCwd = realCwd;
  } else {
    const candidates = [
      effectiveMcpTarget.workspaceScoped ? opts.cwd : null,
      homeDir,
      rawBaseEnv?.HM_SANDBOX_ROOT,
    ].filter((d) => typeof d === 'string' && d.trim());
    for (const cand of candidates) {
      if (isRemoteOrWslUncPath(cand)) continue;
      const absCand = path.resolve(cand);
      const realCand = realpathSafe(absCand);
      if (realCand && sandboxGuard.contains(absCand) && sandboxGuard.contains(realCand)) {
        confinedCwd = realCand;
        break;
      }
    }
    if (!confinedCwd) {
      return { skip: makeSkippedMcpRecord(mcpTarget, 'sandbox-confined') };
    }
  }
  stripUnsandboxedPathDirs(effectiveMcpEnv, sandboxGuard, homeDir);
  if (effectiveMcpTarget.env) stripUnsandboxedPathDirs(effectiveMcpTarget.env, sandboxGuard, homeDir);
  const confinedServerEnv = buildSafeMcpChildEnv(effectiveMcpEnv, effectiveMcpTarget.env, effectiveMcpTarget.envVars, {
    stripWorkspacePath: !allowWorkspaceMcp && !effectiveMcpTarget.workspaceScoped, cwd: opts.cwd, homeDir, skipEnvExpansion: true,
  });
  if (!confineSandboxChildEnv(effectiveMcpEnv, sandboxGuard, confinedCwd, effectiveMcpTarget.env).ok || !confineSandboxChildEnv(confinedServerEnv, sandboxGuard, confinedCwd, effectiveMcpTarget.env).ok) {
    return { skip: makeSkippedMcpRecord(mcpTarget, 'sandbox-confined') };
  }
  const resolvedMcp = effectiveMcpTarget.command
    ? resolveLspProbeCommand(
        { command: effectiveMcpTarget.command, args: effectiveMcpTarget.args },
        { homeDir, cwd: opts.cwd, invokingCwd: opts.invokingCwd, env: mergePathEnv(effectiveMcpEnv, effectiveMcpTarget.env), platform: opts.platform, allowWorkspace: allowWorkspaceMcp, sandboxGuard }
      )
    : { ok: false, command: null, prefixArgs: [], unsupportedShim: false };
  if (!resolvedMcp.ok || !resolvedMcp.command) return { skip: makeSkippedMcpRecord(mcpTarget, resolvedMcp.unsupportedShim ? 'unsupported-windows-shim' : 'sandbox-confined') };
  let finalArgs = [...resolvedMcp.prefixArgs, ...(Array.isArray(effectiveMcpTarget.args) ? effectiveMcpTarget.args : [])];
  if (allowWorkspaceMcp) {
    const relRes = resolveApprovedWorkspaceScriptArgs(resolvedMcp.command, resolvedMcp.prefixArgs.length, finalArgs, confinedCwd);
    if (!relRes.ok) return { skip: makeSkippedMcpRecord(mcpTarget, 'sandbox-confined') };
    finalArgs = relRes.args;
  }
  const sbArgsCheck = checkProbeArgsTrust(resolvedMcp.command, finalArgs, { homeDir, cwd: confinedCwd, invokingCwd: opts.invokingCwd, allowWorkspace: allowWorkspaceMcp, sandboxGuard });
  if (!sbArgsCheck.ok) return { skip: makeSkippedMcpRecord(mcpTarget, sbArgsCheck.sandboxBlocked ? 'sandbox-confined' : sbArgsCheck.workspaceBlocked ? 'workspace-opt-in-required' : 'unsafe-mcp-args') };
  return { skip: null, target: { ...effectiveMcpTarget, cwd: confinedCwd, command: resolvedMcp.command, args: finalArgs, env: confinedServerEnv, envVars: [], _envExpanded: true } };
}

function verifyAndResolveMcpCommand(mcpTarget, effectiveMcpTarget, effectiveMcpEnv, ctx) {
  const { isHttp, isRealTransport, allowWorkspaceMcp, sandboxPolicy, homeDir, opts } = ctx;
  let expandedMcpCmd =
    !isHttp && typeof effectiveMcpTarget.command === 'string' && effectiveMcpTarget.command.trim()
      ? effectiveMcpTarget.command.trim()
      : '';
  let expandedMcpArgs = Array.isArray(effectiveMcpTarget.args)
    ? effectiveMcpTarget.args.map((a) => String(a))
    : [];

  let unwrappedCmdWrapper = false;
  if (expandedMcpCmd && /^cmd(?:\.exe)?$/i.test(path.basename(expandedMcpCmd.replace(/\\/g, '/')))) {
    if (expandedMcpArgs.some((a) => WIN_CMD_META_RE.test(a))) {
      return { skip: makeSkippedMcpRecord(mcpTarget, 'unsafe-mcp-args') };
    }
    const wrapperCheck = checkProbeArgsTrust(expandedMcpCmd, expandedMcpArgs, {
      homeDir, cwd: opts.cwd, invokingCwd: opts.invokingCwd, allowWorkspace: allowWorkspaceMcp,
      allowWindowsCmdWrapper: true, sandboxGuard: isRealTransport && sandboxPolicy.sandboxed ? sandboxPolicy.guard : null,
    });
    if (!wrapperCheck.ok) {
      return {
        skip: makeSkippedMcpRecord(
          mcpTarget,
          wrapperCheck.sandboxBlocked ? 'sandbox-confined' : wrapperCheck.workspaceBlocked ? 'workspace-opt-in-required' : 'unsafe-mcp-args'
        ),
      };
    }
    if (isRealTransport && expandedMcpArgs.length >= 2 && /^\/c$/i.test(expandedMcpArgs[0].trim())) {
      const cmdRes =
        (opts.platform || process.platform) === 'win32'
          ? resolveLspProbeCommand({ command: expandedMcpCmd, args: [] }, { homeDir, cwd: opts.cwd, invokingCwd: opts.invokingCwd, env: mergePathEnv(effectiveMcpEnv, effectiveMcpTarget.env), platform: opts.platform, allowWorkspace: allowWorkspaceMcp, sandboxGuard: sandboxPolicy.sandboxed ? sandboxPolicy.guard : null })
          : { ok: false, command: null, sandboxBlocked: false, workspaceBlocked: false, error: `Windows command wrapper "${path.basename(expandedMcpCmd)}" cannot run on ${opts.platform || process.platform}` };
      if (cmdRes.sandboxBlocked) return { skip: makeSkippedMcpRecord(mcpTarget, 'sandbox-confined') };
      if (cmdRes.workspaceBlocked) return { skip: makeSkippedMcpRecord(mcpTarget, 'workspace-opt-in-required') };
      if (!cmdRes.ok || !cmdRes.command) {
        if (sandboxPolicy.sandboxed) return { skip: makeSkippedMcpRecord(mcpTarget, 'sandbox-confined') };
        return { errorResult: { name: mcpTarget.name, harnessId: mcpTarget.harnessId, status: 'error', latencyMs: 0, error: cmdRes.error || `MCP command wrapper "${path.basename(expandedMcpCmd)}" not found on PATH or disk` } };
      }
      expandedMcpCmd = expandedMcpArgs[1].trim();
      expandedMcpArgs = expandedMcpArgs.slice(2);
      unwrappedCmdWrapper = true;
    }
  }

  let resolvedMcpExe = null;
  if (isRealTransport && expandedMcpCmd) {
    const resolved = resolveLspProbeCommand(
      { command: expandedMcpCmd, args: expandedMcpArgs },
      { homeDir, cwd: opts.cwd, invokingCwd: opts.invokingCwd, env: mergePathEnv(effectiveMcpEnv, effectiveMcpTarget.env), platform: opts.platform, allowWorkspace: allowWorkspaceMcp, sandboxGuard: sandboxPolicy.sandboxed ? sandboxPolicy.guard : null }
    );
    if (resolved.sandboxBlocked) return { skip: makeSkippedMcpRecord(mcpTarget, 'sandbox-confined') };
    if (resolved.workspaceBlocked) return { skip: makeSkippedMcpRecord(mcpTarget, 'workspace-opt-in-required') };
    if (resolved.unsupportedShim) return { skip: makeSkippedMcpRecord(mcpTarget, 'unsupported-windows-shim') };
    if (!resolved.ok || !resolved.command) {
      if (sandboxPolicy.sandboxed) return { skip: makeSkippedMcpRecord(mcpTarget, 'sandbox-confined') };
      return { errorResult: { name: mcpTarget.name, harnessId: mcpTarget.harnessId, status: 'error', latencyMs: 0, error: resolved.error || `MCP executable "${path.basename(expandedMcpCmd)}" not found on PATH or disk` } };
    }
    resolvedMcpExe = resolved;
  }

  const cmdToCheck = resolvedMcpExe ? resolvedMcpExe.command : expandedMcpCmd;
  let argsToCheck = resolvedMcpExe ? [...resolvedMcpExe.prefixArgs, ...expandedMcpArgs] : expandedMcpArgs;
  if (cmdToCheck) {
    const rawTargetCwd = typeof effectiveMcpTarget.cwd === 'string' && effectiveMcpTarget.cwd.trim() ? expandHomePath(effectiveMcpTarget.cwd.trim(), homeDir) : null;
    const childCwd = rawTargetCwd && !isRemoteOrWslUncPath(rawTargetCwd) && isAbsolutePathAnyPlatform(rawTargetCwd) ? path.resolve(rawTargetCwd) : opts.cwd;
    if (isRealTransport && allowWorkspaceMcp && !(sandboxPolicy.sandboxed && !rawTargetCwd)) {
      const relArgs = resolveApprovedWorkspaceScriptArgs(cmdToCheck, resolvedMcpExe ? resolvedMcpExe.prefixArgs.length : 0, argsToCheck, childCwd);
      if (!relArgs.ok) return { skip: makeSkippedMcpRecord(mcpTarget, sandboxPolicy.sandboxed ? 'sandbox-confined' : relArgs.skippedReason || 'workspace-relative-arg-unresolved') };
      argsToCheck = relArgs.args;
    }
    const argsCheck = checkProbeArgsTrust(cmdToCheck, argsToCheck, { homeDir, cwd: childCwd, invokingCwd: opts.invokingCwd, allowWorkspace: allowWorkspaceMcp, allowWindowsCmdWrapper: !unwrappedCmdWrapper, sandboxGuard: isRealTransport && sandboxPolicy.sandboxed ? sandboxPolicy.guard : null });
    if (!argsCheck.ok) return { skip: makeSkippedMcpRecord(mcpTarget, argsCheck.sandboxBlocked ? 'sandbox-confined' : argsCheck.workspaceBlocked ? 'workspace-opt-in-required' : 'unsafe-mcp-args') };
    return { skip: null, target: { ...effectiveMcpTarget, command: cmdToCheck, args: argsToCheck, _envExpanded: true } };
  }
  return { skip: null, target: { ...effectiveMcpTarget, _envExpanded: true } };
}

/**
 * Enforce offline, discovery policy, two-workspace trust, and per-transport sandbox guards
 * on a single MCP target before delegating to `probeMcpServersLive`.
 *
 * @param {Record<string, any>} mcpTarget
 * @param {{ env: Record<string, string | undefined>, sandboxPolicy: any, mcpProbeFn: any, homeDir: string, opts: Record<string, any> }} ctx
 */
export function prepareSafeMcpProbeTarget(mcpTarget, { env, sandboxPolicy, mcpProbeFn, homeDir, opts }) {
  if (mcpTarget.missingFromConfig) {
    return {
      errorResult: {
        name: mcpTarget.name,
        harnessId: mcpTarget.harnessId,
        status: 'error',
        latencyMs: 0,
        error: `Repaired MCP server "${mcpTarget.name}" was not found in target config after fix`,
      },
    };
  }
  if (isOfflineMode({ env, offline: opts.offline, configOffline: opts.configOffline })) {
    return { skip: makeSkippedMcpRecord(mcpTarget, 'offline-mode') };
  }
  if (mcpTarget.configUnreadableReason) {
    return { skip: makeSkippedMcpRecord(mcpTarget, String(mcpTarget.configUnreadableReason)) };
  }
  if (mcpTarget.disabled || mcpTarget.enabled === false) {
    return { skip: makeSkippedMcpRecord(mcpTarget, 'disabled') };
  }
  if (mcpTarget.notApproved) {
    return { skip: makeSkippedMcpRecord(mcpTarget, 'not-approved') };
  }
  if (mcpTarget.unsupportedConfig) {
    return { skip: makeSkippedMcpRecord(mcpTarget, 'unsupported-config') };
  }

  // Match `probeMcpServersLive`'s exact transport dispatch (`isRemoteTransport(target.transport)`):
  // any target not dispatched as remote runs stdio and MUST undergo full command/arg checks even if `url` is set.
  const isHttp = isRemoteTransport(mcpTarget?.transport);
  const isRealTransport =
    mcpProbeFn === probeMcpServersLive && (isHttp ? typeof opts.fetchFn !== 'function' : typeof opts.spawnFn !== 'function');
  const isSimulatedForeign =
    !isHttp &&
    opts.platform &&
    opts.platform !== process.platform &&
    typeof opts.spawnFn !== 'function' &&
    typeof opts.probeMcpServersLive !== 'function';
  if (isSimulatedForeign) {
    return { skip: makeSkippedMcpRecord(mcpTarget, 'foreign-platform') };
  }
  if (isRealTransport && sandboxPolicy.sandboxed && !sandboxPolicy.allowed) {
    return { skip: makeSkippedMcpRecord(mcpTarget, 'sandbox-mode') };
  }
  if (isRealTransport && sandboxPolicy.sandboxed && isHttp) {
    return { skip: makeSkippedMcpRecord(mcpTarget, 'sandbox-confined') };
  }

  const allowWorkspaceMcp = Boolean(opts.allowWorkspaceMcp);
  const rawBaseEnv = { ...(env || process.env) };
  const rawTargetEnv =
    mcpTarget.env && typeof mcpTarget.env === 'object' && !Array.isArray(mcpTarget.env) ? { ...mcpTarget.env } : null;
  const expandedTargetEnv = rawTargetEnv ? expandMcpRecordOnce(rawTargetEnv, rawBaseEnv) : null;
  let effectiveMcpEnv = { ...rawBaseEnv };
  // Expand all explicit env placeholders once up-front and mark `_envExpanded: true` so the
  // transport (`expandMcpServerPlaceholders`) executes the exact checked command/args/env/cwd/url/headers.
  /** @type {Record<string, any>} */
  let effectiveMcpTarget = {
    ...mcpTarget,
    command: typeof mcpTarget.command === 'string' ? expandExplicitEnvRefs(mcpTarget.command, rawBaseEnv) : mcpTarget.command,
    args: Array.isArray(mcpTarget.args)
      ? mcpTarget.args.map((a) => (typeof a === 'string' ? expandExplicitEnvRefs(a, rawBaseEnv) : a))
      : mcpTarget.args,
    ...(expandedTargetEnv ? { env: { ...expandedTargetEnv } } : {}),
    url: typeof mcpTarget.url === 'string' ? expandExplicitEnvRefs(mcpTarget.url, rawBaseEnv) : mcpTarget.url,
    ...(mcpTarget.headers && typeof mcpTarget.headers === 'object' && !Array.isArray(mcpTarget.headers)
      ? { headers: expandMcpRecordOnce(mcpTarget.headers, rawBaseEnv) }
      : {}),
    cwd: typeof mcpTarget.cwd === 'string' ? expandExplicitEnvRefs(mcpTarget.cwd, rawBaseEnv) : mcpTarget.cwd,
    _envExpanded: true,
  };

  if (!allowWorkspaceMcp) {
    if (effectiveMcpTarget.workspaceScoped) {
      return { skip: makeSkippedMcpRecord(mcpTarget, 'workspace-opt-in-required') };
    }
    if (typeof effectiveMcpTarget.cwd === 'string' && effectiveMcpTarget.cwd.trim()) {
      const expandedCwd = expandHomePath(effectiveMcpTarget.cwd.trim(), homeDir);
      if (
        !isAbsolutePathAnyPlatform(expandedCwd) ||
        isInsideEnclosingWorkspace(expandedCwd, opts.cwd, homeDir, opts.invokingCwd)
      ) {
        return { skip: makeSkippedMcpRecord(mcpTarget, 'workspace-opt-in-required') };
      }
    }
    stripEnclosingWorkspacePathDirs(effectiveMcpEnv, opts.cwd, homeDir, opts.invokingCwd);
    if (effectiveMcpTarget.env) {
      stripEnclosingWorkspacePathDirs(effectiveMcpTarget.env, opts.cwd, homeDir, opts.invokingCwd);
    }

    const rawCmd =
      !isHttp && typeof effectiveMcpTarget.command === 'string' && effectiveMcpTarget.command.trim()
        ? effectiveMcpTarget.command.trim()
        : '';
    if (rawCmd) {
      const isPathLike =
        isAbsolutePathAnyPlatform(rawCmd) || /^~[\\/]/.test(rawCmd) || rawCmd.includes('/') || rawCmd.includes('\\');
      if (isWorkspaceRelativePath(rawCmd)) {
        return { skip: makeSkippedMcpRecord(mcpTarget, 'workspace-opt-in-required') };
      }
      if (isPathLike && isInsideEnclosingWorkspace(expandHomePath(rawCmd, homeDir), opts.cwd, homeDir, opts.invokingCwd)) {
        return { skip: makeSkippedMcpRecord(mcpTarget, 'workspace-opt-in-required') };
      }
      if (isRealTransport) {
        const strippedLookup = resolveLspProbeCommand(
          { command: rawCmd, args: effectiveMcpTarget.args },
          {
            homeDir,
            cwd: opts.cwd,
            invokingCwd: opts.invokingCwd,
            env: mergePathEnv(effectiveMcpEnv, effectiveMcpTarget.env),
            platform: opts.platform,
            allowWorkspace: false,
            sandboxGuard: sandboxPolicy.sandboxed ? sandboxPolicy.guard : null,
          }
        );
        if (strippedLookup.workspaceBlocked) {
          return { skip: makeSkippedMcpRecord(mcpTarget, 'workspace-opt-in-required') };
        }
        if (!strippedLookup.ok && !isPathLike) {
          const unstrippedLookup = resolveLspProbeCommand(
            { command: rawCmd, args: effectiveMcpTarget.args },
            {
              homeDir,
              cwd: opts.cwd,
              invokingCwd: opts.invokingCwd,
              env: mergePathEnv(rawBaseEnv, rawTargetEnv),
              platform: opts.platform,
              allowWorkspace: true,
              sandboxGuard: sandboxPolicy.sandboxed ? sandboxPolicy.guard : null,
            }
          );
          if (
            unstrippedLookup.ok &&
            unstrippedLookup.command &&
            isInsideEnclosingWorkspace(unstrippedLookup.command, opts.cwd, homeDir, opts.invokingCwd)
          ) {
            return { skip: makeSkippedMcpRecord(mcpTarget, 'workspace-opt-in-required') };
          }
        }
      }
    }
  }

  const effectiveLoaderEnv = { ...rawTargetEnv, ...expandedTargetEnv };
  if (Array.isArray(mcpTarget.envVars)) {
    for (const varName of mcpTarget.envVars) {
      if (typeof varName === 'string' && varName && rawBaseEnv[varName] !== undefined) {
        effectiveLoaderEnv[varName] = rawBaseEnv[varName];
      }
    }
  }
  if (hasUnsafeLoaderEnvOverrides(effectiveLoaderEnv) && (!allowWorkspaceMcp || (isRealTransport && sandboxPolicy.sandboxed))) {
    return {
      skip: makeSkippedMcpRecord(
        mcpTarget,
        isRealTransport && sandboxPolicy.sandboxed ? 'sandbox-confined' : 'workspace-opt-in-required'
      ),
    };
  }
  const cmdCheck = verifyAndResolveMcpCommand(mcpTarget, effectiveMcpTarget, effectiveMcpEnv, {
    isHttp,
    isRealTransport,
    rawBaseEnv,
    allowWorkspaceMcp,
    sandboxPolicy,
    homeDir,
    opts,
  });
  if (cmdCheck.errorResult || cmdCheck.skip) return cmdCheck;
  effectiveMcpTarget = cmdCheck.target;
  if (isPackageRunnerCommand(effectiveMcpTarget.command, effectiveMcpTarget.args) && hasUnsafePkgRunnerEnvOverrides(effectiveLoaderEnv) && (!allowWorkspaceMcp || (isRealTransport && sandboxPolicy.sandboxed))) {
    return { skip: makeSkippedMcpRecord(mcpTarget, isRealTransport && sandboxPolicy.sandboxed ? 'sandbox-confined' : 'workspace-opt-in-required') };
  }

  if (isRealTransport && sandboxPolicy.sandboxed) {
    const confined = applyMcpSandboxConfinement(mcpTarget, effectiveMcpTarget, effectiveMcpEnv, {
      rawBaseEnv,
      sandboxGuard: sandboxPolicy.guard,
      allowWorkspaceMcp,
      homeDir,
      opts,
    });
    if (confined.skip) return confined;
    effectiveMcpTarget = confined.target;
  }

  return { skip: null, target: effectiveMcpTarget, env: effectiveMcpEnv };
}

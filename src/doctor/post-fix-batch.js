// Unified batched post-fix live verification and rollback coordinator (#1027).
// Runs one consolidated, deduplicated verification pass over 1 or N applied Doctor fixes:
//  - Static syntax & file checks
//  - Deduplicated per-harness non-mutating acceptance checks (once per affected harness)
//  - Bounded-concurrency live LSP (`initialize`/`shutdown`/`exit`) & MCP (`probeMcpServersLive`) handshakes
//  - Single end-of-batch Doctor re-check
//  - Consolidated summary banner + selective or full-batch backup rollback.

import os from 'node:os';
import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { isPathInsideDir } from '../fs-safe.js';
import { redactDoctorHomePath, redactDoctorText } from '../doctor-tier3.js';
import { probeMcpServersLive } from '../live-probes.js';
import { scanHooksAndPlugins } from '../ecosystem/hooks.js';
import { collectHookHealthItems } from './hook-health.js';
import { collectHookHygieneIssues } from './hooks.js';
import { collectWindowsMcpIssues } from './mcp.js';
import { buildBackupRestoreCommand, formatPostFixVerificationWarning, verifyDoctorFixPostApply } from './fix-verify.js';
import { recordDoctorFixResultActivity } from './fix-ledger.js';
import { probeLspServerLive, resolveSandboxProbePolicy } from './lsp-live-probe.js';
import { evaluateRecordHarnessCheck, probeHarnessAcceptance } from './harness-verify.js';
import {
  buildAppliedFixTargetRecord,
  discoverBatchMcpTargets,
  extractLspTargetsForFix,
  extractMcpTargetsForFix,
  lspKeyOf,
  mcpKeyOf,
  prepareSafeMcpProbeTarget,
} from './post-fix-targets.js';
import {
  POST_FIX_VERIFICATION_STATUS,
  analyzeBatchRollbackOverlap,
  formatBatchVerificationSummary,
  isInstallerNonRollbackItem,
  isManualRollbackOnlyItem,
  rollbackDoctorFixBatch,
  summarizeSkipReason,
} from './post-fix-rollback.js';

export {
  POST_FIX_VERIFICATION_STATUS,
  buildAppliedFixTargetRecord,
  extractLspTargetsForFix,
  extractMcpTargetsForFix,
  formatBatchVerificationSummary,
  isInstallerNonRollbackItem,
  isManualRollbackOnlyItem,
  rollbackDoctorFixBatch,
};

export const DEFAULT_POST_FIX_CONCURRENCY = 4;
const MAX_POST_FIX_CONCURRENCY = 4;

const PATH_PENDING_RESTART_KINDS = new Set(['path', 'not-in-path', 'lsp-off-path', 'path-hygiene']);

const HARNESS_ACCEPTANCE_KINDS = new Set([
  'lsp-unwired',
  'lsp-broken',
  'mcp-windows',
  'mcp-broken',
  'project-mcp-missing',
  'config-syntax',
  'hook-hygiene',
  'hook-duplicate',
]);

async function runBoundedPool(tasks, concurrency) {
  const cap = Math.max(1, Math.min(MAX_POST_FIX_CONCURRENCY, Math.floor(Number(concurrency) || DEFAULT_POST_FIX_CONCURRENCY)));
  const results = Array.from({ length: tasks.length });
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const idx = next++;
      results[idx] = await tasks[idx]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(cap, Math.max(1, tasks.length)) }, () => worker()));
  return results;
}

function getRecordRuleEntries(rec) {
  const combined = Array.isArray(rec?.plan?.combinedRules) && rec.plan.combinedRules.length > 0 ? rec.plan.combinedRules : null;
  if (combined) {
    return combined
      .filter((cr) => cr && typeof cr === 'object')
      .map((cr) => ({
        kind: String(cr.kind || rec.kind || ''),
        key: typeof cr.key === 'string' && cr.key ? cr.key : null,
      }));
  }
  return [{ kind: String(rec?.kind || ''), key: typeof rec?.key === 'string' && rec.key ? rec.key : null }];
}

function getRecordAllKinds(rec) {
  const kinds = new Set();
  if (rec?.kind) kinds.add(String(rec.kind));
  for (const entry of getRecordRuleEntries(rec)) {
    if (entry.kind) kinds.add(entry.kind);
  }
  return [...kinds];
}

async function runBatchDiagnosticsOnce(records, opts) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  if (typeof opts.runPostDiagnostics === 'function') {
    if (opts.signal?.aborted) {
      return { ok: false, aborted: true, items: [], error: null, coveredKinds: null };
    }
    try {
      const diag = await opts.runPostDiagnostics();
      if (diag === null || opts.signal?.aborted) {
        return { ok: false, aborted: true, items: [], error: null, coveredKinds: null };
      }
      return { ok: true, aborted: false, items: Array.isArray(diag?.items) ? diag.items : [], error: null, coveredKinds: null };
    } catch (err) {
      if (opts.signal?.aborted || err?.name === 'AbortError') {
        return { ok: false, aborted: true, items: [], error: null, coveredKinds: null };
      }
      return {
        ok: false,
        aborted: false,
        items: [],
        error: `Post-fix Doctor re-check failed: ${redactDoctorText(err?.message || String(err), { homeDir: opts.homeDir })}`,
        coveredKinds: null,
      };
    }
  }
  const kinds = new Set();
  for (const r of records) {
    for (const k of getRecordAllKinds(r)) kinds.add(k);
  }
  const coveredKinds = new Set();
  const items = [];
  const scanOpts = { homeDir: opts.homeDir || os.homedir(), ...(opts.cwd ? { cwd: opts.cwd } : {}), platform };
  try {
    if (kinds.has('hook-hygiene')) {
      coveredKinds.add('hook-hygiene');
      items.push(...(collectHookHygieneIssues({}, scanOpts)?.items || []));
    }
    if (kinds.has('hook-duplicate')) {
      coveredKinds.add('hook-duplicate');
      items.push(...(collectHookHealthItems(scanHooksAndPlugins(scanOpts))?.items || []));
    }
    if (kinds.has('mcp-windows') && platform === 'win32') {
      coveredKinds.add('mcp-windows');
      items.push(...(collectWindowsMcpIssues({ mcpServers: [] }, scanOpts)?.items || []));
    }
    return { ok: true, items, error: null, coveredKinds };
  } catch (err) {
    return {
      ok: false,
      items: [],
      error: `Post-fix Doctor re-check failed: ${redactDoctorText(err?.message || String(err), { homeDir: opts.homeDir })}`,
      coveredKinds,
    };
  }
}

function harnessProbeScopeKey(hId, rec) {
  if (hId === 'opencode') {
    const ocFile = (rec.targetPaths || []).find((p) => /^opencode\.jsonc?$/i.test(path.basename(p)));
    return `${hId}\0${ocFile ? normalizeFsPath(path.resolve(ocFile)) : ''}`;
  }
  if (hId === 'codex') {
    const tomlFile = (rec.targetPaths || []).find((p) => path.basename(p).toLowerCase() === 'config.toml');
    return `${hId}\0${tomlFile ? normalizeFsPath(path.dirname(path.resolve(tomlFile))) : ''}`;
  }
  if (hId === 'claude') {
    const srv = rec.mcpTargets?.length === 1 ? rec.mcpTargets[0].name : '';
    return `${hId}\0${rec.kind === 'lsp-unwired' || rec.kind === 'lsp-broken' ? 'lsp' : srv}`;
  }
  return `${hId}\0`;
}

function collectBatchProbeTargets(records) {
  /** @type {Map<string, { harnessId: string, kinds: Set<string>, expectedServers: Set<string>, targetPaths: Set<string>, workspaceScoped: boolean }>} */
  const harnessContexts = new Map();
  /** @type {Map<string, any>} */
  const uniqueLspTargets = new Map();
  /** @type {Map<string, any>} */
  const uniqueMcpTargets = new Map();

  for (const rec of records) {
    if (rec.result?.needsRerun === true) continue;
    const recKinds = getRecordAllKinds(rec);
    if (recKinds.some((k) => HARNESS_ACCEPTANCE_KINDS.has(k))) {
      const recWs =
        Boolean(rec.plan?.workspaceScoped) ||
        (rec.mcpTargets || []).some((m) => m.workspaceScoped) ||
        (rec.lspTargets || []).some((l) => l.workspaceScoped);
      for (const h of rec.harnesses) {
        const hk = harnessProbeScopeKey(h, rec);
        if (!harnessContexts.has(hk)) {
          harnessContexts.set(hk, {
            harnessId: h,
            kinds: new Set(),
            expectedServers: new Set(),
            targetPaths: new Set(),
            workspaceScoped: false,
          });
        }
        const ctx = harnessContexts.get(hk);
        for (const k of recKinds) ctx.kinds.add(k);
        if (recWs) ctx.workspaceScoped = true;
        for (const s of rec.mcpTargets) ctx.expectedServers.add(s.name);
        for (const p of rec.targetPaths) ctx.targetPaths.add(p);
      }
    }
    for (const t of rec.lspTargets) {
      const k = lspKeyOf(t);
      if (!uniqueLspTargets.has(k)) uniqueLspTargets.set(k, t);
    }
    for (const t of rec.mcpTargets) {
      const k = mcpKeyOf(t);
      if (!uniqueMcpTargets.has(k)) uniqueMcpTargets.set(k, t);
    }
  }
  return { harnessContexts, uniqueLspTargets, uniqueMcpTargets };
}

function resolveHarnessWorkspaceConsent(hCtx, opts) {
  const kinds = [...hCtx.kinds];
  const hasLspKind = kinds.some((k) => k === 'lsp-unwired' || k === 'lsp-broken' || k === 'lsp-off-path');
  const hasMcpKind =
    kinds.some((k) => k === 'mcp-windows' || k === 'mcp-broken' || k === 'project-mcp-missing') ||
    hCtx.expectedServers.size > 0;
  if (hasLspKind && hasMcpKind) return Boolean(opts.allowWorkspaceLsp && opts.allowWorkspaceMcp);
  if (hasLspKind) return Boolean(opts.allowWorkspaceLsp);
  if (hasMcpKind) return Boolean(opts.allowWorkspaceMcp);
  return Boolean(opts.allowWorkspaceLsp && opts.allowWorkspaceMcp);
}

async function executeBatchLiveProbes(probeTargets, opts, homeDir) {
  /** @type {Map<string, any>} */
  const harnessCheckMap = new Map();
  /** @type {Map<string, any>} */
  const lspCheckMap = new Map();
  /** @type {Map<string, any>} */
  const mcpCheckMap = new Map();

  for (const [k, lspTarget] of probeTargets.uniqueLspTargets.entries()) {
    if (lspTarget.disabled) {
      lspCheckMap.set(k, {
        ok: true,
        status: 'skipped',
        serverId: lspTarget.serverId,
        command: '',
        latencyMs: 0,
        error: null,
        skippedReason: 'disabled',
      });
    } else if (lspTarget.missingFromConfig) {
      lspCheckMap.set(k, {
        ok: false,
        status: 'error',
        serverId: lspTarget.serverId,
        command: '',
        latencyMs: 0,
        error: `Wired LSP server "${lspTarget.name || lspTarget.serverId}" was not found in target harness config after fix`,
        skippedReason: null,
      });
    }
  }
  for (const [k, mcpTarget] of probeTargets.uniqueMcpTargets.entries()) {
    if (mcpTarget.missingFromConfig) {
      mcpCheckMap.set(k, {
        name: mcpTarget.name,
        harnessId: mcpTarget.harnessId,
        status: 'error',
        latencyMs: 0,
        error: `Repaired MCP server "${mcpTarget.name}" was not found in target config after fix`,
        skippedReason: null,
      });
    }
  }
  if (opts.skipLiveVerify === true) return { harnessCheckMap, lspCheckMap, mcpCheckMap };

  const env = opts.env || process.env;
  const sandboxPolicy = resolveSandboxProbePolicy(env);
  const lspProbeFn = typeof opts.probeLspServerLive === 'function' ? opts.probeLspServerLive : probeLspServerLive;
  const mcpProbeFn = typeof opts.probeMcpServersLive === 'function' ? opts.probeMcpServersLive : probeMcpServersLive;
  const harnessProbeFn = typeof opts.probeHarnessAcceptance === 'function' ? opts.probeHarnessAcceptance : probeHarnessAcceptance;
  const concurrency = opts.concurrency ?? DEFAULT_POST_FIX_CONCURRENCY;
  const liveTasks = [];

  for (const [hk, hCtx] of probeTargets.harnessContexts.entries()) {
    liveTasks.push(async () => {
      try {
        const res = await harnessProbeFn(
          hCtx.harnessId,
          {
            kinds: [...hCtx.kinds],
            expectedServers: [...hCtx.expectedServers],
            targetPaths: [...hCtx.targetPaths],
            workspaceScoped: hCtx.workspaceScoped,
          },
          {
            harnesses: opts.harnesses,
            homeDir,
            cwd: opts.cwd,
            env: opts.env,
            platform: opts.platform,
            offline: opts.offline,
            configOffline: opts.configOffline,
            allowWorkspace: resolveHarnessWorkspaceConsent(hCtx, opts),
            timeoutMs: opts.timeoutMs,
            signal: opts.signal,
            captureSubprocess: opts.captureSubprocess,
          }
        );
        harnessCheckMap.set(hk, res);
      } catch (err) {
        harnessCheckMap.set(hk, { ok: false, status: 'error', harness: hCtx.harnessId, command: null, latencyMs: 0, error: redactDoctorText(`Harness acceptance probe threw: ${err?.message || String(err)}`, { homeDir }), skippedReason: null });
      }
    });
  }

  for (const [k, lspTarget] of probeTargets.uniqueLspTargets.entries()) {
    if (lspCheckMap.has(k)) continue;
    liveTasks.push(async () => {
      try {
        const res = await lspProbeFn(lspTarget, {
          timeoutMs: opts.timeoutMs,
          signal: opts.signal,
          appVersion: opts.appVersion,
          homeDir,
          cwd: opts.cwd,
          invokingCwd: opts.invokingCwd,
          env: opts.env,
          platform: opts.platform,
          offline: opts.offline,
          configOffline: opts.configOffline,
          allowWorkspace: Boolean(opts.allowWorkspaceLsp),
          spawnFn: opts.spawnFn,
        });
        lspCheckMap.set(k, res);
      } catch (err) {
        lspCheckMap.set(k, { ok: false, status: 'error', serverId: lspTarget.serverId, command: lspTarget.command || '', latencyMs: 0, error: redactDoctorText(`LSP live probe threw: ${err?.message || String(err)}`, { homeDir }), skippedReason: null });
      }
    });
  }

  for (const [k, mcpTarget] of probeTargets.uniqueMcpTargets.entries()) {
    if (mcpCheckMap.has(k)) continue;
    liveTasks.push(async () => {
      try {
        const prepared = prepareSafeMcpProbeTarget(mcpTarget, {
          env,
          sandboxPolicy,
          mcpProbeFn,
          homeDir,
          opts,
        });
        if (prepared.errorResult) {
          mcpCheckMap.set(k, prepared.errorResult);
          return;
        }
        if (prepared.skip) {
          mcpCheckMap.set(k, prepared.skip);
          return;
        }
        const res = await mcpProbeFn({
          servers: [prepared.target],
          timeoutMs: opts.timeoutMs,
          signal: opts.signal,
          appVersion: opts.appVersion,
          homeDir,
          cwd: opts.cwd,
          env: prepared.env,
          offline: opts.offline,
          configOffline: opts.configOffline,
          allowWorkspaceMcp: Boolean(opts.allowWorkspaceMcp),
          concurrency: 1,
          spawnFn: opts.spawnFn,
          fetchFn: opts.fetchFn,
        });
        const first = Array.isArray(res?.servers) && res.servers[0] ? res.servers[0] : null;
        mcpCheckMap.set(
          k,
          first || {
            name: mcpTarget.name,
            harnessId: mcpTarget.harnessId,
            status: 'error',
            latencyMs: 0,
            error: 'MCP live probe returned no result',
          }
        );
      } catch (err) {
        mcpCheckMap.set(k, { name: mcpTarget.name, harnessId: mcpTarget.harnessId, status: 'error', latencyMs: 0, error: redactDoctorText(`MCP live probe threw: ${err?.message || String(err)}`, { homeDir }), skippedReason: null });
      }
    });
  }

  await runBoundedPool(liveTasks, concurrency);
  return { harnessCheckMap, lspCheckMap, mcpCheckMap };
}

function attributeBatchNewErrors(records, rawNewErrors) {
  /** @type {Map<number, Array<{ kind: string, key: string | null, title: string }>>} */
  const byRecord = new Map();
  /** @type {Array<{ kind: string, key: string | null, title: string }>} */
  const unattributed = [];

  const recordMeta = records.map((rec) => {
    const normPaths = new Set();
    for (const p of [...(rec.targetPaths || []), rec.targetPath, rec.plan?.targetPath, rec.plan?.item?.path]) {
      if (typeof p === 'string' && p.trim()) normPaths.add(normalizeFsPath(path.resolve(p)));
    }
    const keys = new Set();
    if (typeof rec.key === 'string' && rec.key) keys.add(rec.key);
    for (const entry of getRecordRuleEntries(rec)) {
      if (entry.key) keys.add(entry.key);
    }
    for (const it of Array.isArray(rec.plan?.items) ? rec.plan.items : []) {
      if (typeof it?.key === 'string' && it.key) keys.add(it.key);
    }
    return { normPaths, keys };
  });

  const addFor = (idx, ne) => {
    if (!byRecord.has(idx)) byRecord.set(idx, []);
    const arr = byRecord.get(idx);
    if (!arr.some((e) => e.key && e.key === ne.key)) {
      arr.push({ kind: ne.kind, key: ne.key, title: ne.title });
    }
  };

  for (const ne of rawNewErrors) {
    const matched = [];
    if (ne.path) {
      const normErr = normalizeFsPath(path.resolve(ne.path));
      for (let i = 0; i < recordMeta.length; i++) {
        if (recordMeta[i].normPaths.has(normErr)) matched.push(i);
      }
    }
    if (matched.length === 0 && ne.key) {
      for (let i = 0; i < recordMeta.length; i++) {
        if (recordMeta[i].keys.has(ne.key)) matched.push(i);
      }
    }
    if (matched.length > 0) {
      for (const idx of matched) addFor(idx, ne);
    } else {
      unattributed.push({ kind: ne.kind, key: ne.key, title: ne.title });
    }
  }
  return { byRecord, unattributed };
}

function evaluateNeedsRerunVerification(rec, stat, attributedNewErrors, restoreCommand, homeDir) {
  const rerunErrors = Array.isArray(attributedNewErrors) ? attributedNewErrors : [];
  const rerunIssues = rerunErrors.map((ne) => `Introduced new Doctor error [${ne.kind}]: ${ne.title}`);
  const hasErr = rerunErrors.length > 0;
  const customMsg = typeof rec?.result?.message === 'string' && rec.result.message.trim() ? rec.result.message.trim() : '';
  const fallbackDetail =
    rec?.kind === 'lsp-broken'
      ? 'Prerequisite installed; re-run Doctor fix to install and verify the language server'
      : 'Follow-up required; open a new terminal and run hm doctor';
  return {
    ok: !hasErr,
    checked: hasErr,
    verificationStatus: /** @type {'verified-live' | 'verified-static' | 'verification-failed' | null} */ (
      hasErr ? POST_FIX_VERIFICATION_STATUS.VERIFICATION_FAILED : null
    ),
    verificationDetail: hasErr
      ? redactDoctorText(rerunIssues.slice(0, 2).join('; '), { homeDir })
      : redactDoctorText(customMsg || fallbackDetail, { homeDir }),
    syntaxOk: stat.syntaxOk,
    targetCleared: null,
    newErrors: rerunErrors,
    issues: rerunIssues,
    restoreCommand,
    liveChecks: { lsp: [], mcp: [], harnesses: [] },
  };
}

function evaluateBatchItemVerification(rec, stat, ctx) {
  const { diagRun, attributedNewErrors, harnessCheckMap, lspCheckMap, mcpCheckMap, homeDir } = ctx;
  const restoreCommand = buildBackupRestoreCommand(rec.backupId);
  const issues = [...(stat.issues || [])];
  const newErrors = [...(stat.newErrors || [])];
  let targetCleared = stat.targetCleared;
  let checked = Boolean(stat.checked);

  if (rec.result?.needsRerun === true) {
    return evaluateNeedsRerunVerification(rec, stat, attributedNewErrors, restoreCommand, homeDir);
  }

  const ruleEntries = getRecordRuleEntries(rec);
  const recKinds = getRecordAllKinds(rec);
  const diagCoversKind =
    diagRun.coveredKinds === null || recKinds.some((k) => diagRun.coveredKinds?.has(k));
  if (diagRun.aborted) {
    // Verification was cancelled before post-fix diagnostics completed; never report a false failure.
  } else if (diagRun.error && diagCoversKind) {
    checked = true;
    issues.push(diagRun.error);
  } else if (diagCoversKind) {
    checked = true;
    const changedItemKeys =
      Array.isArray(rec.plan?.changedItemKeys) && rec.plan.changedItemKeys.length > 0
        ? [...new Set(rec.plan.changedItemKeys.filter((k) => typeof k === 'string' && k))]
        : null;
    const planItems = Array.isArray(rec.plan?.items) && rec.plan.items.length > 0 ? rec.plan.items : [];
    const combinedKeys =
      Array.isArray(rec.plan?.combinedRules) && rec.plan.combinedRules.length > 0
        ? ruleEntries
            .filter((e) => e.key && (diagRun.coveredKinds === null || diagRun.coveredKinds?.has(e.kind)))
            .map((e) => e.key)
        : [];
    const targetKeys = changedItemKeys
      ? changedItemKeys
      : combinedKeys.length > 0
        ? [...new Set(combinedKeys)]
        : planItems.length > 0
          ? [...new Set(planItems.map((it) => it?.key).filter((k) => typeof k === 'string' && k))]
          : rec.key
            ? [rec.key]
            : [];
    if (targetKeys.length > 0) {
      const isPathFix = recKinds.some((rk) => PATH_PENDING_RESTART_KINDS.has(rk));
      const remainingKeys = targetKeys.filter((k) =>
        diagRun.items.some((it) => it && it.key === k && !(isPathFix && it.kind === 'path-pending-restart'))
      );
      if (remainingKeys.length > 0) {
        targetCleared = false;
        for (const rk of remainingKeys) {
          issues.push(`Targeted Doctor finding (${rk}) did not clear after applying fix`);
        }
      } else if (targetCleared !== false) {
        targetCleared = true;
      }
    }
  }
  for (const ne of attributedNewErrors || []) {
    checked = true;
    if (!newErrors.some((e) => e.key && e.key === ne.key)) {
      newErrors.push(ne);
      issues.push(`Introduced new Doctor error [${ne.kind}]: ${ne.title}`);
    }
  }

  const serverLivePasses = [];
  const harnessLivePasses = [];
  const liveSkipReasons = [];
  const lspChecks = [];
  const mcpChecks = [];
  const harnessChecks = [];

  for (const t of rec.lspTargets) {
    const r = lspCheckMap.get(lspKeyOf(t));
    if (!r) continue;
    lspChecks.push({
      serverId: t.serverId,
      command: r.command || t.command,
      status: r.status,
      latencyMs: r.latencyMs ?? 0,
      error: r.error || null,
      skippedReason: r.skippedReason || null,
    });
    if (r.status === 'ok') {
      checked = true;
      serverLivePasses.push(`LSP ${t.serverId} handshake ok (${r.latencyMs}ms)`);
    } else if (r.status === 'skipped' || r.status === 'aborted') {
      liveSkipReasons.push(r.skippedReason || r.status);
    } else {
      checked = true;
      issues.push(r.error || `LSP ${t.serverId} live handshake failed`);
    }
  }

  for (const t of rec.mcpTargets) {
    const r = mcpCheckMap.get(mcpKeyOf(t));
    if (!r) continue;
    mcpChecks.push({
      serverId: t.name,
      harnessId: t.harnessId,
      status: r.status,
      latencyMs: r.latencyMs ?? 0,
      error: r.error || null,
      skippedReason: r.skippedReason || null,
    });
    if (r.status === 'ok') {
      checked = true;
      serverLivePasses.push(`MCP ${t.name} initialize ok (${r.latencyMs}ms)`);
    } else if (r.status === 'reachable') {
      checked = true;
      liveSkipReasons.push('mcp-endpoint-reachable-only');
    } else if (r.status === 'skipped' || r.status === 'aborted' || r.status === 'offline') {
      liveSkipReasons.push(r.skippedReason || r.status);
    } else {
      checked = true;
      issues.push(redactDoctorText(r.error || `MCP ${t.name} live handshake failed`, { homeDir }));
    }
  }

  if (recKinds.some((k) => HARNESS_ACCEPTANCE_KINDS.has(k))) {
    for (const h of rec.harnesses) {
      const rawCheck = harnessCheckMap.get(harnessProbeScopeKey(h, rec));
      if (!rawCheck) continue;
      const r = evaluateRecordHarnessCheck(h, rawCheck, rec, homeDir);
      harnessChecks.push({
        harness: h,
        status: r.status,
        command: r.command || null,
        latencyMs: r.latencyMs ?? 0,
        error: r.error || null,
        skippedReason: r.skippedReason || null,
      });
      if (r.status === 'ok') {
        checked = true;
        harnessLivePasses.push(`${h} config accepted`);
      } else if (r.status === 'skipped' || r.status === 'aborted') {
        liveSkipReasons.push(r.skippedReason || r.status);
      } else {
        checked = true;
        issues.push(redactDoctorText(r.error || `${h} rejected configuration`, { homeDir }));
      }
    }
  }

  const ok = stat.syntaxOk && newErrors.length === 0 && targetCleared !== false && issues.length === 0;
  const totalServerTargets = rec.lspTargets.length + rec.mcpTargets.length;
  const hasServerTargets = totalServerTargets > 0;
  const expectedHarnessChecks = recKinds.some((k) => HARNESS_ACCEPTANCE_KINDS.has(k)) ? rec.harnesses.length : 0;
  const liveVerified = hasServerTargets
    ? serverLivePasses.length === totalServerTargets
    : expectedHarnessChecks > 0 && harnessLivePasses.length === expectedHarnessChecks;
  const allLivePasses = [...serverLivePasses, ...harnessLivePasses];
  if (diagRun.aborted && !liveSkipReasons.includes('aborted')) liveSkipReasons.push('aborted');
  /** @type {'verified-live' | 'verified-static' | 'verification-failed' | null} */
  const verificationStatus = !ok
    ? POST_FIX_VERIFICATION_STATUS.VERIFICATION_FAILED
    : !checked
      ? null
      : liveVerified
        ? POST_FIX_VERIFICATION_STATUS.VERIFIED_LIVE
        : POST_FIX_VERIFICATION_STATUS.VERIFIED_STATIC;
  const verificationDetail = !ok
    ? redactDoctorText(issues.slice(0, 2).join('; ') || 'Post-fix verification failed', { homeDir })
    : !checked
      ? diagRun.aborted
        ? 'Verification cancelled before completion'
        : 'No static or live verification check applies'
      : liveVerified
        ? allLivePasses.slice(0, 3).join('; ')
        : allLivePasses.length > 0 && liveSkipReasons.length > 0
          ? `${allLivePasses.slice(0, 2).join('; ')}; ${summarizeSkipReason(liveSkipReasons)}`
          : summarizeSkipReason(liveSkipReasons);

  return {
    ok,
    checked,
    verificationStatus,
    verificationDetail,
    syntaxOk: stat.syntaxOk,
    targetCleared,
    newErrors,
    issues,
    restoreCommand,
    liveChecks: { lsp: lspChecks, mcp: mcpChecks, harnesses: harnessChecks },
  };
}

function computeSafeScopedRestoreSelector(item, verifiedItems, absHome) {
  if (item.targetPaths.length !== 1) return null;
  const singlePath = path.resolve(item.targetPaths[0]);
  if (!isPathInsideDir(singlePath, absHome)) return null;
  const rel = path.relative(absHome, singlePath).replace(/\\/g, '/');
  const segs = rel.split('/');
  if (!rel || !/^[A-Za-z0-9._/@+-]+$/.test(rel) || rel.startsWith('/') || rel.startsWith('-') || segs.includes('..') || segs.includes('.')) {
    return null;
  }
  const otherPaths = verifiedItems
    .filter((o) => o !== item && o.backupId === item.backupId)
    .flatMap((o) => o.targetPaths || [])
    .map((p) => path.resolve(p).replace(/\\/g, '/'));
  const cmpRel = process.platform === 'win32' ? rel.toLowerCase() : rel;
  const collides = otherPaths.some((op) => {
    const cmpOp = process.platform === 'win32' ? op.toLowerCase() : op;
    return cmpOp === cmpRel || cmpOp.endsWith(`/${cmpRel}`);
  });
  if (collides) return null;
  if (item.afterSha256ByPath?.[singlePath] === '__ABSENT__') {
    const absPosix = singlePath.replace(/\\/g, '/');
    const absSegs = absPosix.split('/');
    if (!absPosix.startsWith('/') || absPosix.startsWith('-') || !/^[A-Za-z0-9._/@+-]+$/.test(absPosix) || absSegs.includes('..') || absSegs.includes('.')) {
      return null;
    }
    return absPosix;
  }
  return rel;
}

function finalizeFailedBatchItems(verifiedItems, selectiveRollbackSafe, homeDir) {
  const absHome = path.resolve(homeDir);
  const failedItems = [];
  for (const item of verifiedItems) {
    if (item.verification.verificationStatus !== POST_FIX_VERIFICATION_STATUS.VERIFICATION_FAILED) continue;
    if (item.backupId) {
      if (isManualRollbackOnlyItem(item)) {
        item.verification.restoreCommand = buildBackupRestoreCommand(item.backupId);
        item.verification.restoreScope = 'receipt-only';
      } else if (isInstallerNonRollbackItem(item)) {
        item.verification.restoreCommand = buildBackupRestoreCommand(item.backupId);
        item.verification.restoreScope = 'settings-only';
      } else {
        const sharedWithPassing = verifiedItems.some(
          (other) =>
            other !== item &&
            other.backupId === item.backupId &&
            other.verification?.verificationStatus !== POST_FIX_VERIFICATION_STATUS.VERIFICATION_FAILED
        );
        if (sharedWithPassing || !selectiveRollbackSafe) {
          const scopedSelector =
            sharedWithPassing && selectiveRollbackSafe
              ? computeSafeScopedRestoreSelector(item, verifiedItems, absHome)
              : null;
          if (scopedSelector) {
            item.verification.restoreCommand = buildBackupRestoreCommand(item.backupId, { targetSelector: scopedSelector });
            item.verification.restoreScope = 'target';
          } else {
            item.verification.restoreCommand = buildBackupRestoreCommand(item.backupId);
            item.verification.restoreScope = 'full-snapshot';
          }
        } else {
          item.verification.restoreScope = 'snapshot';
        }
      }
    }
    failedItems.push({
      key: item.key,
      kind: item.kind,
      ruleId: item.ruleId,
      title: redactDoctorText(item.title, { homeDir }),
      harness: item.harness,
      serverId: item.serverId,
      targetPath: item.targetPath ? redactDoctorHomePath(item.targetPath, { homeDir }) : null,
      backupId: item.backupId,
      restoreCommand: item.verification.restoreCommand,
      restoreScope: item.verification.restoreScope || null,
      verificationDetail: item.verification.verificationDetail,
      warning: formatPostFixVerificationWarning(item.verification),
    });
  }
  return failedItems;
}

/**
 * Run one consolidated, deduplicated post-fix verification pass across 1 or N applied Doctor fixes.
 * Single-item fixes (`[f]`) pass a 1-element array through the exact same code path.
 *
 * @param {Array<{ plan: Record<string, any>, result: Record<string, any> }>} appliedPairs
 * @param {{
 *   harnesses?: Array<Record<string, any>>,
 *   homeDir?: string,
 *   cwd?: string,
 *   invokingCwd?: string,
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   fsOps?: typeof import('node:fs'),
 *   offline?: boolean,
 *   configOffline?: boolean | { value: boolean, gen: number },
 *   allowWorkspaceMcp?: boolean,
 *   allowWorkspaceLsp?: boolean,
 *   beforeErrorKeys?: Set<string> | string[],
 *   runPostDiagnostics?: () => Promise<{ items?: any[] } | null> | { items?: any[] } | null,
 *   timeoutMs?: number,
 *   concurrency?: number,
 *   signal?: AbortSignal | null,
 *   appVersion?: string,
 *   spawnFn?: any,
 *   fetchFn?: typeof fetch,
 *   captureSubprocess?: any,
 *   probeLspServerLive?: typeof probeLspServerLive,
 *   probeMcpServersLive?: typeof probeMcpServersLive,
 *   probeHarnessAcceptance?: typeof probeHarnessAcceptance,
 *   skipLiveVerify?: boolean,
 * }} [opts]
 */
export async function verifyDoctorFixBatch(appliedPairs, opts = {}) {
  const list = Array.isArray(appliedPairs) ? appliedPairs : [];
  const homeDir = opts.homeDir || os.homedir();
  const appliedOnly = list.filter((entry) => entry?.result?.ok && entry?.result?.status === 'applied');
  const discoveredMcpTargets = discoverBatchMcpTargets(appliedOnly, {
    homeDir,
    cwd: opts.cwd,
    invokingCwd: opts.invokingCwd,
    env: opts.env,
  });
  const records = appliedOnly.map((entry) =>
    buildAppliedFixTargetRecord(entry.plan, entry.result, {
      homeDir,
      cwd: opts.cwd,
      invokingCwd: opts.invokingCwd,
      env: opts.env,
      fsOps: opts.fsOps,
      discoveredMcpTargets,
    })
  );

  if (records.length === 0) {
    return {
      ok: true,
      items: [],
      summary: {
        total: 0,
        verifiedLive: 0,
        verifiedStatic: 0,
        verificationFailed: 0,
        unchecked: 0,
        selectiveRollbackSafe: true,
        overlappingRollbackPaths: [],
        backupIds: [],
        failedBackupIds: [],
        failedItems: [],
        banner: '0 verified-live · 0 verified-static · 0 verification-failed',
      },
      harnessChecks: {},
    };
  }

  const staticResults = await Promise.all(
    records.map((rec) =>
      verifyDoctorFixPostApply(rec.plan, rec.result, {
        platform: opts.platform,
        fsOps: opts.fsOps,
        homeDir,
        cwd: opts.cwd,
        skipDiagnostics: true,
      })
    )
  );

  const probeTargets = collectBatchProbeTargets(records);
  const { harnessCheckMap, lspCheckMap, mcpCheckMap } = await executeBatchLiveProbes(probeTargets, opts, homeDir);
  const diagRun = await runBatchDiagnosticsOnce(records, opts);
  const beforeErrorSet = new Set(
    Array.isArray(opts.beforeErrorKeys)
      ? opts.beforeErrorKeys
      : opts.beforeErrorKeys instanceof Set
        ? [...opts.beforeErrorKeys]
        : []
  );
  const batchNewErrors = [];
  if (diagRun.ok) {
    for (const it of diagRun.items) {
      if (!it || it.severity !== 'error') continue;
      const key = typeof it.key === 'string' ? it.key : null;
      if (key && beforeErrorSet.has(key)) continue;
      const title = redactDoctorText(it.title || it.detail || it.kind || 'New Doctor error', { homeDir });
      const errPath =
        (typeof it.path === 'string' && it.path.trim()) ||
        (typeof it.configResult?.filePath === 'string' && it.configResult.filePath.trim()) ||
        (typeof it.mcp?.configPath === 'string' && it.mcp.configPath.trim()) ||
        (typeof it.lsp?.configPath === 'string' && it.lsp.configPath.trim()) ||
        null;
      if (!batchNewErrors.some((e) => e.key && e.key === key)) {
        batchNewErrors.push({ kind: String(it.kind || 'doctor'), key, title, path: errPath });
      }
    }
  }
  const { byRecord: attributedErrorsByRecord, unattributed: unattributedNewErrors } = attributeBatchNewErrors(
    records,
    batchNewErrors
  );

  const verifiedItems = [];
  let verifiedLive = 0;
  let verifiedStatic = 0;
  let verificationFailed = 0;
  let unchecked = 0;
  const allBackupIds = [];
  const failedBackupIds = [];

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const verification = evaluateBatchItemVerification(rec, staticResults[i], {
      diagRun,
      attributedNewErrors: attributedErrorsByRecord.get(i) || [],
      harnessCheckMap,
      lspCheckMap,
      mcpCheckMap,
      homeDir,
    });
    if (rec.backupId && !allBackupIds.includes(rec.backupId)) allBackupIds.push(rec.backupId);
    if (verification.verificationStatus === POST_FIX_VERIFICATION_STATUS.VERIFIED_LIVE) verifiedLive++;
    else if (verification.verificationStatus === POST_FIX_VERIFICATION_STATUS.VERIFIED_STATIC) verifiedStatic++;
    else if (verification.verificationStatus === POST_FIX_VERIFICATION_STATUS.VERIFICATION_FAILED) {
      verificationFailed++;
      if (rec.backupId && !failedBackupIds.includes(rec.backupId)) failedBackupIds.push(rec.backupId);
    } else {
      unchecked++;
    }
    verifiedItems.push({ ...rec, verification });
  }

  const { selectiveRollbackSafe, overlappingPaths } = analyzeBatchRollbackOverlap(verifiedItems);
  const failedItems = finalizeFailedBatchItems(verifiedItems, selectiveRollbackSafe, homeDir);
  const unattrSuffix =
    unattributedNewErrors.length > 0 ? ` · ${unattributedNewErrors.length} batch error(s)` : '';
  const banner = `${verifiedLive} verified-live · ${verifiedStatic} verified-static · ${verificationFailed} verification-failed${unchecked > 0 ? ` · ${unchecked} unchecked` : ''}${unattrSuffix}`;
  return {
    ok: verificationFailed === 0 && unattributedNewErrors.length === 0,
    items: verifiedItems,
    summary: {
      total: verifiedItems.length,
      verifiedLive,
      verifiedStatic,
      verificationFailed,
      unchecked,
      selectiveRollbackSafe,
      overlappingRollbackPaths: overlappingPaths.map((p) => redactDoctorHomePath(p, { homeDir })),
      backupIds: allBackupIds,
      failedBackupIds,
      failedItems,
      ...(unattributedNewErrors.length > 0 ? { unattributedNewErrors } : {}),
      banner,
    },
    harnessChecks: Object.fromEntries(harnessCheckMap.entries()),
  };
}

/**
 * Run consolidated post-batch verification for applied Doctor fixes, enrich each result with
 * `verification`, `verificationStatus`, `verificationDetail`, and failure warnings, and record
 * each applied fix into `activity.jsonl` (single-item and multi-item batches share this path).
 *
 * @param {Array<{ plan: Record<string, any>, result: Record<string, any>, startedAt?: number, durationMs?: number }>} appliedPairs
 * @param {Record<string, any>} [opts]
 */
export async function finalizeDoctorFixBatch(appliedPairs, opts = {}) {
  const pairs = Array.isArray(appliedPairs) ? appliedPairs : [];
  const batch = opts.skipPostVerify === true ? null : await verifyDoctorFixBatch(pairs, opts);
  const byResult = new Map();
  if (batch) {
    for (const item of batch.items) byResult.set(item.result, item.verification);
  }

  const enrichedResults = [];
  for (const pair of pairs) {
    const raw = pair.result;
    if (!raw || typeof raw !== 'object' || raw.status !== 'applied') {
      enrichedResults.push(raw);
      continue;
    }
    const verification = byResult.get(raw) || null;
    const warnings = Array.isArray(raw.warnings) ? [...raw.warnings] : [];
    if (verification && verification.checked && !verification.ok) {
      const warnText = formatPostFixVerificationWarning(verification);
      if (!warnings.includes(warnText)) warnings.push(warnText);
    }
    /** @type {Record<string, any>} */
    const enriched = {
      ...raw,
      ...(verification && verification.checked
        ? {
            verification,
            verificationStatus: verification.verificationStatus,
            verificationDetail: verification.verificationDetail,
          }
        : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
    if (opts.skipActivityLog !== true) {
      recordDoctorFixResultActivity(pair.plan, enriched, {
        configDir: opts.configDir,
        homeDir: opts.homeDir,
        source: opts.source === 'tui' ? 'tui' : 'cli',
        hmVersion: opts.hmVersion,
        beforeSha256: enriched.beforeSha256 ?? null,
        afterSha256: enriched.afterSha256 ?? null,
        durationMs: Number.isFinite(pair.durationMs)
          ? Math.max(0, Number(pair.durationMs))
          : Number.isFinite(pair.startedAt)
            ? Date.now() - Number(pair.startedAt)
            : 0,
        platform: opts.platform,
      });
    }
    enrichedResults.push(enriched);
  }
  return { results: enrichedResults, batch };
}

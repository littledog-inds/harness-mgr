// High-level live probe orchestrators and barrel exports for src/probes/.

import os from 'node:os';
import { redactSensitiveOutput } from '../redaction.js';
import { isRemoteTransport } from '../ecosystem/mcp.js';
import {
  DEFAULT_MCP_CONTEXT_ERROR_TOKENS,
  DEFAULT_MCP_CONTEXT_WARN_TOKENS,
  MAX_CONCURRENT_MCP_PROBES,
} from './constants.js';
import { collectLiveMcpTargets } from './mcp-targets.js';
import { probeStdioMcpServer } from './mcp-stdio.js';
import { mcpTimeoutSteps } from './mcp-timeout.js';
import { probeHttpMcpServer } from './mcp-http.js';
import { probeTier1AuthHealth } from './auth.js';

export { MAX_CLAUDE_JSON_READ_BYTES, MCP_PROTOCOL_VERSION } from './constants.js';
export { estimateMcpContextTokens, filterMcpTools, isNonWorkspaceCwd } from './shared.js';
export { buildSafeMcpChildEnv, expandExplicitEnvRefs } from './env.js';
export { createJsonRpcStreamParser } from './jsonrpc.js';
export { collectLiveMcpTargets } from './mcp-targets.js';
export { probeStdioMcpServer } from './mcp-stdio.js';
export { probeHttpMcpServer } from './mcp-http.js';
export { extractJwtExpiryMs, probeTier1AuthHealth } from './auth.js';

/**
 * Evaluate skip guards and dispatch a single MCP server target to the HTTP or stdio probe.
 *
 * @param {Record<string, any>} target
 * @param {{
 *   opts: Record<string, any>,
 *   homeDir: string | null,
 *   cwd: string | null,
 *   allowWorkspaceMcp: boolean,
 *   warnTokens: number,
 *   errorTokens: number,
 * }} ctx
 * @returns {Promise<Record<string, any>>}
 */
async function probeSingleMcpTarget(target, { opts, homeDir, cwd, allowWorkspaceMcp, warnTokens, errorTokens }) {
  const redactedCfg = target.configPath ? redactSensitiveOutput(target.configPath, homeDir) : null;
  const redactedProj = target.projectPath ? redactSensitiveOutput(target.projectPath, homeDir) : null;
  const baseSkip = {
    name: target.name,
    source: target.source,
    harnessId: target.harnessId,
    transport: target.transport,
    scope: target.scope,
    workspaceScoped: Boolean(target.workspaceScoped),
    projectPath: redactedProj,
    rawProjectPath: target.projectPath || null,
    configPath: redactedCfg,
    rawConfigPath: target.configPath || null,
    toolCount: null,
    contextTokens: null,
    contextCostLevel: 'none',
    latencyMs: 0,
    serverInfo: null,
    protocolVersion: null,
    status: 'skipped',
    severity: 'info',
    error: null,
  };

  if (target.disabled || target.enabled === false) {
    return {
      ...baseSkip,
      note:
        target.disabledReason === 'excluded'
          ? 'Server is excluded by harness MCP configuration'
          : 'Server is disabled in configuration',
      skippedReason: 'disabled',
    };
  }

  if (target.configUnreadableReason) {
    return {
      ...baseSkip,
      note: `Skipped because full MCP configuration could not be read (${target.configUnreadableReason})`,
      skippedReason: 'config-unreadable',
    };
  }

  if (target.unsupportedConfig) {
    return {
      ...baseSkip,
      note: 'Skipped because MCP configuration uses unsupported syntax',
      skippedReason: 'unsupported-config',
    };
  }

  if (target.workspaceScoped && !allowWorkspaceMcp) {
    opts.debugLog?.('live-probe:mcp-skipped-workspace', {
      name: target.name,
      harnessId: target.harnessId,
      scope: target.scope,
    });
    return {
      ...baseSkip,
      workspaceScoped: true,
      note: 'Skipped workspace/repo-scoped MCP server for safety. Re-run with --live --allow-workspace-mcp to opt in.',
      skippedReason: 'workspace-opt-in-required',
    };
  }

  if (target.notApproved) {
    return {
      ...baseSkip,
      note: 'Skipped project MCP server because it is not approved in harness configuration',
      skippedReason: 'not-approved',
    };
  }

  if (isRemoteTransport(target.transport)) {
    return await probeHttpMcpServer(target, {
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      appVersion: opts.appVersion,
      homeDir,
      env: opts.env,
      ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
      ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
      allowWorkspaceMcp,
      fetchFn: opts.fetchFn,
      warnTokens,
      errorTokens,
      debugLog: opts.debugLog,
    });
  }

  return await probeStdioMcpServer(target, {
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    appVersion: opts.appVersion,
    homeDir,
    cwd,
    env: opts.env,
    ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
    ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
    allowWorkspaceMcp,
    spawnFn: opts.spawnFn,
    warnTokens,
    errorTokens,
  });
}

/**
 * Aggregate raw MCP probe results into Doctor items, public server records, and summary counts.
 *
 * @param {Array<Record<string, any>>} results
 * @param {number} totalTargets
 * @param {{ warnTokens: number, errorTokens: number }} thresholds
 */
function summarizeMcpProbeResults(results, totalTargets, { warnTokens, errorTokens }) {
  /** @type {Array<Record<string, any>>} */
  const items = [];
  let probed = 0;
  let healthy = 0;
  let reachable = 0;
  let failed = 0;
  let timedOut = 0;
  let skipped = 0;
  let skippedWorkspace = 0;
  let highContextCount = 0;
  let totalTools = 0;
  let totalContextTokens = 0;

  for (const r of results) {
    if (!r) continue;
    // Stable per-server key including project identity so multi-project entries in ~/.claude.json never collide
    const serverKeyId = `${r.harnessId}:${r.name}:${r.configPath || ''}:${r.rawProjectPath || ''}`;

    if (r.status === 'skipped') {
      skipped++;
      if (r.skippedReason === 'workspace-opt-in-required') {
        skippedWorkspace++;
        items.push({
          key: `mcp-live-skipped:${serverKeyId}`,
          kind: 'mcp-live-skipped',
          severity: 'info',
          title: `Skipped workspace MCP server: ${r.name} (${r.source})`,
          subtitle: 'opt-in required',
          detail: `Workspace/repo-scoped MCP server "${r.name}" was skipped for safety. Re-run with \`hm doctor --live --allow-workspace-mcp\` to probe repository MCP servers.`,
          harness: r.harnessId,
          path: r.rawConfigPath || null,
          sizeBytes: 0,
          actions: [],
        });
      }
      continue;
    }

    if (r.status === 'aborted' || r.status === 'offline') {
      skipped++;
      continue;
    }

    probed++;
    if (r.status === 'ok') {
      healthy++;
      totalTools += Number(r.toolCount || 0);
      totalContextTokens += Number(r.contextTokens || 0);
      if (r.contextCostLevel === 'high' || r.contextCostLevel === 'elevated') {
        highContextCount++;
        const isHigh = r.contextCostLevel === 'high';
        const threshold = isHigh ? errorTokens : warnTokens;
        items.push({
          key: `mcp-context-cost:${serverKeyId}`,
          kind: 'mcp-context-cost',
          severity: isHigh ? 'error' : 'warn',
          title: `High MCP context cost: ${r.name} (${r.source})`,
          subtitle: `~${r.contextTokens} tokens (${r.toolCount} tools)`,
          detail: `MCP server "${r.name}" exposes ${r.toolCount} tool(s) consuming ~${r.contextTokens} estimated context tokens (exceeds ${threshold} token threshold). Disable unused tools or trim server scope to save context window.`,
          harness: r.harnessId,
          path: r.rawConfigPath || null,
          sizeBytes: 0,
          actions: [],
        });
      }
    } else if (r.status === 'reachable') {
      reachable++;
    } else if (r.status === 'timeout') {
      timedOut++;
      // Text, JSON and reports read the server error directly, independently of the finding.
      const error = r.error || 'MCP server did not respond within the live probe timeout';
      r.error = `${error}. ${mcpTimeoutSteps(r).join(' ')}`;
      items.push({
        key: `mcp-live-timeout:${serverKeyId}`,
        kind: 'mcp-live-timeout',
        severity: 'warn',
        title: `MCP handshake timed out: ${r.name} (${r.source})`,
        subtitle: `${r.latencyMs}ms timeout`,
        detail: r.error,
        transport: r.transport,
        packageRunner: r.packageRunner,
        latencyMs: r.latencyMs,
        workspaceScoped: r.workspaceScoped,
        harness: r.harnessId,
        path: r.rawConfigPath || null,
        sizeBytes: 0,
        actions: [],
      });
    } else {
      failed++;
      items.push({
        key: `mcp-live-error:${serverKeyId}`,
        kind: 'mcp-live-error',
        severity: 'error',
        title: `MCP live probe failed: ${r.name} (${r.source})`,
        subtitle: r.transport,
        detail: r.error || `MCP server "${r.name}" failed live JSON-RPC handshake.`,
        harness: r.harnessId,
        path: r.rawConfigPath || null,
        sizeBytes: 0,
        actions: [],
      });
    }
  }

  return {
    servers: results.filter(Boolean).map(({ rawConfigPath: _rawCfg, rawProjectPath: _rawProj, ...pub }) => pub),
    items,
    summary: {
      total: totalTargets,
      probed,
      healthy,
      reachable,
      failed,
      timedOut,
      skipped,
      skippedWorkspace,
      highContextCount,
      totalTools,
      totalContextTokens,
    },
  };
}

/**
 * Run opt-in live MCP server handshake and context-cost probes across discovered or supplied servers.
 * Enforces the workspace/repo-scoped MCP safety guard unless `allowWorkspaceMcp: true` is explicitly passed.
 *
 * @param {{
 *   servers?: Array<Record<string, any>> | null,
 *   ecosystem?: Record<string, any> | null,
 *   homeDir?: string | null,
 *   cwd?: string | null,
 *   appDataDir?: string | null,
 *   localAppDataDir?: string | null,
 *   env?: Record<string, string | undefined>,
 *   offline?: boolean,
 *   configOffline?: boolean | { value: boolean, gen: number },
 *   allowWorkspaceMcp?: boolean,
 *   timeoutMs?: number,
 *   signal?: AbortSignal | null,
 *   appVersion?: string,
 *   warnTokens?: number,
 *   errorTokens?: number,
 *   concurrency?: number,
 *   maxClaudeJsonBytes?: number,
 *   spawnFn?: typeof import('node:child_process').spawn,
 *   fetchFn?: typeof fetch,
 *   debugLog?: ((msg: string, details?: unknown) => void) | null,
 * }} [opts]
 */
export async function probeMcpServersLive(opts = {}) {
  const allowWorkspaceMcp = Boolean(opts.allowWorkspaceMcp);
  const homeDir =
    typeof opts.homeDir === 'string' && opts.homeDir.trim()
      ? opts.homeDir.trim()
      : opts.homeDir === null
        ? null
        : os.homedir();
  const cwd =
    typeof opts.cwd === 'string' && opts.cwd.trim()
      ? opts.cwd.trim()
      : opts.cwd === null
        ? null
        : process.cwd();
  const warnTokens = Number.isFinite(opts.warnTokens) ? Number(opts.warnTokens) : DEFAULT_MCP_CONTEXT_WARN_TOKENS;
  const errorTokens = Number.isFinite(opts.errorTokens) ? Number(opts.errorTokens) : DEFAULT_MCP_CONTEXT_ERROR_TOKENS;
  const maxConcurrency =
    Number.isInteger(opts.concurrency) && opts.concurrency > 0
      ? Math.min(opts.concurrency, 8)
      : MAX_CONCURRENT_MCP_PROBES;

  const targets = collectLiveMcpTargets({
    servers: opts.servers,
    ecosystem: opts.ecosystem,
    homeDir: opts.homeDir,
    cwd,
    appDataDir: opts.appDataDir,
    localAppDataDir: opts.localAppDataDir,
    env: opts.env,
    maxClaudeJsonBytes: opts.maxClaudeJsonBytes,
  });

  /** @type {Array<Record<string, any>>} */
  const results = Array.from({ length: targets.length });
  let nextIdx = 0;

  const worker = async () => {
    while (nextIdx < targets.length) {
      const idx = nextIdx++;
      results[idx] = await probeSingleMcpTarget(targets[idx], {
        opts,
        homeDir,
        cwd,
        allowWorkspaceMcp,
        warnTokens,
        errorTokens,
      });
    }
  };

  const workerCount = Math.min(maxConcurrency, Math.max(1, targets.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return summarizeMcpProbeResults(results, targets.length, { warnTokens, errorTokens });
}

/**
 * Unified opt-in live probe runner invoked by `hm doctor --live`.
 * Combines live MCP server handshake/context-cost probes with Tier-1 read-only auth health probes.
 *
 * @param {{
 *   harnesses?: Array<Record<string, any>>,
 *   ecosystem?: Record<string, any> | null,
 *   servers?: Array<Record<string, any>> | null,
 *   homeDir?: string | null,
 *   cwd?: string | null,
 *   appDataDir?: string | null,
 *   localAppDataDir?: string | null,
 *   xdgDataHome?: string | null,
 *   xdgConfigHome?: string | null,
 *   env?: Record<string, string | undefined>,
 *   offline?: boolean,
 *   configOffline?: boolean | { value: boolean, gen: number },
 *   allowWorkspaceMcp?: boolean,
 *   timeoutMs?: number,
 *   signal?: AbortSignal | null,
 *   appVersion?: string,
 *   warnTokens?: number,
 *   errorTokens?: number,
 *   nowMs?: number,
 *   expiringSoonMs?: number,
 *   runCliAuthProbes?: boolean,
 *   spawnFn?: typeof import('node:child_process').spawn,
 *   fetchFn?: typeof fetch,
 *   captureSubprocess?: typeof import('../subprocess.js').captureSubprocess,
 *   debugLog?: ((msg: string, details?: unknown) => void) | null,
 * }} [opts]
 */
export async function runDoctorLiveProbes(opts = {}) {
  const allowWorkspaceMcp = Boolean(opts.allowWorkspaceMcp);
  const [mcpRes, authRes] = await Promise.all([
    probeMcpServersLive({
      servers: opts.servers,
      ecosystem: opts.ecosystem,
      homeDir: opts.homeDir,
      cwd: opts.cwd,
      appDataDir: opts.appDataDir,
      localAppDataDir: opts.localAppDataDir,
      env: opts.env,
      ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
      ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
      allowWorkspaceMcp,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      appVersion: opts.appVersion,
      warnTokens: opts.warnTokens,
      errorTokens: opts.errorTokens,
      spawnFn: opts.spawnFn,
      fetchFn: opts.fetchFn,
      debugLog: opts.debugLog,
    }),
    probeTier1AuthHealth({
      harnesses: opts.harnesses,
      homeDir: opts.homeDir,
      cwd: opts.cwd,
      xdgDataHome: opts.xdgDataHome,
      xdgConfigHome: opts.xdgConfigHome,
      env: opts.env,
      ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
      ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
      nowMs: opts.nowMs,
      expiringSoonMs: opts.expiringSoonMs,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      runCliAuthProbes: opts.runCliAuthProbes,
      captureSubprocess: opts.captureSubprocess,
      debugLog: opts.debugLog,
    }),
  ]);

  const items = [...mcpRes.items, ...authRes.items];
  return {
    enabled: true,
    allowWorkspaceMcp,
    mcpServers: mcpRes.servers,
    auth: authRes.auth,
    items,
    summary: {
      mcp: mcpRes.summary,
      auth: authRes.summary,
      totalIssues: items.filter((it) => it.severity === 'error' || it.severity === 'warn').length,
    },
  };
}

// Live HTTP and legacy SSE MCP server handshake and tools/list probes.

import os from 'node:os';
import { redactSensitiveOutput } from '../redaction.js';
import { normalizeTransport } from '../ecosystem/mcp.js';
import { shouldBlockInsecureHttpCredentials } from '../probe-security.js';
import {
  CTRL_CHAR_RE,
  DEFAULT_LIVE_PROBE_TIMEOUT_MS,
  DEFAULT_MCP_CONTEXT_ERROR_TOKENS,
  DEFAULT_MCP_CONTEXT_WARN_TOKENS,
  MAX_STDIO_RESPONSE_BYTES,
  MAX_TOOLS_LIST_PAGES,
  MCP_PROTOCOL_VERSION,
  loadNetModule,
} from './constants.js';
import { formatOriginOnlyUrl } from './shared.js';
import { expandMcpServerPlaceholders } from './env.js';
import {
  appendBoundedToolsPage,
  buildHttpMcpHeadersWithMeta,
  buildHttpToolsOkResult,
  cancelResponseBody,
  classifyHttpAuthFailure,
  extractInitMetadata,
  readHttpJsonRpcResponse,
} from './mcp-sse.js';
import { runLegacySseHandshake } from './mcp-legacy-sse.js';

/**
 * Build the baseline result object for an HTTP/SSE MCP probe.
 *
 * @param {Record<string, any>} server
 * @param {string | null | undefined} homeDir
 * @returns {Record<string, any>}
 */
function buildHttpBaseRecord(server, homeDir) {
  return {
    name: String(server.name || 'unnamed'),
    source: String(server.source || server.harnessId || 'MCP'),
    harnessId: String(server.harnessId || 'unknown'),
    transport: normalizeTransport(server.transport || 'http'),
    scope: server.scope || (server.workspaceScoped ? 'workspace' : 'global'),
    workspaceScoped: Boolean(server.workspaceScoped),
    projectPath: server.projectPath ? redactSensitiveOutput(server.projectPath, homeDir) : null,
    rawProjectPath: server.projectPath || null,
    configPath: server.configPath ? redactSensitiveOutput(server.configPath, homeDir) : null,
    rawConfigPath: server.configPath || null,
    url: /** @type {string | null} */ (null),
    toolCount: /** @type {number | null} */ (null),
    contextTokens: /** @type {number | null} */ (null),
    contextCostLevel: 'none',
    toolsTruncated: false,
    latencyMs: 0,
    httpStatus: /** @type {number | null} */ (null),
    serverInfo: null,
    protocolVersion: null,
    status: 'error',
    severity: 'error',
    error: /** @type {string | null} */ (null),
    note: /** @type {string | null} */ (null),
    skippedReason: /** @type {string | null} */ (null),
  };
}

/**
 * Paginate `tools/list` over Streamable HTTP POST.
 *
 * @param {{ serverInfo: any, negotiatedProtocolVersion: string | null, initialHttpStatus: number | null, sessionId: string | null }} initMeta
 * @param {Record<string, any>} ctx
 * @returns {Promise<Record<string, any>>}
 */
async function runStreamableHttpToolsLoop(initMeta, ctx) {
  const effectiveProto = initMeta.negotiatedProtocolVersion || MCP_PROTOCOL_VERSION;
  /** @type {any[]} */
  const allTools = [];
  const seenCursors = new Set();
  let cursor = null;
  let reqId = 2;
  let pagesFetched = 0;
  let totalToolBytes = 0;
  let toolsTruncated = false;
  let lastHttpStatus = initMeta.initialHttpStatus;
  let customNote = null;

  while (pagesFetched < MAX_TOOLS_LIST_PAGES) {
    const remMs = ctx.timeoutMs - (Date.now() - ctx.startedAt);
    if (remMs <= 50) {
      if (pagesFetched > 0) {
        toolsTruncated = true;
        break;
      }
      return {
        ...ctx.baseRecord,
        httpStatus: lastHttpStatus,
        serverInfo: initMeta.serverInfo,
        protocolVersion: initMeta.negotiatedProtocolVersion,
        status: 'timeout',
        severity: 'warn',
        error: `Remote MCP handshake timed out after ${ctx.timeoutMs}ms`,
        latencyMs: Date.now() - ctx.startedAt,
      };
    }

    const { headers: toolsHeaders, hasConfiguredCredentials: toolsHasCreds } = ctx.buildHeadersMeta({
      sessionId: initMeta.sessionId,
      protocolVersion: effectiveProto,
    });
    const toolsRes = await ctx.fetchWithNetPolicy(
      ctx.rawUrl,
      {
        method: 'POST',
        headers: toolsHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: reqId, method: 'tools/list', params: cursor ? { cursor } : {} }),
        signal: ctx.signal || undefined,
      },
      { ...ctx.netOpts, timeoutMs: remMs, purpose: 'live MCP HTTP tools/list' }
    );
    lastHttpStatus = Number(toolsRes?.status ?? 0) || lastHttpStatus;
    if (lastHttpStatus >= 300 && lastHttpStatus < 400) {
      await cancelResponseBody(toolsRes);
      return {
        ...ctx.baseRecord,
        httpStatus: lastHttpStatus,
        serverInfo: initMeta.serverInfo,
        protocolVersion: initMeta.negotiatedProtocolVersion,
        status: 'error',
        severity: 'error',
        error: `Remote MCP tools/list redirected (HTTP ${lastHttpStatus}); redirects are blocked`,
        latencyMs: Date.now() - ctx.startedAt,
      };
    }
    if (lastHttpStatus === 401 || lastHttpStatus === 403) {
      await cancelResponseBody(toolsRes);
      return {
        ...ctx.baseRecord,
        httpStatus: lastHttpStatus,
        serverInfo: initMeta.serverInfo,
        protocolVersion: initMeta.negotiatedProtocolVersion,
        ...classifyHttpAuthFailure(toolsRes, lastHttpStatus, toolsHasCreds),
        latencyMs: Date.now() - ctx.startedAt,
      };
    }
    if (!toolsRes?.ok) {
      await cancelResponseBody(toolsRes);
      return {
        ...ctx.baseRecord,
        httpStatus: lastHttpStatus,
        serverInfo: initMeta.serverInfo,
        protocolVersion: initMeta.negotiatedProtocolVersion,
        status: 'error',
        severity: 'error',
        error: `Remote MCP tools/list returned HTTP ${lastHttpStatus ?? 'error'}`,
        latencyMs: Date.now() - ctx.startedAt,
      };
    }

    const parsedTools = await readHttpJsonRpcResponse(toolsRes, {
      expectedId: reqId,
      maxBytes: Math.max(1024, MAX_STDIO_RESPONSE_BYTES - totalToolBytes),
    });
    if (!parsedTools.ok || !parsedTools.message) {
      return {
        ...ctx.baseRecord,
        httpStatus: lastHttpStatus,
        serverInfo: initMeta.serverInfo,
        protocolVersion: initMeta.negotiatedProtocolVersion,
        status: 'error',
        severity: 'error',
        error: parsedTools.error || 'Invalid tools/list response from HTTP MCP server',
        latencyMs: Date.now() - ctx.startedAt,
      };
    }
    if (parsedTools.message.error) {
      if (parsedTools.message.error.code === -32601 && pagesFetched === 0) {
        customNote = 'Server does not implement tools/list';
        break;
      }
      const code = typeof parsedTools.message.error?.code === 'number' ? parsedTools.message.error.code : 'unknown';
      return {
        ...ctx.baseRecord,
        httpStatus: lastHttpStatus,
        serverInfo: initMeta.serverInfo,
        protocolVersion: initMeta.negotiatedProtocolVersion,
        status: 'error',
        severity: 'error',
        error: `tools/list failed (JSON-RPC error ${code})`,
        latencyMs: Date.now() - ctx.startedAt,
      };
    }
    if (!parsedTools.message.result || typeof parsedTools.message.result !== 'object' || !Array.isArray(parsedTools.message.result.tools)) {
      return {
        ...ctx.baseRecord,
        httpStatus: lastHttpStatus,
        serverInfo: initMeta.serverInfo,
        protocolVersion: initMeta.negotiatedProtocolVersion,
        status: 'error',
        severity: 'error',
        error: 'Invalid tools/list response (missing tools array)',
        latencyMs: Date.now() - ctx.startedAt,
      };
    }

    pagesFetched++;
    const appended = appendBoundedToolsPage(allTools, parsedTools.message.result.tools, totalToolBytes);
    totalToolBytes = appended.totalToolBytes;
    if (appended.truncated) {
      toolsTruncated = true;
      break;
    }

    const nextCursor =
      typeof parsedTools.message.result.nextCursor === 'string' && parsedTools.message.result.nextCursor.length > 0
        ? parsedTools.message.result.nextCursor
        : null;
    if (!nextCursor) break;
    if (pagesFetched >= MAX_TOOLS_LIST_PAGES || seenCursors.has(nextCursor)) {
      toolsTruncated = true;
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
    reqId++;
  }

  return buildHttpToolsOkResult(
    allTools,
    {
      httpStatus: lastHttpStatus,
      serverInfo: initMeta.serverInfo,
      protocolVersion: initMeta.negotiatedProtocolVersion,
      toolsTruncated,
      customNote,
    },
    ctx
  );
}

/**
 * Execute the Streamable HTTP POST `initialize` -> `notifications/initialized` -> `tools/list` flow.
 *
 * @param {Record<string, any>} initPayload
 * @param {Record<string, any>} ctx
 * @returns {Promise<Record<string, any>>}
 */
async function runStreamableHttpHandshake(initPayload, ctx) {
  const { headers: initHeaders, hasConfiguredCredentials: initHasCreds } = ctx.buildHeadersMeta();
  const initRes = await ctx.fetchWithNetPolicy(
    ctx.rawUrl,
    { method: 'POST', headers: initHeaders, body: JSON.stringify(initPayload), signal: ctx.signal || undefined },
    { ...ctx.netOpts, timeoutMs: ctx.remainingTimeoutMs(), purpose: 'live MCP HTTP initialize' }
  );

  const httpStatus = Number(initRes?.status ?? 0) || null;
  if (httpStatus && httpStatus >= 300 && httpStatus < 400) {
    await cancelResponseBody(initRes);
    return {
      ...ctx.baseRecord,
      httpStatus,
      status: 'error',
      severity: 'error',
      error: `Remote MCP endpoint redirected (HTTP ${httpStatus}); redirects are blocked to keep credentials on-origin`,
      latencyMs: Date.now() - ctx.startedAt,
    };
  }
  if (httpStatus === 401 || httpStatus === 403) {
    await cancelResponseBody(initRes);
    return {
      ...ctx.baseRecord,
      httpStatus,
      ...classifyHttpAuthFailure(initRes, httpStatus, initHasCreds),
      latencyMs: Date.now() - ctx.startedAt,
    };
  }
  if (httpStatus === 405 || (ctx.baseRecord.transport === 'sse' && httpStatus === 404)) {
    await cancelResponseBody(initRes);
    return {
      ...ctx.baseRecord,
      httpStatus,
      status: 'reachable',
      severity: 'info',
      error: null,
      note: `Endpoint returned HTTP ${httpStatus} on POST (streamable HTTP handshake unsupported; legacy GET SSE not probed)`,
      latencyMs: Date.now() - ctx.startedAt,
    };
  }
  if (!initRes?.ok) {
    await cancelResponseBody(initRes);
    return {
      ...ctx.baseRecord,
      httpStatus,
      status: 'error',
      severity: 'error',
      error: `Remote MCP initialize returned HTTP ${httpStatus ?? 'error'}`,
      latencyMs: Date.now() - ctx.startedAt,
    };
  }

  const rawSessionId = initRes.headers?.get?.('mcp-session-id') || null;
  const sessionId =
    typeof rawSessionId === 'string' && rawSessionId.trim() && !CTRL_CHAR_RE.test(rawSessionId)
      ? rawSessionId.trim()
      : null;
  ctx.state.sessionId = sessionId;

  const parsedInit = await readHttpJsonRpcResponse(initRes, { expectedId: 1, maxBytes: MAX_STDIO_RESPONSE_BYTES });
  if (!parsedInit.ok || !parsedInit.message) {
    return {
      ...ctx.baseRecord,
      httpStatus,
      status: 'error',
      severity: 'error',
      error: parsedInit.error || 'Invalid initialize response from HTTP MCP server',
      latencyMs: Date.now() - ctx.startedAt,
    };
  }
  if (parsedInit.message.error) {
    const code = typeof parsedInit.message.error?.code === 'number' ? parsedInit.message.error.code : 'unknown';
    return {
      ...ctx.baseRecord,
      httpStatus,
      status: 'error',
      severity: 'error',
      error: `initialize failed (JSON-RPC error ${code})`,
      latencyMs: Date.now() - ctx.startedAt,
    };
  }
  if (!parsedInit.message.result || typeof parsedInit.message.result !== 'object' || Array.isArray(parsedInit.message.result)) {
    return {
      ...ctx.baseRecord,
      httpStatus,
      status: 'error',
      severity: 'error',
      error: 'Invalid initialize response (missing result object)',
      latencyMs: Date.now() - ctx.startedAt,
    };
  }

  const { serverInfo, negotiatedProtocolVersion } = extractInitMetadata(parsedInit.message.result, ctx.homeDir);
  ctx.state.negotiatedProtocolVersion = negotiatedProtocolVersion;
  const effectiveProto = negotiatedProtocolVersion || MCP_PROTOCOL_VERSION;

  try {
    const notifRes = await ctx.fetchWithNetPolicy(
      ctx.rawUrl,
      {
        method: 'POST',
        headers: ctx.buildHeadersMeta({ sessionId, protocolVersion: effectiveProto }).headers,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        signal: ctx.signal || undefined,
      },
      { ...ctx.netOpts, timeoutMs: Math.min(ctx.remainingTimeoutMs(), 2000), purpose: 'live MCP HTTP initialized' }
    );
    await cancelResponseBody(notifRes);
  } catch {
    // Non-fatal for servers that do not acknowledge initialized notifications
  }

  return await runStreamableHttpToolsLoop(
    { serverInfo, negotiatedProtocolVersion, initialHttpStatus: httpStatus, sessionId },
    ctx
  );
}

/**
 * Perform a bounded live HTTP/SSE MCP handshake using `fetchWithNetPolicy`.
 * Blocks redirects (`maxRedirects: 0`) so credentials/sessions never leave the configured origin,
 * enforces streaming byte limits, sends `MCP-Protocol-Version`, supports legacy `sse` GET/event-stream
 * handshakes, follows `tools/list` pagination, applies tool filters, cancels all unused bodies,
 * best-effort terminates stateful sessions, and publishes origin-only URLs.
 *
 * @param {Record<string, any>} server
 * @param {{
 *   timeoutMs?: number,
 *   signal?: AbortSignal | null,
 *   appVersion?: string,
 *   homeDir?: string | null,
 *   env?: Record<string, string | undefined>,
 *   offline?: boolean,
 *   configOffline?: boolean | { value: boolean, gen: number },
 *   allowWorkspaceMcp?: boolean,
 *   fetchFn?: typeof fetch,
 *   warnTokens?: number,
 *   errorTokens?: number,
 *   debugLog?: ((msg: string, details?: unknown) => void) | null,
 * }} [opts]
 * @returns {Promise<Record<string, any>>}
 * @feature network
 * @boundary Performs opt-in HTTP/SSE JSON-RPC MCP initialize and tools/list probes with timeout enforcement and redacted error reporting.
 */
export async function probeHttpMcpServer(server, opts = {}) {
  const startedAt = Date.now();
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env || process.env;
  const { fetchWithNetPolicy, isOfflineError, resolveNetworkTimeoutMs } = await loadNetModule();
  const timeoutMs = resolveNetworkTimeoutMs({
    timeoutMs: opts.timeoutMs,
    defaultMs: DEFAULT_LIVE_PROBE_TIMEOUT_MS,
    env,
  });
  const warnTokens = Number.isFinite(opts.warnTokens) ? Number(opts.warnTokens) : DEFAULT_MCP_CONTEXT_WARN_TOKENS;
  const errorTokens = Number.isFinite(opts.errorTokens) ? Number(opts.errorTokens) : DEFAULT_MCP_CONTEXT_ERROR_TOKENS;
  const appVersion = typeof opts.appVersion === 'string' && opts.appVersion.trim() ? opts.appVersion.trim() : '0.0.0';
  const prelimBaseRecord = buildHttpBaseRecord(server, homeDir);

  if (opts.signal?.aborted) {
    return { ...prelimBaseRecord, status: 'aborted', severity: 'info', error: 'Probe aborted', latencyMs: Date.now() - startedAt };
  }

  if (server.workspaceScoped && opts.allowWorkspaceMcp === false) {
    return {
      ...prelimBaseRecord,
      workspaceScoped: true,
      status: 'skipped',
      severity: 'info',
      error: null,
      note: 'Skipped workspace/repo-scoped MCP server for safety. Re-run with --live --allow-workspace-mcp to opt in.',
      skippedReason: 'workspace-opt-in-required',
      latencyMs: Date.now() - startedAt,
    };
  }

  // Single-pass expansion covering url, headers, command, args, env (never runs on skipped workspace configs).
  const effectiveServer = expandMcpServerPlaceholders(server, env);
  const rawUrl = typeof effectiveServer.url === 'string' ? effectiveServer.url.trim() : '';
  const originUrl = formatOriginOnlyUrl(rawUrl);
  /** @type {Record<string, any>} */
  const baseRecord = { ...prelimBaseRecord, url: originUrl };

  if (!rawUrl) {
    return { ...baseRecord, status: 'error', severity: 'error', error: 'Missing remote MCP URL', latencyMs: Date.now() - startedAt };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return { ...baseRecord, status: 'error', severity: 'error', error: 'Invalid remote MCP URL', latencyMs: Date.now() - startedAt };
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return { ...baseRecord, status: 'skipped', severity: 'info', error: null, note: `Unsupported live probe transport protocol (${parsedUrl.protocol})`, skippedReason: 'unsupported-protocol', latencyMs: Date.now() - startedAt };
  }
  opts.debugLog?.('live-probe:mcp-http', { name: baseRecord.name, origin: originUrl });

  const netOpts = {
    timeoutMs,
    env,
    maxRedirects: 0,
    maxBytes: MAX_STDIO_RESPONSE_BYTES,
    debugLog: () => {},
    ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
    ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
    ...(typeof opts.fetchFn === 'function' ? { fetchFn: opts.fetchFn } : {}),
  };

  const urlHasUserinfo = Boolean(parsedUrl.username || parsedUrl.password);
  const buildHeadersMeta = (extra = {}) => {
    const res = buildHttpMcpHeadersWithMeta(effectiveServer.headers, {
      baseEnv: env,
      envHttpHeaders: effectiveServer.envHttpHeaders,
      bearerTokenEnvVar: effectiveServer.bearerTokenEnvVar,
      skipEnvExpansion: true,
      ...extra,
    });
    return { headers: res.headers, hasConfiguredCredentials: res.hasConfiguredCredentials || urlHasUserinfo };
  };

  if (shouldBlockInsecureHttpCredentials(parsedUrl, buildHeadersMeta().hasConfiguredCredentials, opts)) {
    return { ...baseRecord, status: 'skipped', severity: 'warn', error: null, note: 'Refused to send configured credentials over non-loopback plain HTTP. Use https:// instead.', skippedReason: 'insecure-http-credentials', latencyMs: Date.now() - startedAt };
  }

  const state = {
    sessionId: /** @type {string | null} */ (null),
    negotiatedProtocolVersion: /** @type {string | null} */ (null),
    sseChannel: /** @type {any} */ (null),
    sseAbortController: /** @type {AbortController | null} */ (null),
    onExternalAbortForSse: /** @type {(() => void) | null} */ (null),
  };

  const ctx = {
    rawUrl,
    parsedUrl,
    baseRecord,
    effectiveServer,
    homeDir,
    startedAt,
    timeoutMs,
    warnTokens,
    errorTokens,
    signal: opts.signal || null,
    netOpts,
    fetchWithNetPolicy,
    buildHeadersMeta,
    remainingTimeoutMs: () => Math.max(100, timeoutMs - (Date.now() - startedAt)),
    state,
  };

  try {
    const initPayload = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'harness-mgr', version: appVersion },
      },
    };

    if (baseRecord.transport === 'sse') {
      const sseOutcome = await runLegacySseHandshake(initPayload, ctx);
      if (!sseOutcome.fallthrough) return sseOutcome.result;
    }

    return await runStreamableHttpHandshake(initPayload, ctx);
  } catch (err) {
    if (opts.signal?.aborted) {
      return { ...baseRecord, status: 'aborted', severity: 'info', error: 'Probe aborted', latencyMs: Date.now() - startedAt };
    }
    if (isOfflineError(err)) {
      return {
        ...baseRecord,
        status: 'skipped',
        severity: 'info',
        offline: true,
        skippedReason: 'offline-mode',
        note: 'Skipped HTTP MCP probe (offline mode enabled)',
        error: null,
        latencyMs: Date.now() - startedAt,
      };
    }
    const isTimeout = err?.name === 'AbortError' || /timed?\s*out/i.test(String(err?.message || ''));
    const isRedirect = /redirect/i.test(String(err?.message || ''));
    const errCode = typeof err?.code === 'string' && err.code ? ` (${err.code})` : '';
    return {
      ...baseRecord,
      status: isTimeout ? 'timeout' : 'error',
      severity: isTimeout ? 'warn' : 'error',
      error: isTimeout
        ? `Remote MCP handshake timed out after ${timeoutMs}ms`
        : isRedirect
          ? 'Remote MCP endpoint attempted redirect; redirects are blocked to keep credentials on-origin'
          : `Remote MCP connection failed${errCode}`,
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    if (opts.signal && state.onExternalAbortForSse) {
      try {
        opts.signal.removeEventListener?.('abort', state.onExternalAbortForSse);
      } catch {
        // Ignore AbortSignal cleanup errors
      }
    }
    if (state.sseAbortController) {
      try {
        state.sseAbortController.abort();
      } catch {
        // Ignore SSE AbortController cleanup errors
      }
    }
    if (state.sseChannel) {
      await state.sseChannel.close().catch(() => {});
    }
    if (state.sessionId && !opts.signal?.aborted) {
      try {
        const delRes = await fetchWithNetPolicy(
          rawUrl,
          {
            method: 'DELETE',
            headers: buildHeadersMeta({
              sessionId: state.sessionId,
              protocolVersion: state.negotiatedProtocolVersion || MCP_PROTOCOL_VERSION,
            }).headers,
            signal: opts.signal || undefined,
          },
          { ...netOpts, timeoutMs: 500, purpose: 'live MCP HTTP session close' }
        );
        await cancelResponseBody(delRes);
      } catch {
        // Ignore session teardown errors
      }
    }
  }
}

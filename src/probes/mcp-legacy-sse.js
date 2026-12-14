// Legacy MCP HTTP+SSE (GET text/event-stream + POST message endpoint) handshake probe.

import {
  MAX_STDIO_RESPONSE_BYTES,
  MAX_TOOLS_LIST_PAGES,
  MCP_PROTOCOL_VERSION,
} from './constants.js';
import {
  appendBoundedToolsPage,
  buildHttpToolsOkResult,
  cancelResponseBody,
  classifyHttpAuthFailure,
  createLegacySseChannel,
  extractInitMetadata,
  readHttpJsonRpcResponse,
} from './mcp-sse.js';

/**
 * Send a single JSON-RPC POST over a legacy MCP HTTP+SSE message endpoint and await the matched response.
 *
 * @param {URL} endpointUrl
 * @param {Record<string, any>} payload
 * @param {number | null} expectedId
 * @param {Record<string, any>} extraHeaders
 * @param {Record<string, any>} ctx
 */
async function sendLegacySseRpc(endpointUrl, payload, expectedId, extraHeaders, ctx) {
  const { headers: postHeaders, hasConfiguredCredentials: postCreds } = ctx.buildHeadersMeta(extraHeaders);
  const postRes = await ctx.fetchWithNetPolicy(
    endpointUrl.href,
    {
      method: 'POST',
      headers: postHeaders,
      body: JSON.stringify(payload),
      signal: ctx.signal || undefined,
    },
    { ...ctx.netOpts, timeoutMs: ctx.remainingTimeoutMs(), purpose: 'live MCP SSE JSON-RPC' }
  );
  const postStatus = Number(postRes?.status ?? 0) || null;
  if (postStatus && postStatus >= 300 && postStatus < 400) {
    await cancelResponseBody(postRes);
    return {
      ok: false,
      earlyReturn: {
        ...ctx.baseRecord,
        httpStatus: postStatus,
        status: 'error',
        severity: 'error',
        error: `Legacy SSE message endpoint redirected (HTTP ${postStatus}); redirects are blocked`,
        latencyMs: Date.now() - ctx.startedAt,
      },
    };
  }
  if (postStatus === 401 || postStatus === 403) {
    await cancelResponseBody(postRes);
    return {
      ok: false,
      earlyReturn: {
        ...ctx.baseRecord,
        httpStatus: postStatus,
        ...classifyHttpAuthFailure(postRes, postStatus, postCreds),
        latencyMs: Date.now() - ctx.startedAt,
      },
    };
  }
  if (postStatus === 404 || postStatus === 405) {
    await cancelResponseBody(postRes);
    return {
      ok: false,
      earlyReturn: {
        ...ctx.baseRecord,
        httpStatus: postStatus,
        status: 'reachable',
        severity: 'info',
        error: null,
        note: `Legacy SSE event-stream opened; message POST endpoint returned HTTP ${postStatus} (not probed)`,
        latencyMs: Date.now() - ctx.startedAt,
      },
    };
  }
  if (!postRes?.ok) {
    await cancelResponseBody(postRes);
    return {
      ok: false,
      earlyReturn: {
        ...ctx.baseRecord,
        httpStatus: postStatus,
        status: 'error',
        severity: 'error',
        error: `Legacy SSE message POST returned HTTP ${postStatus ?? 'error'}`,
        latencyMs: Date.now() - ctx.startedAt,
      },
    };
  }
  if (expectedId === null) {
    await cancelResponseBody(postRes);
    return { ok: true, httpStatus: postStatus, message: null };
  }
  // Hybrid servers may return the JSON-RPC response directly on POST 200; standard SSE returns 202 and sends on GET stream.
  const postCt = String(postRes?.headers?.get?.('content-type') || '').toLowerCase();
  if (postStatus === 200 && (postCt.includes('application/json') || postCt.includes('text/event-stream'))) {
    const direct = await readHttpJsonRpcResponse(postRes, { expectedId, maxBytes: MAX_STDIO_RESPONSE_BYTES });
    if (direct.ok && direct.message) {
      return { ok: true, httpStatus: postStatus, message: direct.message };
    }
  } else {
    await cancelResponseBody(postRes);
  }
  const sseMsg = await ctx.sseChannel.waitForRpcId(expectedId, ctx.remainingTimeoutMs());
  if (!sseMsg.ok || !sseMsg.value) {
    return {
      ok: false,
      earlyReturn: {
        ...ctx.baseRecord,
        httpStatus: postStatus || ctx.sseStatus,
        status: 'error',
        severity: 'error',
        error: sseMsg.error || 'SSE stream did not return a matching JSON-RPC response',
        latencyMs: Date.now() - ctx.startedAt,
      },
    };
  }
  return { ok: true, httpStatus: postStatus || ctx.sseStatus, message: sseMsg.value };
}

/**
 * Paginate `tools/list` over an established legacy SSE channel.
 *
 * @param {URL} endpointUrl
 * @param {{ serverInfo: any, negotiatedProtocolVersion: string | null, initialHttpStatus: number | null }} initMeta
 * @param {Record<string, any>} ctx
 * @returns {Promise<Record<string, any>>}
 */
async function runLegacySseToolsLoop(endpointUrl, initMeta, ctx) {
  const effectiveProto = initMeta.negotiatedProtocolVersion || MCP_PROTOCOL_VERSION;
  /** @type {any[]} */
  const sseTools = [];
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
    const toolsStep = await sendLegacySseRpc(
      endpointUrl,
      { jsonrpc: '2.0', id: reqId, method: 'tools/list', params: cursor ? { cursor } : {} },
      reqId,
      { protocolVersion: effectiveProto },
      ctx
    );
    if (!toolsStep.ok) {
      return {
        ...toolsStep.earlyReturn,
        serverInfo: initMeta.serverInfo,
        protocolVersion: initMeta.negotiatedProtocolVersion,
      };
    }
    lastHttpStatus = toolsStep.httpStatus || lastHttpStatus;
    if (toolsStep.message?.error) {
      if (toolsStep.message.error.code === -32601 && pagesFetched === 0) {
        customNote = 'Server does not implement tools/list';
        break;
      }
      const code = typeof toolsStep.message.error?.code === 'number' ? toolsStep.message.error.code : 'unknown';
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
    if (!toolsStep.message?.result || typeof toolsStep.message.result !== 'object' || !Array.isArray(toolsStep.message.result.tools)) {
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
    const appended = appendBoundedToolsPage(sseTools, toolsStep.message.result.tools, totalToolBytes);
    totalToolBytes = appended.totalToolBytes;
    if (appended.truncated) {
      toolsTruncated = true;
      break;
    }
    const nextCursor =
      typeof toolsStep.message.result.nextCursor === 'string' && toolsStep.message.result.nextCursor.length > 0
        ? toolsStep.message.result.nextCursor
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
    sseTools,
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
 * Attempt legacy SSE GET `Accept: text/event-stream` handshake.
 * Returns `{ fallthrough: true }` when GET returns 405 so caller falls back to Streamable HTTP POST.
 *
 * @param {Record<string, any>} initPayload
 * @param {Record<string, any>} ctx
 * @returns {Promise<{ fallthrough: boolean, result?: Record<string, any> }>}
 */
export async function runLegacySseHandshake(initPayload, ctx) {
  const sseAbortController = new AbortController();
  ctx.state.sseAbortController = sseAbortController;
  if (ctx.signal) {
    ctx.state.onExternalAbortForSse = () => sseAbortController.abort();
    if (ctx.signal.aborted) sseAbortController.abort();
    else ctx.signal.addEventListener?.('abort', ctx.state.onExternalAbortForSse, { once: true });
  }
  const { headers: sseGetHeaders, hasConfiguredCredentials: sseHasCreds } = ctx.buildHeadersMeta({ isSseGet: true });
  const sseRes = await ctx.fetchWithNetPolicy(
    ctx.rawUrl,
    { method: 'GET', headers: sseGetHeaders, signal: sseAbortController.signal },
    { ...ctx.netOpts, timeoutMs: ctx.remainingTimeoutMs(), purpose: 'live MCP SSE probe' }
  );
  const sseStatus = Number(sseRes?.status ?? 0) || null;
  if (sseStatus && sseStatus >= 300 && sseStatus < 400) {
    await cancelResponseBody(sseRes);
    return {
      fallthrough: false,
      result: {
        ...ctx.baseRecord,
        httpStatus: sseStatus,
        status: 'error',
        severity: 'error',
        error: `Remote MCP SSE endpoint redirected (HTTP ${sseStatus}); redirects are blocked to keep credentials on-origin`,
        latencyMs: Date.now() - ctx.startedAt,
      },
    };
  }
  if (sseStatus === 401 || sseStatus === 403) {
    await cancelResponseBody(sseRes);
    return {
      fallthrough: false,
      result: {
        ...ctx.baseRecord,
        httpStatus: sseStatus,
        ...classifyHttpAuthFailure(sseRes, sseStatus, sseHasCreds),
        latencyMs: Date.now() - ctx.startedAt,
      },
    };
  }
  if (sseStatus === 405) {
    await cancelResponseBody(sseRes);
    return { fallthrough: true };
  }
  if (!sseRes?.ok) {
    await cancelResponseBody(sseRes);
    return {
      fallthrough: false,
      result: {
        ...ctx.baseRecord,
        httpStatus: sseStatus,
        status: 'error',
        severity: 'error',
        error: `Remote MCP SSE endpoint returned HTTP ${sseStatus ?? 'error'}`,
        latencyMs: Date.now() - ctx.startedAt,
      },
    };
  }
  const sseCt = String(sseRes?.headers?.get?.('content-type') || '').toLowerCase();
  if (!sseCt.includes('text/event-stream')) {
    await cancelResponseBody(sseRes);
    return {
      fallthrough: false,
      result: {
        ...ctx.baseRecord,
        httpStatus: sseStatus,
        status: 'reachable',
        severity: 'info',
        error: null,
        note: `Legacy SSE endpoint returned HTTP ${sseStatus} (non-event-stream; handshake not probed)`,
        latencyMs: Date.now() - ctx.startedAt,
      },
    };
  }

  const sseChannel = createLegacySseChannel(sseRes, MAX_STDIO_RESPONSE_BYTES);
  ctx.state.sseChannel = sseChannel;
  const epWait = await sseChannel.waitForEndpoint(Math.min(ctx.remainingTimeoutMs(), 1500));
  if (!epWait.ok || !epWait.value) {
    return {
      fallthrough: false,
      result: {
        ...ctx.baseRecord,
        httpStatus: sseStatus,
        status: 'reachable',
        severity: 'info',
        error: null,
        note: 'Legacy SSE endpoint is reachable (text/event-stream opened; no endpoint event received)',
        latencyMs: Date.now() - ctx.startedAt,
      },
    };
  }

  let endpointUrl;
  try {
    endpointUrl = new URL(epWait.value, ctx.parsedUrl);
  } catch {
    return {
      fallthrough: false,
      result: {
        ...ctx.baseRecord,
        httpStatus: sseStatus,
        status: 'error',
        severity: 'error',
        error: 'Legacy SSE server returned an invalid endpoint URI',
        latencyMs: Date.now() - ctx.startedAt,
      },
    };
  }
  if (endpointUrl.origin !== ctx.parsedUrl.origin) {
    return {
      fallthrough: false,
      result: {
        ...ctx.baseRecord,
        httpStatus: sseStatus,
        status: 'error',
        severity: 'error',
        error: 'Legacy SSE endpoint redirected to a different origin; cross-origin endpoints are blocked',
        latencyMs: Date.now() - ctx.startedAt,
      },
    };
  }

  const sseCtx = { ...ctx, sseChannel, sseStatus };
  const sseInit = await sendLegacySseRpc(endpointUrl, initPayload, 1, {}, sseCtx);
  if (!sseInit.ok) return { fallthrough: false, result: sseInit.earlyReturn };
  if (sseInit.message?.error) {
    const code = typeof sseInit.message.error?.code === 'number' ? sseInit.message.error.code : 'unknown';
    return {
      fallthrough: false,
      result: {
        ...ctx.baseRecord,
        httpStatus: sseInit.httpStatus,
        status: 'error',
        severity: 'error',
        error: `initialize failed (JSON-RPC error ${code})`,
        latencyMs: Date.now() - ctx.startedAt,
      },
    };
  }
  if (!sseInit.message?.result || typeof sseInit.message.result !== 'object' || Array.isArray(sseInit.message.result)) {
    return {
      fallthrough: false,
      result: {
        ...ctx.baseRecord,
        httpStatus: sseInit.httpStatus,
        status: 'error',
        severity: 'error',
        error: 'Invalid initialize response (missing result object)',
        latencyMs: Date.now() - ctx.startedAt,
      },
    };
  }

  const { serverInfo, negotiatedProtocolVersion } = extractInitMetadata(sseInit.message.result, ctx.homeDir);
  ctx.state.negotiatedProtocolVersion = negotiatedProtocolVersion;
  try {
    await sendLegacySseRpc(
      endpointUrl,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      null,
      { protocolVersion: negotiatedProtocolVersion || MCP_PROTOCOL_VERSION },
      sseCtx
    );
  } catch {
    // Non-fatal
  }

  return {
    fallthrough: false,
    result: await runLegacySseToolsLoop(
      endpointUrl,
      { serverInfo, negotiatedProtocolVersion, initialHttpStatus: sseInit.httpStatus },
      sseCtx
    ),
  };
}

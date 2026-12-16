// HTTP/SSE response parsing, header sanitization, auth failure classification, and legacy SSE channels.

import {
  CTRL_CHAR_RE,
  MAX_STDIO_RESPONSE_BYTES,
  SAFE_ENV_KEY_RE,
  SAFE_HTTP_HEADER_NAME_RE,
  SAFE_PROTOCOL_VERSION_RE,
} from './constants.js';
import { estimateMcpContextTokens, filterMcpTools, sanitizeIdentifier } from './shared.js';
import { expandExplicitEnvRefs } from './env.js';

/**
 * Safely cancel an unused HTTP Response body so underlying timers/sockets settle immediately.
 *
 * @param {any} res
 */
export async function cancelResponseBody(res) {
  try {
    if (res?.body && typeof res.body.cancel === 'function') {
      await res.body.cancel();
    }
  } catch {
    // Ignore cancellation errors on already-closed streams
  }
}

/**
 * Parse a complete buffered HTTP JSON or SSE body requiring strict `id === expectedId`.
 *
 * @param {string} bodyText
 * @param {boolean} isSse
 * @param {number} expectedId
 * @returns {{ ok: boolean, message: any, error: string | null }}
 */
export function parseFullHttpJsonRpcText(bodyText, isSse, expectedId) {
  if (isSse) {
    /** @type {string[]} */
    let dataLines = [];
    const checkEvent = () => {
      if (dataLines.length === 0) return null;
      const joined = dataLines.join('\n').trim();
      dataLines = [];
      if (!joined || joined === '[DONE]') return null;
      try {
        const parsed = JSON.parse(joined);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id === expectedId) {
          return parsed;
        }
      } catch {
        // Ignore non-JSON SSE event payloads
      }
      return null;
    };
    for (const rawLine of String(bodyText || '').split(/\r?\n/)) {
      if (rawLine === '') {
        const hit = checkEvent();
        if (hit) return { ok: true, message: hit, error: null };
        continue;
      }
      if (rawLine.startsWith('data:')) {
        const val = rawLine.slice(5);
        dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
      }
    }
    const lastHit = checkEvent();
    if (lastHit) return { ok: true, message: lastHit, error: null };
    return { ok: false, message: null, error: 'SSE response did not contain a matching JSON-RPC response' };
  }

  try {
    const parsed = JSON.parse(String(bodyText || ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, message: null, error: 'HTTP JSON-RPC response must be a JSON object' };
    }
    if (parsed.id !== expectedId) {
      return { ok: false, message: null, error: 'HTTP JSON-RPC response ID did not match request' };
    }
    return { ok: true, message: parsed, error: null };
  } catch {
    return { ok: false, message: null, error: 'Invalid JSON in HTTP MCP response' };
  }
}

/**
 * Read an HTTP `application/json` or `text/event-stream` JSON-RPC response incrementally
 * with a hard byte limit (`maxBytes`), strict `id === expectedId` matching, and early SSE
 * stream cancellation as soon as the matching event arrives (never waiting for EOF).
 *
 * @param {any} res
 * @param {{ expectedId: number, maxBytes: number }} opts
 * @returns {Promise<{ ok: boolean, message: any, error: string | null }>}
 */
export async function readHttpJsonRpcResponse(res, { expectedId, maxBytes }) {
  const ct = String(res?.headers?.get?.('content-type') || '').toLowerCase();
  const isSse = ct.includes('text/event-stream');

  if (!res?.body || typeof res.body.getReader !== 'function') {
    const rawText = typeof res?.text === 'function' ? await res.text() : '';
    if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
      return { ok: false, message: null, error: 'HTTP MCP response exceeded byte limit' };
    }
    return parseFullHttpJsonRpcText(rawText, isSse, expectedId);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf8');
  let totalBytes = 0;

  try {
    if (isSse) {
      let lineBuf = '';
      /** @type {string[]} */
      let eventDataLines = [];

      const flushEvent = () => {
        if (eventDataLines.length === 0) return null;
        const joined = eventDataLines.join('\n').trim();
        eventDataLines = [];
        if (!joined || joined === '[DONE]') return null;
        try {
          const parsed = JSON.parse(joined);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id === expectedId) {
            return parsed;
          }
        } catch {
          // Ignore non-JSON SSE event frames
        }
        return null;
      };

      const processLines = (textChunk) => {
        lineBuf += textChunk;
        while (true) {
          const nlIdx = lineBuf.indexOf('\n');
          if (nlIdx === -1) break;
          let line = lineBuf.slice(0, nlIdx);
          lineBuf = lineBuf.slice(nlIdx + 1);
          if (line.endsWith('\r')) line = line.slice(0, -1);

          if (line === '') {
            const matched = flushEvent();
            if (matched) return matched;
            continue;
          }
          if (line.startsWith(':')) continue;
          if (line.startsWith('data:')) {
            const val = line.slice(5);
            eventDataLines.push(val.startsWith(' ') ? val.slice(1) : val);
          }
        }
        return null;
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            return { ok: false, message: null, error: 'HTTP SSE response exceeded byte limit' };
          }
          const matched = processLines(decoder.decode(value, { stream: true }));
          if (matched) {
            await reader.cancel().catch(() => {});
            return { ok: true, message: matched, error: null };
          }
        }
      }
      const tail = decoder.decode();
      if (tail) {
        const matched = processLines(tail);
        if (matched) return { ok: true, message: matched, error: null };
      }
      if (lineBuf.startsWith('data:')) {
        const val = lineBuf.slice(5);
        eventDataLines.push(val.startsWith(' ') ? val.slice(1) : val);
      }
      const finalMatched = flushEvent();
      if (finalMatched) {
        return { ok: true, message: finalMatched, error: null };
      }
      return { ok: false, message: null, error: 'SSE response did not contain a matching JSON-RPC response' };
    }

    let text = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, message: null, error: 'HTTP MCP response exceeded byte limit' };
        }
        text += decoder.decode(value, { stream: true });
      }
    }
    text += decoder.decode();
    return parseFullHttpJsonRpcText(text, false, expectedId);
  } finally {
    try {
      reader.releaseLock?.();
    } catch {
      // Ignore reader lock release errors on closed streams
    }
  }
}

/**
 * Return true if an HTTP header name is a credential/authentication header.
 *
 * @param {string} headerName
 * @returns {boolean}
 */
export function isCredentialHeaderName(headerName) {
  const lower = String(headerName || '').trim().toLowerCase();
  if (!lower) return false;
  if (lower === 'authorization' || lower === 'proxy-authorization' || lower === 'cookie' || lower === 'apikey') {
    return true;
  }
  const parts = lower.split(/[-_]+/);
  return (
    parts.includes('auth') ||
    parts.includes('authorization') ||
    parts.includes('token') ||
    parts.includes('secret') ||
    parts.includes('apikey') ||
    (parts.includes('api') && parts.includes('key'))
  );
}

/**
 * Classify an HTTP 401/403 response from a remote MCP server:
 * - No configured credentials or a `WWW-Authenticate` challenge -> reachable / auth-required at info level.
 * - Configured credentials rejected without `WWW-Authenticate` -> error severity.
 *
 * @param {any} res
 * @param {number} httpStatus
 * @param {boolean} hasConfiguredCredentials
 * @returns {{ status: string, severity: string, error: string | null, note: string | null }}
 */
export function classifyHttpAuthFailure(res, httpStatus, hasConfiguredCredentials) {
  const wwwAuth = String(res?.headers?.get?.('www-authenticate') || '').trim();
  const hasWwwAuthenticate = wwwAuth.length > 0;
  if (!hasConfiguredCredentials || hasWwwAuthenticate) {
    return {
      status: 'reachable',
      severity: 'info',
      error: null,
      note: hasWwwAuthenticate
        ? `Remote MCP endpoint is reachable and requested authentication via WWW-Authenticate (HTTP ${httpStatus})`
        : `Remote MCP endpoint is reachable and requires authentication (HTTP ${httpStatus}; no credentials configured)`,
    };
  }
  return {
    status: 'error',
    severity: 'error',
    error: `Remote MCP endpoint rejected credentials (HTTP ${httpStatus})`,
    note: null,
  };
}

/**
 * Pump a legacy SSE `Response` body into `feedText` while enforcing `maxBytes`.
 *
 * @param {any} res
 * @param {number} maxBytes
 * @param {{
 *   isClosed: () => boolean,
 *   setReader: (r: any) => void,
 *   setError: (msg: string) => void,
 *   markClosed: () => void,
 *   feedText: (chunkText: string) => void,
 *   hasBufferedLine: () => boolean,
 * }} hooks
 */
async function pumpLegacySseStream(res, maxBytes, hooks) {
  if (!res?.body || typeof res.body.getReader !== 'function') {
    try {
      const text = typeof res?.text === 'function' ? await res.text() : '';
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        hooks.setError('HTTP SSE response exceeded byte limit');
      } else {
        hooks.feedText(`${text}\n\n`);
      }
    } catch {
      hooks.setError('Failed to read SSE response stream');
    } finally {
      hooks.markClosed();
    }
    return;
  }

  const reader = res.body.getReader();
  hooks.setReader(reader);
  const decoder = new TextDecoder('utf8');
  let totalBytes = 0;
  try {
    for (;;) {
      if (hooks.isClosed()) break;
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          hooks.setError('HTTP SSE response exceeded byte limit');
          await reader.cancel().catch(() => {});
          break;
        }
        hooks.feedText(decoder.decode(value, { stream: true }));
      }
    }
    const tail = decoder.decode();
    if (tail) hooks.feedText(tail);
    if (hooks.hasBufferedLine()) hooks.feedText('\n\n');
  } catch {
    if (!hooks.isClosed()) {
      hooks.setError('SSE stream interrupted');
    }
  } finally {
    try {
      reader.releaseLock?.();
    } catch {
      // Ignore reader lock release errors on closed SSE streams
    }
    hooks.markClosed();
  }
}

/**
 * Create a bounded incremental reader for a legacy MCP HTTP+SSE (`GET text/event-stream`) channel
 * supporting `event: endpoint` discovery and `id`-matched JSON-RPC `message` events.
 *
 * @param {any} res
 * @param {number} maxBytes
 */
export function createLegacySseChannel(res, maxBytes) {
  /** @type {string | null} */
  let endpointUri = null;
  /** @type {Map<number, any>} */
  const rpcById = new Map();
  let closed = false;
  /** @type {string | null} */
  let streamError = null;
  /** @type {Set<{ check: () => void }>} */
  const waiters = new Set();
  let reader = null;

  const notifyWaiters = () => {
    for (const w of Array.from(waiters)) {
      w.check();
    }
  };

  let curEvent = 'message';
  /** @type {string[]} */
  let curDataLines = [];

  const flushEvent = () => {
    if (curDataLines.length === 0) {
      curEvent = 'message';
      return;
    }
    const eventName = (curEvent || 'message').trim().toLowerCase();
    const joined = curDataLines.join('\n').trim();
    curEvent = 'message';
    curDataLines = [];
    if (!joined || joined === '[DONE]') return;
    if (eventName === 'endpoint') {
      if (!endpointUri) {
        endpointUri = joined;
        notifyWaiters();
      }
      return;
    }
    try {
      const parsed = JSON.parse(joined);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id !== undefined && parsed.id !== null) {
        rpcById.set(parsed.id, parsed);
        notifyWaiters();
      }
    } catch {
      // Ignore non-JSON SSE events (e.g. heartbeat pings)
    }
  };

  let lineBuf = '';
  const feedText = (chunkText) => {
    lineBuf += chunkText;
    while (true) {
      const nlIdx = lineBuf.indexOf('\n');
      if (nlIdx === -1) break;
      let line = lineBuf.slice(0, nlIdx);
      lineBuf = lineBuf.slice(nlIdx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') {
        flushEvent();
        continue;
      }
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        curEvent = line.slice(6).trim() || 'message';
      } else if (line.startsWith('data:')) {
        const val = line.slice(5);
        curDataLines.push(val.startsWith(' ') ? val.slice(1) : val);
      }
    }
  };

  const pumpPromise = pumpLegacySseStream(res, maxBytes, {
    isClosed: () => closed,
    setReader: (r) => {
      reader = r;
    },
    setError: (msg) => {
      streamError = msg;
    },
    markClosed: () => {
      closed = true;
      notifyWaiters();
    },
    feedText,
    hasBufferedLine: () => lineBuf.trim().length > 0,
  });

  const waitForCondition = (getVal, waitMs, timeoutReason) => {
    const immediate = getVal();
    if (immediate !== null) return Promise.resolve({ ok: true, value: immediate, error: null });
    if (closed) {
      return Promise.resolve({ ok: false, value: null, error: streamError || timeoutReason });
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        waiters.delete(entry);
        resolve(result);
      };
      const entry = {
        check() {
          const val = getVal();
          if (val !== null) {
            done({ ok: true, value: val, error: null });
          } else if (closed) {
            done({ ok: false, value: null, error: streamError || timeoutReason });
          }
        },
      };
      const t = setTimeout(() => {
        done({ ok: false, value: null, error: timeoutReason });
      }, Math.max(50, waitMs));
      t.unref?.();
      waiters.add(entry);
    });
  };

  return {
    waitForEndpoint(waitMs) {
      return waitForCondition(() => endpointUri, waitMs, 'no-endpoint-event');
    },
    waitForRpcId(expectedId, waitMs) {
      return waitForCondition(
        () => (rpcById.has(expectedId) ? rpcById.get(expectedId) : null),
        waitMs,
        'SSE response did not contain a matching JSON-RPC response'
      );
    },
    async close() {
      closed = true;
      notifyWaiters();
      try {
        if (reader) {
          await reader.cancel().catch(() => {});
        } else {
          await cancelResponseBody(res);
        }
      } catch {
        // Ignore stream cancellation errors during SSE close
      }
      await pumpPromise.catch(() => {});
    },
  };
}

/**
 * Build sanitized outbound HTTP headers (never logged or returned), expanding explicit
 * `{env:VAR}` / `${VAR}` / `${VAR:-default}` references, Codex `env_http_headers`, and optional `bearerTokenEnvVar`.
 * Also reports whether any credential header was configured.
 *
 * @param {Record<string, string> | null | undefined} configuredHeaders
 * @param {{
 *   baseEnv?: Record<string, string | undefined>,
 *   envHttpHeaders?: Record<string, string> | null,
 *   bearerTokenEnvVar?: string | null,
 *   sessionId?: string | null,
 *   protocolVersion?: string | null,
 *   skipEnvExpansion?: boolean,
 *   isSseGet?: boolean,
 * }} [extra]
 * @returns {{ headers: Record<string, string>, hasConfiguredCredentials: boolean }}
 */
export function buildHttpMcpHeadersWithMeta(configuredHeaders, extra = {}) {
  const baseEnv = extra.baseEnv || {};
  const skipEnvExpansion = Boolean(extra.skipEnvExpansion);
  /** @type {Record<string, string>} */
  const headers = extra.isSseGet
    ? { Accept: 'text/event-stream' }
    : {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      };
  let hasAuthHeader = false;
  let hasConfiguredCredentials = false;
  if (configuredHeaders && typeof configuredHeaders === 'object') {
    for (const [k, v] of Object.entries(configuredHeaders)) {
      if (typeof k !== 'string' || typeof v !== 'string') continue;
      const key = k.trim();
      const expandedVal = skipEnvExpansion ? v : expandExplicitEnvRefs(v, baseEnv);
      if (!SAFE_HTTP_HEADER_NAME_RE.test(key) || CTRL_CHAR_RE.test(expandedVal)) continue;
      const lower = key.toLowerCase();
      if (lower === 'host' || lower === 'content-length') continue;
      if (lower === 'authorization') hasAuthHeader = true;
      if (isCredentialHeaderName(key) && expandedVal.trim().length > 0) {
        hasConfiguredCredentials = true;
      }
      headers[key] = expandedVal;
    }
  }
  if (extra.envHttpHeaders && typeof extra.envHttpHeaders === 'object') {
    for (const [hdrName, envVarName] of Object.entries(extra.envHttpHeaders)) {
      if (typeof hdrName !== 'string' || typeof envVarName !== 'string') continue;
      const key = hdrName.trim();
      const varName = envVarName.trim();
      if (!SAFE_HTTP_HEADER_NAME_RE.test(key) || !SAFE_ENV_KEY_RE.test(varName)) continue;
      const lower = key.toLowerCase();
      if (lower === 'host' || lower === 'content-length') continue;
      const val = baseEnv[varName];
      if (typeof val === 'string' && val.trim() && !CTRL_CHAR_RE.test(val.trim())) {
        if (lower === 'authorization') hasAuthHeader = true;
        if (isCredentialHeaderName(key)) hasConfiguredCredentials = true;
        headers[key] = val.trim();
      }
    }
  }
  if (!hasAuthHeader && typeof extra.bearerTokenEnvVar === 'string' && SAFE_ENV_KEY_RE.test(extra.bearerTokenEnvVar)) {
    const tok = baseEnv[extra.bearerTokenEnvVar];
    if (typeof tok === 'string' && tok.trim() && !CTRL_CHAR_RE.test(tok.trim())) {
      headers.Authorization = `Bearer ${tok.trim()}`;
      hasConfiguredCredentials = true;
    }
  }
  if (extra.sessionId && !CTRL_CHAR_RE.test(extra.sessionId)) {
    headers['mcp-session-id'] = extra.sessionId;
  }
  if (extra.protocolVersion && SAFE_PROTOCOL_VERSION_RE.test(extra.protocolVersion)) {
    headers['MCP-Protocol-Version'] = extra.protocolVersion;
  }
  return { headers, hasConfiguredCredentials };
}

/**
 * Extract redacted serverInfo and negotiated protocolVersion from an `initialize` JSON-RPC result.
 *
 * @param {Record<string, any>} initResult
 * @param {string | null | undefined} homeDir
 * @returns {{ serverInfo: { name: string | null, version: string | null } | null, negotiatedProtocolVersion: string | null }}
 */
export function extractInitMetadata(initResult, homeDir) {
  const serverInfo =
    initResult.serverInfo && typeof initResult.serverInfo === 'object'
      ? {
          name: typeof initResult.serverInfo.name === 'string'
            ? sanitizeIdentifier(initResult.serverInfo.name, homeDir, 80)
            : null,
          version: typeof initResult.serverInfo.version === 'string'
            ? sanitizeIdentifier(initResult.serverInfo.version, homeDir, 40)
            : null,
        }
      : null;
  const negotiatedProtocolVersion =
    typeof initResult.protocolVersion === 'string' && SAFE_PROTOCOL_VERSION_RE.test(initResult.protocolVersion.trim())
      ? initResult.protocolVersion.trim()
      : null;
  return { serverInfo, negotiatedProtocolVersion };
}

/**
 * Append a page of MCP tool definitions while enforcing the `MAX_STDIO_RESPONSE_BYTES` safety bound.
 *
 * @param {any[]} allTools
 * @param {any[]} pageTools
 * @param {number} totalToolBytes
 * @returns {{ totalToolBytes: number, truncated: boolean }}
 */
export function appendBoundedToolsPage(allTools, pageTools, totalToolBytes) {
  let bytesUsed = totalToolBytes;
  for (const t of pageTools) {
    const bytes = Buffer.byteLength(JSON.stringify(t ?? null), 'utf8');
    if (bytesUsed + bytes > MAX_STDIO_RESPONSE_BYTES) {
      return { totalToolBytes: bytesUsed, truncated: true };
    }
    bytesUsed += bytes;
    allTools.push(t);
  }
  return { totalToolBytes: bytesUsed, truncated: false };
}

/**
 * Build a successful HTTP/SSE MCP probe result with filtered tool counts and context cost classification.
 *
 * @param {any[]} allTools
 * @param {{ httpStatus: number | null, serverInfo: any, protocolVersion: string | null, toolsTruncated: boolean, customNote: string | null }} meta
 * @param {Record<string, any>} ctx
 * @returns {Record<string, any>}
 */
export function buildHttpToolsOkResult(allTools, meta, ctx) {
  const effectiveTools = filterMcpTools(allTools, ctx.effectiveServer);
  const toolCount = effectiveTools.length;
  const contextTokens = estimateMcpContextTokens(effectiveTools);
  const contextCostLevel =
    contextTokens > ctx.errorTokens ? 'high' : contextTokens > ctx.warnTokens ? 'elevated' : 'normal';
  const severity = contextCostLevel === 'high' ? 'error' : contextCostLevel === 'elevated' ? 'warn' : 'ok';
  return {
    ...ctx.baseRecord,
    httpStatus: meta.httpStatus,
    serverInfo: meta.serverInfo,
    protocolVersion: meta.protocolVersion,
    status: 'ok',
    severity,
    toolCount,
    contextTokens,
    contextCostLevel,
    toolsTruncated: meta.toolsTruncated,
    error: null,
    note: meta.customNote || (meta.toolsTruncated ? 'Tool list pagination reached safety bound; token estimate is a lower bound' : null),
    latencyMs: Date.now() - ctx.startedAt,
  };
}

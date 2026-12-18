// Live stdio MCP server executable resolution and bounded JSON-RPC handshake probe.

import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  CAPABILITIES_KEY, LEGACY_VERSIONS, MODERN_VERSION, SERVER_INFO_KEY, VERSION_KEY, isPlainObject,
} from '../mcp-server-protocol.js';
import { IS_WIN } from '../platform.js';
import { getWinPathExts, statSafe } from '../fs-safe.js';
import { terminateChildProcess } from '../subprocess.js';
import { redactSensitiveOutput } from '../redaction.js';
import { resolveWindowsNpmNodeShim } from '../updater.js';
import {
  expandHomePath,
  findExecutableInDirs,
  isAbsolutePathAnyPlatform,
  isRemoteOrWslUncPath,
  isWorkspaceRelativePath,
  isWslUncPath,
  parsePathEnvDirs,
  resolveExplicitFileExecutable,
  resolveLocalPathSafe,
} from '../ecosystem/shared.js';
import {
  DEFAULT_LIVE_PROBE_TIMEOUT_MS,
  DEFAULT_MCP_CONTEXT_ERROR_TOKENS,
  DEFAULT_MCP_CONTEXT_WARN_TOKENS,
  MAX_STDIO_RESPONSE_BYTES,
  MAX_TOOLS_LIST_PAGES,
  STDIO_DISCOVERY_GRACE_MS,
  loadNetModule,
} from './constants.js';
import {
  estimateMcpContextTokens,
  filterMcpTools,
  isInsideWorkspaceDir,
  resolveTrustedGlobalCwd,
  sanitizeIdentifier,
} from './shared.js';
import { buildSafeMcpChildEnv, expandMcpServerPlaceholders } from './env.js';
import { createJsonRpcStreamParser } from './jsonrpc.js';
import { createMcpStderrTail, mcpPackageRunner } from './mcp-timeout.js';

/**
 * Resolve a stdio MCP server command into an executable path + prefix args suitable for `shell: false`.
 * For global servers without `--allow-workspace-mcp`, excludes workspace PATH dirs and rejects
 * executables (or symlink/shim targets) located inside the untrusted workspace.
 *
 * @param {Record<string, any>} server
 * @param {{
 *   homeDir?: string | null,
 *   cwd?: string | null,
 *   env?: Record<string, string | undefined>,
 *   pathExt?: string,
 *   trustedBaseDir?: string | null,
 *   allowWorkspaceMcp?: boolean,
 * }} opts
 * @returns {{ ok: boolean, command: string | null, prefixArgs: string[], error: string | null, workspaceBlocked?: boolean }}
 */
export function resolveStdioExecutable(server, opts = {}) {
  const rawCmd = typeof server.command === 'string' ? server.command.trim() : '';
  if (!rawCmd) {
    return { ok: false, command: null, prefixArgs: [], error: 'Missing MCP server command' };
  }
  const homeDir = opts.homeDir || os.homedir();
  const isWorkspace = Boolean(server.workspaceScoped);
  const blockWorkspaceExe = !opts.allowWorkspaceMcp && !isWorkspace;
  const winExts = IS_WIN ? getWinPathExts(opts.pathExt ?? opts.env?.PATHEXT) : null;

  let resolved = null;
  const isPathLike =
    isAbsolutePathAnyPlatform(rawCmd) ||
    /^~[\\/]/.test(rawCmd) ||
    rawCmd.includes('\\') ||
    rawCmd.includes('/');

  if (isPathLike) {
    if (isRemoteOrWslUncPath(rawCmd)) {
      return { ok: false, command: null, prefixArgs: [], error: 'Remote or WSL UNC command paths are not probed live' };
    }
    if (isWorkspaceRelativePath(rawCmd)) {
      const relBase = opts.trustedBaseDir || (isWorkspace ? server.projectPath || opts.cwd : null);
      if (!relBase) {
        return {
          ok: false,
          command: null,
          prefixArgs: [],
          error: 'Relative command path requires a configured working directory or workspace opt-in',
          workspaceBlocked: blockWorkspaceExe,
        };
      }
      resolved = resolveExplicitFileExecutable(path.resolve(relBase, rawCmd), homeDir, winExts);
    } else {
      resolved = resolveExplicitFileExecutable(rawCmd, homeDir, winExts);
    }
  } else {
    const filterTrustedDirs = (rawPathEnv) =>
      parsePathEnvDirs(rawPathEnv)
        .map((d) => expandHomePath(d, homeDir))
        .filter((d) => {
          if (!isAbsolutePathAnyPlatform(d)) return false;
          if (isRemoteOrWslUncPath(d) || (IS_WIN && isWslUncPath(d))) return false;
          if (blockWorkspaceExe && isInsideWorkspaceDir(d, opts.cwd, homeDir)) return false;
          return true;
        });

    const serverPathEnv = server.env?.PATH || server.env?.Path || null;
    if (serverPathEnv) {
      const hit = findExecutableInDirs(rawCmd, filterTrustedDirs(serverPathEnv), winExts);
      resolved = hit ? hit.path : null;
    }
    if (!resolved) {
      const envPath = opts.env?.PATH ?? opts.env?.Path ?? process.env.PATH ?? process.env.Path ?? '';
      const hit = findExecutableInDirs(rawCmd, filterTrustedDirs(envPath), winExts);
      resolved = hit ? hit.path : null;
    }
  }

  if (!resolved) {
    return { ok: false, command: null, prefixArgs: [], error: `Command "${path.basename(rawCmd)}" not found on PATH or disk` };
  }

  if (blockWorkspaceExe && isInsideWorkspaceDir(resolved, opts.cwd, homeDir)) {
    return {
      ok: false,
      command: null,
      prefixArgs: [],
      error: 'Resolved executable lies inside workspace and requires --allow-workspace-mcp',
      workspaceBlocked: true,
    };
  }

  if (IS_WIN && /\.(?:cmd|bat)$/i.test(resolved)) {
    const verifiedScript = resolveWindowsNpmNodeShim(resolved);
    if (verifiedScript) {
      if (blockWorkspaceExe && isInsideWorkspaceDir(verifiedScript, opts.cwd, homeDir)) {
        return {
          ok: false,
          command: null,
          prefixArgs: [],
          error: 'Resolved shim script lies inside workspace and requires --allow-workspace-mcp',
          workspaceBlocked: true,
        };
      }
      return { ok: true, command: process.execPath, prefixArgs: [verifiedScript], error: null };
    }
    return {
      ok: false,
      command: null,
      prefixArgs: [],
      error: `Unrecognized Windows batch wrapper "${path.basename(resolved)}" cannot be spawned with shell: false`,
    };
  }

  return { ok: true, command: resolved, prefixArgs: [], error: null };
}

/**
 * Build the baseline result shape for a stdio MCP probe.
 *
 * @param {Record<string, any>} server
 * @param {string | null | undefined} homeDir
 * @returns {Record<string, any>}
 */
function buildStdioBaseRecord(server, homeDir) {
  return {
    name: String(server.name || 'unnamed'),
    source: String(server.source || server.harnessId || 'MCP'),
    harnessId: String(server.harnessId || 'unknown'),
    transport: 'stdio',
    scope: server.scope || (server.workspaceScoped ? 'workspace' : 'global'),
    workspaceScoped: Boolean(server.workspaceScoped),
    projectPath: server.projectPath ? redactSensitiveOutput(server.projectPath, homeDir) : null,
    rawProjectPath: server.projectPath || null,
    configPath: server.configPath ? redactSensitiveOutput(server.configPath, homeDir) : null,
    rawConfigPath: server.configPath || null,
    toolCount: /** @type {number | null} */ (null),
    contextTokens: /** @type {number | null} */ (null),
    contextCostLevel: 'none',
    toolsTruncated: false,
    latencyMs: 0,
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
 * Resolve and validate the child working directory for a stdio MCP server.
 * Global servers never inherit or resolve relative paths against the untrusted caller cwd.
 *
 * @param {Record<string, any>} effectiveServer
 * @param {Record<string, any>} baseRecord
 * @param {{ homeDir: string | null | undefined, cwd?: string | null, allowWorkspaceMcp: boolean, startedAt: number }} ctx
 * @returns {{ ok: boolean, childCwd?: string, earlyResult?: Record<string, any> }}
 */
function resolveStdioChildCwd(effectiveServer, baseRecord, { homeDir, cwd, allowWorkspaceMcp, startedAt }) {
  if (typeof effectiveServer.cwd === 'string' && effectiveServer.cwd.trim()) {
    const expandedCwd = homeDir ? expandHomePath(effectiveServer.cwd.trim(), homeDir) : effectiveServer.cwd.trim();
    if (!effectiveServer.workspaceScoped && !isAbsolutePathAnyPlatform(expandedCwd)) {
      return {
        ok: false,
        earlyResult: {
          ...baseRecord,
          workspaceScoped: true,
          status: 'skipped',
          severity: 'info',
          error: null,
          note: 'Skipped MCP server with relative working directory for safety. Re-run with --live --allow-workspace-mcp to opt in.',
          skippedReason: 'workspace-opt-in-required',
          latencyMs: Date.now() - startedAt,
        },
      };
    }
    const resolvedCwd =
      !isAbsolutePathAnyPlatform(expandedCwd) && effectiveServer.workspaceScoped && (effectiveServer.projectPath || cwd)
        ? path.resolve(effectiveServer.projectPath || cwd, expandedCwd)
        : path.resolve(expandedCwd);
    const cwdCheck = resolveLocalPathSafe(resolvedCwd, { rejectProtectedAuth: false });
    if (!cwdCheck.ok || !cwdCheck.isDirectory || !cwdCheck.path) {
      return {
        ok: false,
        earlyResult: {
          ...baseRecord,
          status: 'error',
          severity: 'error',
          error: 'Configured MCP working directory does not exist or is inaccessible',
          latencyMs: Date.now() - startedAt,
        },
      };
    }
    if (!allowWorkspaceMcp && isInsideWorkspaceDir(cwdCheck.path, cwd, homeDir)) {
      return {
        ok: false,
        earlyResult: {
          ...baseRecord,
          workspaceScoped: true,
          status: 'skipped',
          severity: 'info',
          error: null,
          note: 'Skipped MCP server targeting workspace directory for safety. Re-run with --live --allow-workspace-mcp to opt in.',
          skippedReason: 'workspace-opt-in-required',
          latencyMs: Date.now() - startedAt,
        },
      };
    }
    return { ok: true, childCwd: cwdCheck.path };
  }
  if (effectiveServer.workspaceScoped) {
    const wsDir = effectiveServer.projectPath || cwd || null;
    return {
      ok: true,
      childCwd: wsDir && statSafe(wsDir)?.isDirectory() ? wsDir : resolveTrustedGlobalCwd(homeDir),
    };
  }
  return { ok: true, childCwd: resolveTrustedGlobalCwd(homeDir) };
}

/**
 * Wait briefly (<=300ms) for a terminated child process to emit `exit`/`close`.
 *
 * @param {any} child
 * @returns {Promise<void>}
 */
function waitForChildExit(child) {
  if (!child) return Promise.resolve();
  const alreadyExited = typeof child.exitCode === 'number' || typeof child.signalCode === 'string';
  if (alreadyExited || typeof child.once !== 'function') return Promise.resolve();
  return new Promise((done) => {
    let doneCalled = false;
    const complete = () => {
      if (doneCalled) return;
      doneCalled = true;
      clearTimeout(exitTimer);
      child.off?.('exit', complete);
      child.off?.('close', complete);
      done(undefined);
    };
    // Keep exitTimer ref'd: terminateChildProcess() unrefs child, so this 300ms bound keeps the loop alive until exit/close.
    const exitTimer = setTimeout(complete, 300);
    child.once('exit', complete);
    child.once('close', complete);
  });
}

/**
 * Compute final tool count, context tokens, cost level, and severity for a completed stdio probe.
 *
 * @param {any[]} allTools
 * @param {Record<string, any>} effectiveServer
 * @param {number} warnTokens
 * @param {number} errorTokens
 * @param {boolean} toolsTruncated
 * @param {string | null} note
 */
function buildStdioToolsSuccessPatch(allTools, effectiveServer, warnTokens, errorTokens, toolsTruncated, note) {
  const effectiveTools = filterMcpTools(allTools, effectiveServer);
  const toolCount = effectiveTools.length;
  const contextTokens = estimateMcpContextTokens(effectiveTools);
  const contextCostLevel =
    contextTokens > errorTokens ? 'high' : contextTokens > warnTokens ? 'elevated' : 'normal';
  const severity = contextCostLevel === 'high' ? 'error' : contextCostLevel === 'elevated' ? 'warn' : 'ok';
  return {
    status: 'ok',
    severity,
    toolCount,
    contextTokens,
    contextCostLevel,
    toolsTruncated,
    error: null,
    note: note || (toolsTruncated ? 'Tool list pagination reached safety bound; token estimate is a lower bound' : null),
  };
}

const discoveryId = 'discover';
const modernParams = { _meta: { [VERSION_KEY]: MODERN_VERSION, [CAPABILITIES_KEY]: {} } };

/**
 * @typedef {{
 *   homeDir: string | null | undefined,
 *   writeJsonRpc: (payload: Record<string, any>) => boolean,
 *   finish: (patch: Record<string, any>) => void,
 *   finalizeToolsSuccess: (toolsTruncated?: boolean, note?: string | null) => void,
 *   initialize: () => void,
 * }} ProbeIO
 */

/**
 * @param {Record<string, any>} state
 * @param {ProbeIO} io
 * @param {any} info
 * @param {string} version
 * @param {boolean} [hasTools]
 */
function startToolList(state, io, info, version, hasTools = true) {
  state.initError = null;
  state.protocolVersion = version;
  if (isPlainObject(info)) {
    state.serverInfo = {
      name: typeof info.name === 'string' ? sanitizeIdentifier(info.name, io.homeDir, 80) : null,
      version: typeof info.version === 'string' ? sanitizeIdentifier(info.version, io.homeDir, 40) : null,
    };
  }
  state.phase = 'tools';
  if (!hasTools) {
    io.finalizeToolsSuccess(false, 'Server does not advertise tools');
    return;
  }
  if (version !== MODERN_VERSION && !io.writeJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' })) {
    io.finish({ status: 'error', severity: 'error', error: 'Failed to send notifications/initialized (stdin closed)' });
    return;
  }
  const params = version === MODERN_VERSION ? modernParams : {};
  if (!io.writeJsonRpc({ jsonrpc: '2.0', id: state.expectedToolsReqId, method: 'tools/list', params })) {
    io.finish({ status: 'error', severity: 'error', error: 'Failed to send tools/list request (stdin closed)' });
  }
}

/**
 * Process a single JSON-RPC response message during a stdio MCP handshake.
 *
 * @param {any} msg
 * @param {Record<string, any>} state
 * @param {ProbeIO} io
 */
function handleStdioRpcMessage(msg, state, io) {
  if (state.settled || msg.id == null || msg.method !== undefined || msg.jsonrpc !== '2.0') return;

  // If startup took longer than the grace period, accept discovery until initialize succeeds.
  if (msg.id === discoveryId && state.phase !== 'tools' && !state.discoveryAnswered) {
    state.discoveryAnswered = true;
    const res = msg.result;
    if (msg.error || !Array.isArray(res?.supportedVersions) || !res.supportedVersions.includes(MODERN_VERSION)) {
      if (state.phase === 'discover') io.initialize();
      else if (state.initError) io.finish(state.initError);
      return;
    }
    if (res.resultType !== 'complete' || !isPlainObject(res.capabilities) ||
        (Object.hasOwn(res.capabilities, 'tools') && !isPlainObject(res.capabilities.tools)) ||
        !Number.isFinite(res.ttlMs) || res.ttlMs < 0 || !['private', 'public'].includes(res.cacheScope)) {
      io.finish({ status: 'error', severity: 'error', error: 'Invalid server/discover response' });
      return;
    }
    startToolList(state, io, res._meta?.[SERVER_INFO_KEY], MODERN_VERSION, isPlainObject(res.capabilities.tools));
    return;
  }

  if (state.phase === 'init' && msg.id === state.initId) {
    if (msg.error) {
      const code = typeof msg.error.code === 'number' ? msg.error.code : 'unknown';
      if ((code === -32602 || code === -32022) && state.initId < LEGACY_VERSIONS.length) {
        io.initialize();
        return;
      }
      // A slow v2 server can reject our speculative initialize before it answers discovery.
      state.initError = { status: 'error', severity: 'error', error: `initialize failed (JSON-RPC error ${code})` };
      if (state.discoveryAnswered) io.finish(state.initError);
      return;
    }
    if (!LEGACY_VERSIONS.includes(msg.result?.protocolVersion)) {
      io.finish({ status: 'error', severity: 'error', error: 'Invalid initialize response (unsupported protocol version)' });
      return;
    }
    startToolList(state, io, msg.result.serverInfo, msg.result.protocolVersion);
    return;
  }

  if (state.phase === 'tools' && msg.id === state.expectedToolsReqId) {
    if (msg.error) {
      if (state.protocolVersion !== MODERN_VERSION && msg.error.code === -32601 && state.pagesFetched === 0) {
        io.finalizeToolsSuccess(false, 'Server does not implement tools/list');
        return;
      }
      const code = typeof msg.error?.code === 'number' ? msg.error.code : 'unknown';
      io.finish({ status: 'error', severity: 'error', error: `tools/list failed (JSON-RPC error ${code})` });
      return;
    }
    if (!msg.result || typeof msg.result !== 'object' || !Array.isArray(msg.result.tools)) {
      io.finish({ status: 'error', severity: 'error', error: 'Invalid tools/list response (missing tools array)' });
      return;
    }

    if (state.protocolVersion === MODERN_VERSION && msg.result.resultType !== 'complete') {
      io.finish({ status: 'error', severity: 'error', error: 'Invalid tools/list resultType' });
      return;
    }
    state.pagesFetched++;
    for (const t of msg.result.tools) {
      const bytes = Buffer.byteLength(JSON.stringify(t ?? null), 'utf8');
      if (state.totalSerializedToolBytes + bytes > MAX_STDIO_RESPONSE_BYTES) {
        io.finalizeToolsSuccess(true);
        return;
      }
      state.totalSerializedToolBytes += bytes;
      state.allTools.push(t);
    }

    const nextCursor =
      typeof msg.result.nextCursor === 'string' && msg.result.nextCursor.length > 0
        ? msg.result.nextCursor
        : null;
    if (nextCursor) {
      if (state.pagesFetched >= MAX_TOOLS_LIST_PAGES || state.seenCursors.has(nextCursor)) {
        io.finalizeToolsSuccess(true);
        return;
      }
      state.seenCursors.add(nextCursor);
      state.expectedToolsReqId++;
      const sentNext = io.writeJsonRpc({
        jsonrpc: '2.0',
        id: state.expectedToolsReqId,
        method: 'tools/list',
        params: { ...(state.protocolVersion === MODERN_VERSION ? modernParams : {}), cursor: nextCursor },
      });
      if (!sentNext) {
        io.finalizeToolsSuccess(true);
      }
      return;
    }

    io.finalizeToolsSuccess(false);
  }
}

/**
 * @param {ReturnType<typeof spawn> | null} child
 * @param {Record<string, any>} payload
 */
function writeStdioRequest(child, payload) {
  if (!child?.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
  try {
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Spawn a stdio MCP child process, run the JSON-RPC handshake, and guarantee teardown.
 *
 * @param {{
 *   command: string,
 *   spawnArgs: string[],
 *   childCwd: string,
 *   childEnv: Record<string, string>,
 *   effectiveServer: Record<string, any>,
 *   baseRecord: Record<string, any>,
 *   startedAt: number,
 *   timeoutMs: number,
 *   warnTokens: number,
 *   errorTokens: number,
 *   appVersion: string,
 *   homeDir: string | null | undefined,
 *   abortSignal: AbortSignal | null,
 *   spawnFn: typeof spawn,
 *   onSpawn?: () => void,
 *   isRealSpawn: boolean,
 *   legacyOnly?: boolean,
 * }} ctx
 * @returns {Promise<Record<string, any>>}
 */
function runStdioHandshake(ctx) {
  return new Promise((resolve) => {
    const state = {
      settled: false,
      terminated: false,
      phase: 'discover',
      discoveryAnswered: Boolean(ctx.legacyOnly),
      initId: 0,
      initError: null,
      expectedToolsReqId: 2,
      pagesFetched: 0,
      totalSerializedToolBytes: 0,
      /** @type {any[]} */
      allTools: [],
      seenCursors: new Set(),
      serverInfo: /** @type {any} */ (null),
      protocolVersion: /** @type {string | null} */ (null),
      malformedError: /** @type {string | null} */ (null),
    };
    let child = null;
    let timer = null;
    const stderr = createMcpStderrTail();
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let discoveryTimer;

    const killChildOnce = () => {
      if (state.terminated || !child) return;
      state.terminated = true;
      try {
        child.stdin?.end?.();
      } catch {
        // Ignore already-closed child stdin during teardown
      }
      try {
        child.stdin?.destroy?.();
      } catch {
        // Ignore already-destroyed child stdin during teardown
      }
      terminateChildProcess(child, { isWin: IS_WIN, isRealSpawn: ctx.isRealSpawn });
    };

    const cleanup = () => {
      clearTimeout(discoveryTimer);
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (ctx.abortSignal) {
        try {
          ctx.abortSignal.removeEventListener?.('abort', onAbort);
        } catch {
          // Ignore AbortSignal listener removal errors during teardown
        }
      }
      killChildOnce();
    };

    const finish = (patch) => {
      if (state.settled) return;
      state.settled = true;
      const elapsedMs = Date.now() - ctx.startedAt;
      cleanup();
      void waitForChildExit(child).then(() => {
        resolve({
          ...ctx.baseRecord,
          serverInfo: state.serverInfo,
          protocolVersion: state.protocolVersion,
          latencyMs: elapsedMs,
          ...patch,
        });
      });
    };

    const finalizeToolsSuccess = (toolsTruncated = false, note = null) => {
      finish(buildStdioToolsSuccessPatch(
        state.allTools, ctx.effectiveServer, ctx.warnTokens, ctx.errorTokens, toolsTruncated, note
      ));
    };

    const onAbort = () => finish({ status: 'aborted', severity: 'info', error: 'Probe aborted' });
    if (ctx.abortSignal) {
      if (ctx.abortSignal.aborted) {
        onAbort();
        return;
      }
      ctx.abortSignal.addEventListener?.('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      if (state.initError) return finish(state.initError);
      const tail = stderr.format(ctx.homeDir, ctx.childEnv);
      finish({
        status: 'timeout', severity: 'warn',
        packageRunner: state.phase === 'tools' ? null : mcpPackageRunner(ctx.effectiveServer),
        error: `MCP handshake timed out after ${ctx.timeoutMs}ms${tail ? `. stderr: ${tail}` : ''}`,
      });
    }, ctx.timeoutMs);

    const writeJsonRpc = (payload) => writeStdioRequest(child, payload);

    // A strict legacy child can close stdin before its discovery error reaches stdout.
    const legacyRetry = () => !ctx.legacyOnly && state.phase !== 'tools' && !state.initError && state.initId <= 1
      ? { retryLegacy: true } : {};

    const initialize = () => {
      // The close handler can flush a final discovery rejection after a signal.
      // Let it report the signal without writing to stdin or starting a new child.
      if (child?.signalCode) return;
      state.phase = 'init';
      state.initId++;
      state.expectedToolsReqId = state.initId + 1;
      if (!writeJsonRpc({
        jsonrpc: '2.0', id: state.initId, method: 'initialize',
        params: {
          protocolVersion: LEGACY_VERSIONS[state.initId - 1], capabilities: {},
          clientInfo: { name: 'harness-mgr', version: ctx.appVersion },
        },
      })) {
        finish({ status: 'error', severity: 'error', error: 'Failed to write initialize request to stdin', ...legacyRetry() });
      }
    };

    const parser = createJsonRpcStreamParser(
      (msg) => handleStdioRpcMessage(msg, state, { homeDir: ctx.homeDir, writeJsonRpc, finish, finalizeToolsSuccess, initialize }),
      (reason, fatal = false) => {
        if (!state.malformedError) state.malformedError = reason;
        if (fatal) finish({ status: 'error', severity: 'error', error: reason });
      },
      MAX_STDIO_RESPONSE_BYTES
    );

    try {
      child = ctx.spawnFn(ctx.command, ctx.spawnArgs, {
        shell: false,
        windowsHide: true,
        detached: !IS_WIN,
        stdio: ['pipe', 'pipe', 'pipe'],
        cwd: ctx.childCwd,
        env: ctx.childEnv,
      });

      if (!child) {
        finish({ status: 'error', severity: 'error', error: 'Failed to spawn MCP server process' });
        return;
      }

      if (ctx.onSpawn) child.once('spawn', ctx.onSpawn);
      child.on?.('error', (err) => {
        const code = typeof err?.code === 'string' && err.code ? ` (${err.code})` : '';
        finish({ status: 'error', severity: 'error', error: `Failed to spawn MCP server${code}` });
      });

      child.stdin?.on?.('error', () => {});
      child.stdout?.on?.('error', () => {});
      child.stderr?.on?.('error', () => {});
      child.stderr?.on?.('data', (chunk) => {
        if (!state.settled) stderr.push(chunk);
      });

      child.stdout?.on?.('data', (chunk) => {
        if (!state.settled) parser.push(chunk);
      });

      child.on?.('close', (code, exitSignal) => {
        if (state.settled) return;
        parser.flush();
        if (state.settled) return;
        if (state.malformedError) {
          finish({ status: 'error', severity: 'error', error: state.malformedError });
          return;
        }
        const exitDesc = exitSignal
          ? `terminated by signal ${exitSignal}`
          : typeof code === 'number'
            ? `exited with code ${code}`
            : 'exited unexpectedly';
        // The grace timer can send initialize before a slow child reads its first line.
        finish({ status: 'error', severity: 'error', error: `MCP server ${exitDesc} before completing handshake`, ...(exitSignal ? {} : legacyRetry()) });
      });

      if (state.settled || ctx.abortSignal?.aborted) {
        onAbort();
        return;
      }

      if (ctx.legacyOnly) return initialize();
      // Some legacy servers silently ignore unknown requests. Keep the original deadline and child.
      discoveryTimer = setTimeout(() => {
        if (!state.settled && state.phase === 'discover') initialize();
      }, Math.min(STDIO_DISCOVERY_GRACE_MS, Math.floor(ctx.timeoutMs / 4)));
      if (!writeJsonRpc({ jsonrpc: '2.0', id: discoveryId, method: 'server/discover', params: modernParams })) {
        finish({ status: 'error', severity: 'error', error: 'Failed to write server/discover request to stdin' });
      }
    } catch (err) {
      const code = typeof err?.code === 'string' && err.code ? ` (${err.code})` : '';
      finish({ status: 'error', severity: 'error', error: `Failed to spawn MCP server${code}` });
    }
  });
}

/**
 * Discover v2 over stdio or fall back to legacy initialization, then probe `tools/list`
 * (including cursor pagination) handshake against a single MCP server and guarantee child teardown.
 *
 * @param {Record<string, any>} server
 * @param {{
 *   timeoutMs?: number,
 *   signal?: AbortSignal | null,
 *   appVersion?: string,
 *   homeDir?: string | null,
 *   cwd?: string | null,
 *   env?: Record<string, string | undefined>,
 *   offline?: boolean,
 *   configOffline?: boolean | { value: boolean, gen: number },
 *   allowWorkspaceMcp?: boolean,
 *   spawnFn?: typeof spawn,
 *   onSpawn?: () => void,
 *   warnTokens?: number,
 *   errorTokens?: number,
 * }} [opts]
 * @returns {Promise<Record<string, any>>}
 * @feature subprocess
 * @boundary Spawns opt-in local stdio MCP servers with sanitized child environment, shell: false, bounded JSON-RPC framing, and workspace trust checks.
 */
export async function probeStdioMcpServer(server, opts = {}) {
  const startedAt = Date.now();
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env || process.env;
  const { resolveNetworkTimeoutMs, isOfflineMode } = await loadNetModule();
  const timeoutMs = resolveNetworkTimeoutMs({
    timeoutMs: opts.timeoutMs,
    defaultMs: DEFAULT_LIVE_PROBE_TIMEOUT_MS,
    env,
  });
  const warnTokens = Number.isFinite(opts.warnTokens) ? Number(opts.warnTokens) : DEFAULT_MCP_CONTEXT_WARN_TOKENS;
  const errorTokens = Number.isFinite(opts.errorTokens) ? Number(opts.errorTokens) : DEFAULT_MCP_CONTEXT_ERROR_TOKENS;
  const appVersion = typeof opts.appVersion === 'string' && opts.appVersion.trim() ? opts.appVersion.trim() : '0.0.0';
  const abortSignal = opts.signal || null;
  const spawnFn = typeof opts.spawnFn === 'function' ? opts.spawnFn : spawn;
  const isRealSpawn = spawnFn === spawn;
  const allowWorkspaceMcp = Boolean(opts.allowWorkspaceMcp);
  const baseRecord = buildStdioBaseRecord(server, homeDir);

  if (abortSignal?.aborted) {
    return { ...baseRecord, status: 'aborted', severity: 'info', error: 'Probe aborted', latencyMs: Date.now() - startedAt };
  }

  if (isOfflineMode({ env, offline: opts.offline, configOffline: opts.configOffline })) {
    return {
      ...baseRecord,
      status: 'skipped',
      severity: 'info',
      offline: true,
      error: null,
      note: 'Skipped stdio MCP live probe because offline mode is active',
      skippedReason: 'offline-mode',
      latencyMs: Date.now() - startedAt,
    };
  }

  if (server.workspaceScoped && opts.allowWorkspaceMcp === false) {
    return {
      ...baseRecord,
      workspaceScoped: true,
      status: 'skipped',
      severity: 'info',
      error: null,
      note: 'Skipped workspace/repo-scoped MCP server for safety. Re-run with --live --allow-workspace-mcp to opt in.',
      skippedReason: 'workspace-opt-in-required',
      latencyMs: Date.now() - startedAt,
    };
  }

  // Check raw relative cwd before expanding env placeholders so non-opted-in configs never expand ambient env.
  if (typeof server.cwd === 'string' && server.cwd.trim() && !server.workspaceScoped && !allowWorkspaceMcp) {
    const rawTrimCwd = server.cwd.trim();
    if (!rawTrimCwd.includes('${') && !rawTrimCwd.includes('{env:')) {
      const preExpandedCwd = homeDir ? expandHomePath(rawTrimCwd, homeDir) : rawTrimCwd;
      if (!isAbsolutePathAnyPlatform(preExpandedCwd)) {
        return {
          ...baseRecord,
          workspaceScoped: true,
          status: 'skipped',
          severity: 'info',
          error: null,
          note: 'Skipped MCP server with relative working directory for safety. Re-run with --live --allow-workspace-mcp to opt in.',
          skippedReason: 'workspace-opt-in-required',
          latencyMs: Date.now() - startedAt,
        };
      }
    }
  }

  // Single-pass expansion covering command, args, env, url, headers, cwd (never runs on skipped workspace configs).
  const effectiveServer = expandMcpServerPlaceholders(server, env);
  const cwdRes = resolveStdioChildCwd(effectiveServer, baseRecord, {
    homeDir,
    cwd: opts.cwd,
    allowWorkspaceMcp,
    startedAt,
  });
  if (!cwdRes.ok) return cwdRes.earlyResult;
  const childCwd = cwdRes.childCwd;

  const resolvedExe = isRealSpawn
    ? resolveStdioExecutable(effectiveServer, {
        homeDir,
        cwd: opts.cwd,
        env,
        trustedBaseDir: childCwd,
        allowWorkspaceMcp,
      })
    : {
        ok: Boolean(effectiveServer.command),
        command: effectiveServer.command || null,
        prefixArgs: [],
        error: effectiveServer.command ? null : 'Missing MCP server command',
        workspaceBlocked: false,
      };

  if (!resolvedExe.ok || !resolvedExe.command) {
    if (resolvedExe.workspaceBlocked) {
      return {
        ...baseRecord,
        workspaceScoped: true,
        status: 'skipped',
        severity: 'info',
        error: null,
        note: 'Skipped MCP server whose executable resolves inside the workspace. Re-run with --live --allow-workspace-mcp to opt in.',
        skippedReason: 'workspace-opt-in-required',
        latencyMs: Date.now() - startedAt,
      };
    }
    return {
      ...baseRecord,
      status: 'error',
      severity: 'error',
      error: resolvedExe.error || 'Command not found',
      latencyMs: Date.now() - startedAt,
    };
  }

  const spawnArgs = [...resolvedExe.prefixArgs, ...(Array.isArray(effectiveServer.args) ? effectiveServer.args : [])];
  const childEnv = buildSafeMcpChildEnv(env, effectiveServer.env, effectiveServer.envVars, {
    stripWorkspacePath: !allowWorkspaceMcp && !effectiveServer.workspaceScoped,
    cwd: opts.cwd,
    homeDir,
    skipEnvExpansion: true,
  });

  const context = {
    command: resolvedExe.command,
    spawnArgs,
    childCwd,
    childEnv,
    effectiveServer,
    baseRecord,
    startedAt,
    timeoutMs,
    warnTokens,
    errorTokens,
    appVersion,
    homeDir,
    abortSignal,
    spawnFn,
    onSpawn: opts.onSpawn,
    isRealSpawn,
  };
  const { retryLegacy, ...result } = await runStdioHandshake(context);
  // Strict legacy servers may close immediately on any pre-initialize message.
  // Retry once after teardown, with the same trusted command, environment and deadline.
  const remaining = timeoutMs - (Date.now() - startedAt);
  if (!retryLegacy || remaining <= 0 || abortSignal?.aborted) return result;
  return runStdioHandshake({ ...context, legacyOnly: true, timeoutMs: remaining });
}

// No endpoint, command, path, credentials or timeout comes from a tools/call argument.
import { HARNESS_CATALOG } from './catalog.js';
import { createLinkedTimeoutController, isOfflineMode } from './net.js';
import { loadConfigStrict } from './config.js';
import { resolveLocalPathSafe } from './ecosystem/shared.js';
import { expandMcpServerPlaceholders } from './probes/env.js';
import { isWorkspaceScopedMcp } from './probes/shared.js';

const inputSchema = { type: 'object', properties: {}, additionalProperties: false };
export const LIVE = {
  name: 'hm_doctor_live', title: 'Live Doctor checks',
  description: 'Probe up to eight global HTTP(S) MCP registrations and check local auth health. Returns counts only.',
  inputSchema, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
};
export const REFRESH = {
  name: 'hm_refresh_versions', title: 'Refresh harness versions',
  description: 'Check upstream versions for built-in harnesses and update the local version cache.',
  inputSchema, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
};

/** @param {string} path */
function localDirectory(path) {
  const resolved = resolveLocalPathSafe(path, { rejectProtectedAuth: false });
  if (!resolved.ok || !resolved.isDirectory) throw new Error('Invalid live probe directory.');
  return resolved.path;
}

/**
 * Check both the server directory and the original workspace of a troubleshooting
 * session. Never expand environment references in a workspace registration.
 * @param {any} probes
 * @param {Record<string, any>} options
 * @param {Record<string, any>} opts
 * @param {string} homeDir
 */
function liveTargets(probes, options, opts, homeDir) {
  const cwd = localDirectory(options.cwd ?? options.handlerDeps?.getCwd?.() ?? process.cwd());
  const session = options.session;
  const origin = session?.active && session.meta?.triggerScope === 'workspace'
    ? localDirectory(session.meta.originCwd) : null;
  const scope = { ...opts, homeDir, cwd, allowWorkspaceMcp: false, runCliAuthProbes: false };
  // In a session, discover only host configs, avoiding reads in the scratch directory.
  const targets = probes.collectLiveMcpTargets(session ? { ...scope, cwd: null } : scope);
  const workspace = target => isWorkspaceScopedMcp(target, cwd, homeDir) ||
    (origin && isWorkspaceScopedMcp(target, origin, homeDir));
  const servers = [];
  for (const target of targets) {
    if (target.scope !== 'global' || target.disabled || target.enabled === false || target.notApproved ||
        target.unsupportedConfig || target.configUnreadableReason || !['http', 'sse'].includes(target.transport) ||
        workspace(target)) continue;
    const expanded = expandMcpServerPlaceholders(target, opts.env);
    if (workspace(expanded) || !/^https?:\/\//i.test(expanded.url?.trim())) continue;
    if (servers.length === 8) return { scope, servers, truncated: true };
    servers.push(expanded);
  }
  return { scope, servers, truncated: false };
}

/**
 * Check offline policy on each call, including calls with injected handlers. Do not pass
 * offline:false to the network layer: that would override the CLI and environment kill switches.
 * @param {string} name
 * @param {Record<string, any>} options
 * @param {string} homeDir
 * @param {(key: string) => Promise<any>} load
 * @param {Function | null} override
 */
export function networkHandler(name, options, homeDir, load, override) {
  const run = async (args, { signal, progress }) => {
    signal.throwIfAborted();
    const env = options.env ?? process.env;
    const offline = new Error('Network tools are disabled in offline mode or when config is unreadable.');
    if (options.offline === true) throw offline;
    let config;
    try {
      config = (options.handlerDeps?.loadConfig ?? loadConfigStrict)();
    } catch {
      throw offline;
    }
    const configOffline = config?.offlineMode;
    if (!config || isOfflineMode({ env, configOffline })) throw offline;
    const deadline = createLinkedTimeoutController(15_000, signal);
    const opts = { signal: deadline.signal, timeoutMs: 3000, env, configOffline };
    try {
      opts.signal.throwIfAborted();
      if (override) return await override(args, { signal: opts.signal, progress });
      if (name === REFRESH.name) {
        const versions = await load('versions');
        const rows = HARNESS_CATALOG
          .filter(h => h.latestSource && h.latestSource.type !== 'none')
          .map(({ id, latestSource }) => ({ id, latestSource }));
        opts.signal.throwIfAborted();
        const checked = await versions.checkLatestVersions(rows, { ...opts, force: true, includeStars: false });
        opts.signal.throwIfAborted();
        if (checked.versionCachePersisted === false) throw new Error('Version cache update failed.');
        const refreshed = checked.filter(row => row.latestCheckStatus === 'fresh').length;
        return { total: checked.length, refreshed, failed: checked.length - refreshed };
      }

      const probes = await load('liveProbes');
      opts.signal.throwIfAborted();
      progress(0);
      const { scope, servers, truncated } = liveTargets(probes, options, opts, homeDir);
      opts.signal.throwIfAborted();
      progress(1);
      const { summary } = await probes.runDoctorLiveProbes({ ...scope, servers, appVersion: options.appVersion });
      opts.signal.throwIfAborted();
      progress(2);
      return { summary, truncated };
    } catch {
      if (deadline.isTimedOut()) throw new Error('Network tool timed out.');
      if (signal.aborted) throw new Error('Cancelled by client');
      // A transport error may include a complete URL or config path.
      throw new Error(name === REFRESH.name ? 'Version refresh failed.' : 'Live Doctor checks failed.');
    } finally {
      deadline.cleanup();
    }
  };

  if (name !== REFRESH.name) return run;
  // Serialize full refreshes: an older cache fallback must never overwrite a newer result.
  /** @type {Promise<unknown>} */
  let pending = Promise.resolve();
  return (args, ctx) => {
    const next = pending.then(() => run(args, ctx));
    pending = next.catch(() => undefined);
    return next;
  };
}

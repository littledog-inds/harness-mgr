import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { isOfflineMode } from './net.js';
import {
  APPDATA,
  HOME,
  LOCAL_APPDATA,
  buildEcosystemWorkerEnv,
  createEmptyEcosystemResult,
  extractCloneableEcosystemWorkerOpts,
  reconstructWorkerError,
} from './ecosystem/shared.js';
import { scanHarnessConfigsAndMcps } from './ecosystem/mcp.js';
import { scanRulesFiles } from './ecosystem/rules.js';
import { scanHooksAndPlugins } from './ecosystem/hooks.js';
import { resolveHermesHome } from './ecosystem/hooks-hermes.js';
import { scanSkills } from './ecosystem/skills.js';
import { scanLsps } from './ecosystem/lsps.js';
import { scanStatuslines } from './statusline/scan.js';
import { createLspUpdateTargetResolver } from './update-targets.js';
import { resolveWorkspaceCwd } from './wsl-workspace.js';

export {
  isProtectedAuthFile,
  isUnparsedCommandString,
  resolveCommandOnPath,
  resolveSafeDiffReadPath,
  sanitizeDisplayUrl,
  stripJsoncComments,
} from './ecosystem/shared.js';
export {
  MCP_CAPABLE_HARNESS_IDS,
  canonicalizeMcpName,
  extractJsonMcpServers,
  groupMcpServers,
  parseTomlMcpServers,
  parseYamlMcpServers,
} from './ecosystem/mcp.js';
export { scanRulesFiles } from './ecosystem/rules.js';
export { scanHooksAndPlugins } from './ecosystem/hooks.js';
export { scanStatuslines } from './statusline/scan.js';
export { parseSkillFrontmatter, resolveSkillByQuery } from './ecosystem/skills.js';
export {
  buildTrustedLspBinDirsSet,
  getLspExtraBinDirs,
  probeLspVersionsAsync,
  scanLsps,
} from './ecosystem/lsps.js';
export { previewEcosystemItem } from './ecosystem/preview.js';

/**
 * Scan harness configs/auth status (no secrets printed), MCP servers across tools, rules files, LSPs, and installed skills.
 */
export function scanEcosystem(opts = {}) {
  const home = opts.homeDir || HOME;
  const appData = opts.appDataDir || (opts.homeDir ? path.join(home, 'AppData', 'Roaming') : APPDATA);
  const localAppData = opts.localAppDataDir || (opts.homeDir ? path.join(home, 'AppData', 'Local') : LOCAL_APPDATA);
  // A sandboxed homeDir reads HERMES_HOME only from opts.env, never from the real environment.
  const hermesHome = resolveHermesHome({
    home,
    localAppData,
    env: opts.homeDir ? opts.env || null : opts.env || process.env,
  });

  const wslOpts = {
    ...(typeof opts.isWsl === 'boolean' ? { isWsl: opts.isWsl } : {}),
    ...(opts.platform ? { platform: opts.platform } : {}),
    ...(opts.env ? { env: opts.env } : {}),
  };
  const workspaceCwd = resolveWorkspaceCwd(opts.cwd !== undefined ? opts.cwd : process.cwd(), wslOpts);

  // 1 & 2. Harness Config & Auth readiness + MCP Server Inventory across harnesses & desktop apps
  const { configs, mcpServers, mcpGroups } = scanHarnessConfigsAndMcps({ home, appData, hermesHome, isDefaultHomeDir: !opts.homeDir, opts });

  // 3. Skills Inventory across global & workspace roots (with hash/duplicate & version provenance)
  const skills = scanSkills({ home, hermesHome, cwd: workspaceCwd, ...wslOpts });

  // 4. Language Servers (LSPs) across PATH, common tool bins, and harness LSP configs
  const lsps = scanLsps({
    registry: opts.registry,
    pathEnv: opts.pathEnv,
    pathExt: opts.pathExt,
    ...(opts.opencodeConfigPath ? { opencodeConfigPath: opts.opencodeConfigPath } : {}),
    homeDir: home,
    cwd: workspaceCwd,
    allowCwdPath: opts.allowCwdPath,
    cacheDir: opts.cacheDir,
    probeVersions: Boolean(opts.probeLspVersions ?? opts.probeVersions),
    useVersionCache: opts.useVersionCache,
    skipCacheWrite: opts.skipCacheWrite,
    allowUntrustedProbes: opts.allowUntrustedProbes,
    versionTimeoutMs: opts.versionTimeoutMs,
    probeDeadlineMs: opts.probeDeadlineMs,
    _probeDeadlineMs: opts._probeDeadlineMs,
    ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
    ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
    ...wslOpts,
    spawnSync: opts.spawnSync,
  });
  if (opts.includeLspUpdateTargets) {
    const resolveTarget = createLspUpdateTargetResolver(opts);
    for (const lsp of lsps) lsp.updateTarget = resolveTarget(lsp);
  }

  // 5. Global & workspace agent rules/instructions files
  const rules = scanRulesFiles({ homeDir: opts.homeDir, cwd: workspaceCwd, ...wslOpts });

  // 6. Read-only, secret-redacted harness hooks, plugins, custom commands, agents & statuslines (#83)
  const hooks = scanHooksAndPlugins({ homeDir: home, cwd: workspaceCwd, hermesHome, ...wslOpts });

  // 7. Statuslines across Claude Code, Codex, Gemini CLI, OpenCode, and Hermes (#667)
  let statuslines = [];
  try {
    statuslines = scanStatuslines({
      ...(opts.homeDir ? { homeDir: home } : {}),
      cwd: workspaceCwd,
      hermesHome,
      ...wslOpts,
      ...(opts.pathEnv !== undefined ? { pathEnv: opts.pathEnv } : {}),
      ...(opts.pathExt ? { pathExt: opts.pathExt } : {}),
    });
  } catch {
    statuslines = [];
  }

  return { configs, mcpServers, mcpGroups, skills, lsps, rules, hooks, statuslines };
}

const ECOSYSTEM_WORKER_URL = new URL('./ecosystem-worker.js', import.meta.url);

function runEcosystemScanFallback(opts, signal, deadlineMs = 0) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted || (deadlineMs > 0 && Date.now() >= deadlineMs)) {
      resolve(createEmptyEcosystemResult());
      return;
    }

    let settled = false;
    let immediateHandle = null;
    let timeoutHandle = null;

    const cleanup = () => {
      if (immediateHandle !== null) {
        clearImmediate(immediateHandle);
        immediateHandle = null;
      }
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      if (signal) {
        try {
          signal.removeEventListener?.('abort', onAbort);
        } catch { /* Best-effort abort listener cleanup */ }
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(createEmptyEcosystemResult());
    };

    if (signal) {
      signal.addEventListener?.('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
    }

    if (deadlineMs > 0) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        onAbort();
        return;
      }
      timeoutHandle = setTimeout(() => {
        onAbort();
      }, remainingMs);
    }

    immediateHandle = setImmediate(() => {
      if (settled) return;
      settled = true;
      immediateHandle = null;
      cleanup();
      if (signal?.aborted || (deadlineMs > 0 && Date.now() >= deadlineMs)) {
        resolve(createEmptyEcosystemResult());
        return;
      }
      try {
        let effectiveOpts = opts;
        if (deadlineMs > 0 && opts && typeof opts === 'object') {
          effectiveOpts = Object.create(opts);
          effectiveOpts._probeDeadlineMs = deadlineMs;
        }
        const res = scanEcosystem(effectiveOpts);
        if (signal?.aborted || (deadlineMs > 0 && Date.now() >= deadlineMs)) {
          resolve(createEmptyEcosystemResult());
          return;
        }
        resolve(res);
      } catch (err) {
        reject(err);
      }
    });
  });
}

/**
 * Offload `scanEcosystem()` to a short-lived worker thread so large workspaces and slow
 * filesystems do not block the main TUI event loop. Supports AbortSignal cancellation and
 * falls back to `setImmediate` + `scanEcosystem()` when non-cloneable options are passed or
 * Worker construction fails in a restricted environment.
 * @param {Record<string, any>} [opts]
 */
export async function scanEcosystemAsync(opts = {}) {
  const rawOpts = opts && typeof opts === 'object' ? opts : {};
  const signal = rawOpts.signal || null;
  if (signal?.aborted) {
    return createEmptyEcosystemResult();
  }

  const timeoutMs =
    Number.isFinite(rawOpts.timeoutMs) && rawOpts.timeoutMs > 0
      ? Math.trunc(rawOpts.timeoutMs)
      : 0;
  const deadlineMs = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
  const workerFactory = typeof rawOpts.workerFactory === 'function' ? rawOpts.workerFactory : null;

  const { cloneable, workerOpts } = extractCloneableEcosystemWorkerOpts(rawOpts);
  if (!cloneable) {
    return runEcosystemScanFallback(rawOpts, signal, deadlineMs);
  }
  // Resolve effective offline mode on the main thread so the worker inherits live CLI/config
  // offline toggles even when `workerOpts.configOffline` was captured with a main-thread gen.
  workerOpts.offline = isOfflineMode({
    env: rawOpts.env || process.env,
    offline: rawOpts.offline,
    configOffline: rawOpts.configOffline,
  });
  delete workerOpts.configOffline;

  let worker = null;
  let timer = null;
  let onAbort = null;
  let onWorkerError = null;
  let onWorkerExitOnce = null;
  let workerExited = false;
  let shouldFallback = false;

  const detachWorkerLifecycleListeners = (target) => {
    if (!target) return;
    if (onWorkerError) {
      target.off?.('error', onWorkerError);
      onWorkerError = null;
    }
    if (onWorkerExitOnce) {
      target.off?.('exit', onWorkerExitOnce);
      onWorkerExitOnce = null;
    }
  };

  const terminateWorkerSafely = async () => {
    if (!worker) return;
    const target = worker;
    worker = null;
    try {
      if (!workerExited) {
        await target.terminate?.();
      }
    } catch {
      // Ignore termination errors
    } finally {
      detachWorkerLifecycleListeners(target);
    }
  };

  try {
    try {
      const workerLaunchOpts = { workerData: workerOpts, env: buildEcosystemWorkerEnv() };
      worker = workerFactory
        ? workerFactory(ECOSYSTEM_WORKER_URL, workerLaunchOpts)
        : new Worker(ECOSYSTEM_WORKER_URL, workerLaunchOpts);
    } catch {
      shouldFallback = true;
    }

    if (shouldFallback || !worker || typeof worker.on !== 'function') {
      await terminateWorkerSafely();
      return await runEcosystemScanFallback(rawOpts, signal, deadlineMs);
    }

    const outcome = await new Promise((resolve) => {
      let settled = false;

      const finish = (status, payload) => {
        if (settled) return;
        settled = true;
        worker?.off?.('message', onMessage);
        worker?.off?.('messageerror', onMessageError);
        worker?.off?.('exit', onExit);
        // A crashed scan worker goes to the local error journal (#675) before the caller sees the result, so a
        // one-shot CLI run cannot exit first. Loaded lazily, never inside the worker itself.
        if (status === 'worker-error' && payload) {
          import('./error-journal.js')
            .then((m) => m.recordError(payload, { kind: 'worker-crash', source: 'worker', subcommand: 'ecosystem' }))
            .catch(() => {})
            .finally(() => resolve({ status, payload }));
          return;
        }
        resolve({ status, payload });
      };

      const onMessage = (msg) => {
        if (signal?.aborted) {
          finish('aborted', null);
          return;
        }
        if (msg && typeof msg === 'object' && msg.ok === true) {
          finish('ok', msg.result);
        } else if (msg && typeof msg === 'object' && msg.ok === false) {
          finish('scan-error', reconstructWorkerError(msg.error));
        } else {
          finish('worker-error', new Error('Unexpected message from ecosystem worker'));
        }
      };

      const onMessageError = (err) => {
        finish('worker-error', err);
      };

      onWorkerError = (err) => {
        finish('worker-error', err);
      };

      const onExit = (code) => {
        workerExited = true;
        if (signal?.aborted) {
          finish('aborted', null);
          return;
        }
        if (code !== 0) {
          finish('worker-error', new Error(`Ecosystem worker exited with code ${code}`));
        } else {
          finish('worker-error', new Error('Ecosystem worker exited without sending a result'));
        }
      };

      onAbort = () => {
        finish('aborted', null);
      };

      onWorkerExitOnce = () => {
        workerExited = true;
      };

      worker.once?.('exit', onWorkerExitOnce);
      worker.on('message', onMessage);
      worker.on('messageerror', onMessageError);
      worker.on('error', onWorkerError);
      worker.on('exit', onExit);

      if (signal) {
        signal.addEventListener?.('abort', onAbort, { once: true });
        if (signal.aborted) {
          finish('aborted', null);
          return;
        }
      }

      if (deadlineMs > 0) {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          finish('timeout', null);
          return;
        }
        timer = setTimeout(() => {
          finish('timeout', null);
        }, remainingMs);
      }
    });

    if (outcome.status === 'aborted' || outcome.status === 'timeout') {
      await terminateWorkerSafely();
      return createEmptyEcosystemResult();
    }

    if (outcome.status === 'ok') {
      await terminateWorkerSafely();
      return outcome.payload;
    }

    if (outcome.status === 'scan-error') {
      await terminateWorkerSafely();
      throw outcome.payload;
    }

    // Worker startup/runtime failure in a restricted environment -> terminate and fall back cleanly.
    await terminateWorkerSafely();
    if (signal?.aborted || (deadlineMs > 0 && Date.now() >= deadlineMs)) {
      return createEmptyEcosystemResult();
    }
    return await runEcosystemScanFallback(rawOpts, signal, deadlineMs);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (signal && onAbort) {
      try {
        signal.removeEventListener?.('abort', onAbort);
      } catch { /* Best-effort abort listener cleanup */ }
      onAbort = null;
    }
    await terminateWorkerSafely();
  }
}

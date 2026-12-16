// @ts-check
// CLI handler for `hm repro <capture|inspect|apply>` (#1070).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { c, cErr } from '../ansi.js';
import { loadConfigReadOnly } from '../config.js';
import { isOfflineMode } from '../net.js';
import { resolveAuthoritativeWindowsSystemRoot } from '../platform.js';
import { captureReproBundle } from '../repro/capture.js';
import { inspectReproBundle } from '../repro/inspect.js';
import {
  prepareReproSandbox,
  runReproSandboxExec,
  runReproSandboxShell,
} from '../repro/sandbox.js';
import { CliError, cleanSingleLine, findCommandSpec, isAbortError, raceWithAbort, throwIfAborted } from './shared.js';

/**
 * Quote a filesystem path safely for display in copy-paste shell hints (POSIX single-quoting prevents `$` / backtick expansion).
 *
 * @param {string} rawPath
 * @returns {string}
 */
function quoteShellDisplayArg(rawPath) {
  const clean = cleanSingleLine(rawPath);
  if (process.platform === 'win32') return `'${clean.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
  return `'${clean.replace(/'/g, "'\\''")}'`;
}

/**
 * Format a compact UTC timestamp slug (`YYYYMMDD-HHMMSS`) for default bundle names.
 *
 * @returns {string}
 */
function timestampSlug() {
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `${ts}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * Split `ctx.rawArgs` around the POSIX `--` delimiter so `--exec -- <hm-args...>` preserves every child flag verbatim.
 *
 * @param {string[]} rawArgs
 * @returns {{ hasDoubleDash: boolean, afterDoubleDash: string[] }}
 */
export function extractExecPassthroughArgs(rawArgs) {
  if (!Array.isArray(rawArgs)) return { hasDoubleDash: false, afterDoubleDash: [] };
  const idx = rawArgs.indexOf('--');
  if (idx === -1) return { hasDoubleDash: false, afterDoubleDash: [] };
  return { hasDoubleDash: true, afterDoubleDash: rawArgs.slice(idx + 1) };
}

/**
 * Handle `hm repro capture`.
 *
 * @param {any} ctx
 */
async function runReproCapture(ctx) {
  const { flags, signal } = ctx;
  throwIfAborted(signal);
  const online = flags.has('--online');
  const singleFile = flags.has('--single-file');
  const includeConfigs = !flags.has('--no-configs');
  const includeDoctor = !flags.has('--no-doctor');
  const failedOnly = flags.has('--failed-only');
  const isJson = flags.has('--json');

  const cfg = loadConfigReadOnly();
  if (
    online &&
    isOfflineMode({
      ...(flags.has('--offline') ? { offline: true } : {}),
      configOffline: cfg.offlineMode,
    })
  ) {
    throw new CliError('Options `--online` and `--offline` (or `HM_OFFLINE=1` / `config.offlineMode`) cannot be combined.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
    });
  }

  const outPath =
    ctx.cliOutPath ||
    ctx.cliSavePath ||
    (singleFile ? `hm-repro-${timestampSlug()}.hm-repro.json` : `hm-repro-${timestampSlug()}`);

  const offline = !online;
  const [{ scanHostHarnesses }, { scanInstalledUtilitiesAsync }, { scanDesktopApps }, { scanEcosystemAsync }, { getActiveRegistry }] =
    await Promise.all([
      import('../scanner.js'),
      import('../utilities.js'),
      import('../desktop.js'),
      import('../ecosystem.js'),
      import('../registry.js'),
    ]);
  throwIfAborted(signal);
  const readOnlyRegistry = getActiveRegistry({ readOnly: true });

  const [harnessRes, utilities, desktopApps, ecosystem] = await raceWithAbort(
    Promise.all([
      scanHostHarnesses({ signal, offline, discoveryRoots: ctx.discoveryRoots, skipCacheWrite: true }),
      scanInstalledUtilitiesAsync({ probeVersions: true, signal, offline, skipCacheWrite: true, registry: readOnlyRegistry }),
      scanDesktopApps({ signal, registryApps: readOnlyRegistry?.desktopApps }),
      scanEcosystemAsync({ signal, offline, skipCacheWrite: true }),
    ]),
    signal
  );

  const harnesses = Array.isArray(harnessRes?.harnesses) ? harnessRes.harnesses : [];
  if (online) {
    const [{ checkLatestVersions }, { checkUtilityLatestVersions }] = await Promise.all([
      import('../versions.js'),
      import('../utilities.js'),
    ]);
    await raceWithAbort(
      Promise.all([
        checkLatestVersions(harnesses, { signal, skipCacheWrite: true }).catch(() => {}),
        checkUtilityLatestVersions(Array.isArray(utilities) ? utilities : [], { signal, skipCacheWrite: true }).catch(() => {}),
      ]),
      signal
    );
  }
  let diagnostics = null;
  if (includeDoctor) {
    try {
      const { runDoctorDiagnostics } = await import('../doctor/diagnostics.js');
      diagnostics = await raceWithAbort(
        Promise.resolve(
          runDoctorDiagnostics({
            harnesses,
            artifacts: Array.isArray(harnessRes?.artifacts) ? harnessRes.artifacts : [],
            utilities: Array.isArray(utilities) ? utilities : [],
            desktopInfo: desktopApps,
            detectDesktopApps: true,
            ecosystem,
            offline,
            signal,
          })
        ),
        signal
      );
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
      diagnostics = { failed: true, error: err?.message || String(err), issues: [] };
    }
  }

  let wslDistros = [];
  if (process.platform === 'win32') {
    const sysRoot = resolveAuthoritativeWindowsSystemRoot();
    const wslExe = sysRoot ? path.join(sysRoot, 'System32', 'wsl.exe') : '';
    if (wslExe && fs.existsSync(wslExe)) {
      try {
        const { listWslDistros } = await import('../wsl.js');
        const wslInfo = await raceWithAbort(listWslDistros({ signal, wslExe }), signal);
        if (wslInfo?.available && Array.isArray(wslInfo.distros)) wslDistros = wslInfo.distros;
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) throw err;
        wslDistros = [];
      }
    }
  }
  throwIfAborted(signal);

  let res;
  try {
    res = await captureReproBundle({
      inventory: { harnesses, utilities, desktopApps, ecosystem, wslDistros },
      diagnostics,
      outPath,
      singleFile,
      includeConfigs,
      includeDoctor,
      failedOnly,
      online,
      note: ctx.cliNote || null,
      signal,
    });
  } catch (err) {
    throw new CliError(err?.message || String(err), {
      exitCode: err?.code === 'EINVAL' ? 2 : 1,
      code: err?.code || 'REPRO_CAPTURE_FAILED',
    });
  }

  if (isJson) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          format: res.format,
          path: res.path,
          componentCount: res.componentCount,
          configCount: res.configCount,
          skippedSensitiveCount: res.skippedSensitiveCount,
          sha256: res.sha256,
        },
        null,
        2
      )
    );
    return;
  }

  const safePath = cleanSingleLine(res.path);
  const quotedPath = quoteShellDisplayArg(res.path);
  const shellLabel = process.platform === 'win32' ? ' (PowerShell)' : '';
  console.log(`${c.green('Captured redacted repro bundle:')} ${safePath}`);
  console.log(
    `  format: ${cleanSingleLine(res.format)} | components: ${res.componentCount} | configs: ${res.configCount} | skipped sensitive: ${res.skippedSensitiveCount}`
  );
  console.log(`  inspect${shellLabel}: hm repro inspect ${quotedPath}`);
  console.log(`  replay${shellLabel}:  hm repro apply ${quotedPath} --sandbox --exec -- status --json`);
}

/**
 * Handle `hm repro inspect <bundle-path>`.
 *
 * @param {any} ctx
 * @param {string | undefined} bundlePath
 */
function runReproInspect(ctx, bundlePath) {
  if (!bundlePath) {
    throw new CliError('Missing required `<bundle-path>` for `hm repro inspect`.', {
      exitCode: 2,
      code: 'MISSING_ARGUMENT',
      usage: 'hm repro inspect <bundle-path> [--json]',
    });
  }
  const res = inspectReproBundle(bundlePath);
  const { _bundle: _ignored, ...publicRes } = res;
  process.exitCode = publicRes.ok ? 0 : 1;

  if (ctx.flags.has('--json')) {
    console.log(JSON.stringify(publicRes, null, 2));
    return;
  }

  const badge = publicRes.ok ? c.green('VALID') : c.red('INVALID');
  console.log(`${c.bold('Repro Bundle:')} ${badge} (${cleanSingleLine(publicRes.format)}) ${cleanSingleLine(publicRes.path)}`);
  if (publicRes.host) {
    console.log(
      `  host: ${cleanSingleLine(publicRes.host.platform || 'unknown')}/${cleanSingleLine(publicRes.host.arch || 'unknown')} | hm ${cleanSingleLine(publicRes.hmVersion || 'unknown')} | components: ${publicRes.componentCount} | configs: ${publicRes.configCount} | shadows: ${publicRes.shadowCount}`
    );
  }
  console.log(`  integrity: ${publicRes.integrityOk ? c.green('ok') : c.red('failed')} | secret scan: ${publicRes.secretScanClean ? c.green('clean') : c.yellow('warnings')}`);
  for (const w of publicRes.warnings || []) {
    console.log(`  ${c.yellow('warn:')} ${cleanSingleLine(w)}`);
  }
  for (const e of publicRes.errors || []) {
    console.log(`  ${c.red('error:')} ${cleanSingleLine(e)}`);
  }
}

/**
 * Handle `hm repro apply <bundle-path> --sandbox [...]`.
 *
 * @param {any} ctx
 * @param {string | undefined} bundlePath
 */
async function runReproApply(ctx, bundlePath) {
  const { flags, signal } = ctx;
  throwIfAborted(signal);

  if (!bundlePath) {
    throw new CliError('Missing required `<bundle-path>` for `hm repro apply`.', {
      exitCode: 2,
      code: 'MISSING_ARGUMENT',
      usage: 'hm repro apply <bundle-path> --sandbox [--dir <path>] [--simulate-host] [--exec -- <hm-args...>] [--shell] [--keep] [--json]',
    });
  }
  if (!flags.has('--sandbox')) {
    const runPrefix = process.platform === 'win32' ? 'Run (PowerShell):' : 'Run:';
    throw new CliError('`hm repro apply` requires `--sandbox` to prevent modifying the host environment.', {
      exitCode: 2,
      code: 'SANDBOX_REQUIRED',
      hint: `${runPrefix} hm repro apply ${quoteShellDisplayArg(bundlePath)} --sandbox --exec -- status`,
    });
  }
  const hasExec = flags.has('--exec');
  const hasShell = flags.has('--shell');
  if (hasExec && hasShell) {
    throw new CliError('Options `--exec` and `--shell` cannot be combined on `hm repro apply`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
    });
  }

  const { afterDoubleDash } = extractExecPassthroughArgs(ctx.rawArgs);
  if (hasExec && afterDoubleDash.length === 0) {
    throw new CliError('Option `--exec` requires child hm arguments after `--` (e.g. `--exec -- status --json`).', {
      exitCode: 2,
      code: 'MISSING_ARGUMENT',
    });
  }

  const isJson = flags.has('--json');
  let sandbox;
  try {
    sandbox = prepareReproSandbox(bundlePath, {
      dir: ctx.cliDir || null,
      simulateHost: flags.has('--simulate-host'),
      keep: flags.has('--keep'),
    });
  } catch (err) {
    throw new CliError(err?.message || String(err), {
      exitCode: err?.code === 'EINVAL' ? 2 : 1,
      code: err?.code || 'REPRO_SANDBOX_FAILED',
    });
  }

  if (sandbox.simulateHostAutoEnabled && !isJson) {
    process.stderr.write(
      `${cErr.yellow('Notice:')} Bundle platform (${cleanSingleLine(sandbox.hostPlatform || 'unknown')}) differs from host (${process.platform}); auto-enabled --simulate-host (${cleanSingleLine(path.basename(sandbox.overlayPath || 'overlay.json'))}).\n`
    );
  }

  try {
    if (hasExec) {
      const execRes = await runReproSandboxExec(sandbox, afterDoubleDash, {
        capture: isJson,
        signal,
      });
      process.exitCode = execRes.exitCode;
      if (isJson) {
        console.log(
          JSON.stringify(
            {
              ok: execRes.exitCode === 0,
              sandbox: {
                root: sandbox.keep ? sandbox.root : null,
                kept: sandbox.keep,
                shimCount: sandbox.shimCount,
                restoredConfigs: sandbox.restoredConfigs.length,
                simulateHost: sandbox.simulateHost,
                simulateHostAutoEnabled: sandbox.simulateHostAutoEnabled,
              },
              exec: {
                args: afterDoubleDash,
                exitCode: execRes.exitCode,
                stdout: execRes.stdout,
                stderr: execRes.stderr,
              },
            },
            null,
            2
          )
        );
      }
      return;
    }

    if (hasShell) {
      const shellRes = await runReproSandboxShell(sandbox, { signal });
      process.exitCode = shellRes.exitCode;
      return;
    }

    // Prepare-only invocation.
    const summary = {
      ok: true,
      sandbox: {
        root: sandbox.root,
        kept: sandbox.keep,
        cleanedUp: !sandbox.keep,
        shimCount: sandbox.shimCount,
        slotCount: sandbox.slotDirs.length,
        restoredConfigs: sandbox.restoredConfigs.length,
        simulateHost: sandbox.simulateHost,
        simulateHostAutoEnabled: sandbox.simulateHostAutoEnabled,
        overlayPath: sandbox.overlayPath,
      },
    };
    if (isJson) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(`${c.green('Prepared repro sandbox:')} ${sandbox.root} (${sandbox.shimCount} shim(s), ${sandbox.restoredConfigs.length} config(s))`);
      if (!sandbox.keep) {
        console.log(c.gray('Temporary sandbox will be removed on exit. Pass --keep, --dir <path>, --exec -- <args...>, or --shell to use it.'));
      }
    }
  } finally {
    if (!sandbox.keep) sandbox.remove();
  }
}

/**
 * Entry point for `hm repro <capture|inspect|apply>`.
 *
 * @param {any} ctx
 */
export async function cmdRepro(ctx) {
  const { positional, rawArgs, flags } = ctx;
  const sub = String(positional[0] || '').trim().toLowerCase();
  const { hasDoubleDash, afterDoubleDash } = extractExecPassthroughArgs(rawArgs);
  // Strip child args after `--` ONLY for `repro apply --exec`; preserve standard POSIX `--` end-of-options for `inspect` (e.g. `hm repro inspect -- -bundle`).
  const ownPositional =
    sub === 'apply' && flags.has('--exec') && hasDoubleDash
      ? positional.slice(0, Math.max(0, positional.length - afterDoubleDash.length))
      : positional;

  if (!sub) {
    throw new CliError('Missing subcommand for `hm repro`. Expected `capture`, `inspect`, or `apply`.', {
      exitCode: 2,
      code: 'MISSING_ARGUMENT',
      usage: findCommandSpec('repro')?.usage,
    });
  }

  switch (sub) {
    case 'capture':
      if (ownPositional.length > 1) {
        throw new CliError(`Unexpected argument "${cleanSingleLine(ownPositional[1])}" for \`hm repro capture\`.`, {
          exitCode: 2,
          code: 'UNEXPECTED_ARG',
        });
      }
      await runReproCapture(ctx);
      return;
    case 'inspect':
      if (ownPositional.length > 2) {
        throw new CliError(`Unexpected argument "${cleanSingleLine(ownPositional[2])}" for \`hm repro inspect\`.`, {
          exitCode: 2,
          code: 'UNEXPECTED_ARG',
        });
      }
      runReproInspect(ctx, ownPositional[1]);
      return;
    case 'apply':
      if (ownPositional.length > 2) {
        throw new CliError(`Unexpected argument "${cleanSingleLine(ownPositional[2])}" for \`hm repro apply\`.`, {
          exitCode: 2,
          code: 'UNEXPECTED_ARG',
        });
      }
      await runReproApply(ctx, ownPositional[1]);
      return;
    default:
      throw new CliError(`Unknown \`hm repro\` subcommand "${cleanSingleLine(sub)}". Expected \`capture\`, \`inspect\`, or \`apply\`.`, {
        exitCode: 2,
        code: 'UNKNOWN_SUBCOMMAND',
        usage: findCommandSpec('repro')?.usage,
      });
  }
}

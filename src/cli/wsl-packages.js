// @ts-check
/**
 * CLI handlers for `hm install <id> --wsl [distro]` and `hm update <id|--all> --wsl [distro]` (#638).
 *
 * Uses owning-manager dispatch (`classifyWslInstall` / `buildWslUpdate` via `scanWslDistro` and
 * `updateWslHarness`) and executes strictly against the target WSL distribution without touching
 * Windows host config, caches, backups, activity logs, or binaries.
 */

import { asciiVerbatim, asciiVerbatimData, c, cErr } from '../ansi.js';
import { HARNESS_CATALOG } from '../catalog.js';
import { resolveHarnessInstallSpec } from '../install-spec.js';
import { loadBundledRegistry } from '../registry.js';
import { isOfflineMode } from '../net.js';
import { getWslHarnessStatus, scanWslDistro } from '../wsl.js';
import { checkLatestVersions } from '../versions.js';
import { updateWslHarness } from '../updater.js';
import { parseUpdateTargetId } from '../update-target-id.js';
import { isKnownBackupHarness } from '../auto-backup.js';
import { inferWslInstallOwner, resolveWslForceReinstallCommand } from '../wsl-policy.js';
export { inferWslInstallOwner, resolveWslForceReinstallCommand };
import {
  WSL_POLICY_PRESERVING_UNSET_ARGS,
  buildIsolatedWslEnv,
  buildWslPackageInstallPrelude,
  readWslDistroConfig,
  recordWslGuestActivity,
  resolveTargetWslDistro,
  runWslBridgeCommand,
  runWslPreMutationBackup,
} from '../wsl-bridge.js';
import {
  CliError,
  cleanSingleLine,
  createAbortError,
  findCommandSpec,
  isDryRun,
  raceWithAbort,
  streamLineVerbatim,
  throwIfAborted,
  throwMissingArgumentError,
} from './shared.js';
import { isQuietMode } from './plain.js';

const HARNESS_ONLY_DISALLOWED_FLAGS = Object.freeze([
  '--harnesses',
  '--all-harnesses',
  '--no-configure',
  '--no-link',
  '--strategy',
]);

/**
 * Throw a standard offline error for WSL package install/update commands.
 * @param {'install' | 'update'} commandName
 * @param {Record<string, string | undefined>} [env]
 */
function requireOnlineWslPackageCommand(commandName, env = process.env) {
  if (!isOfflineMode({ env })) return;
  throw new CliError(`Cannot run \`hm ${commandName} --wsl\` while offline mode is active.`, {
    exitCode: 1,
    code: 'OFFLINE_MODE',
    hint: 'Disable offline mode (omit --offline, unset HM_OFFLINE, or run `hm config offline off`) and retry.',
  });
}

/**
 * Resolve the immutable built-in WSL install command for a catalog harness.
 * Never trusts arbitrary custom commands outside `HARNESS_CATALOG`.
 *
 * @param {Record<string, any>} entry
 * @returns {string | null}
 */
export function resolveWslHarnessInstallCommand(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (Array.isArray(entry.platforms) && !entry.platforms.includes('wsl')) return null;
  if (typeof entry.wslInstall === 'string' && entry.wslInstall.trim()) {
    return entry.wslInstall.trim();
  }
  const spec = resolveHarnessInstallSpec(entry, { platform: 'linux', brewCmd: null });
  return typeof spec?.label === 'string' && spec.label.trim() ? spec.label.trim() : null;
}

/**
 * Resolve a target ID for `hm install <id> --wsl [distro]` without touching host scans.
 *
 * @param {string} targetId
 * @param {Record<string, any> | null} [registry]
 * @returns {
 *   | { kind: 'harness', entry: Record<string, any>, command: string | null }
 *   | { kind: 'bridge', item: Record<string, any>, itemKind: string }
 *   | { kind: 'unsupported', item: Record<string, any>, reason: string }
 *   | { kind: 'unknown' }
 * }
 */
export function resolveWslCatalogTarget(targetId, registry = null) {
  const norm = String(targetId || '').trim().toLowerCase();
  if (!norm) return { kind: 'unknown' };

  const exactHarness = HARNESS_CATALOG.find((h) => h.id.toLowerCase() === norm);
  const aliasHarness =
    exactHarness ||
    HARNESS_CATALOG.find((h) => Array.isArray(h.commands) && h.commands.some((cName) => cName.toLowerCase() === norm));
  if (aliasHarness) {
    if (Array.isArray(aliasHarness.platforms) && !aliasHarness.platforms.includes('wsl')) {
      return { kind: 'unsupported', item: aliasHarness, reason: 'not supported in WSL' };
    }
    return { kind: 'harness', entry: aliasHarness, command: resolveWslHarnessInstallCommand(aliasHarness) };
  }

  const reg = registry || loadBundledRegistry();
  const apps = Array.isArray(reg?.apps) ? reg.apps : [];
  const matchedApp = apps.find(
    (a) =>
      String(a?.id || '').toLowerCase() === norm ||
      String(a?.id || '').toLowerCase().replace(/^app-/, '') === norm
  );
  if (matchedApp) {
    return { kind: 'unsupported', item: matchedApp, reason: 'desktop apps cannot be installed inside WSL' };
  }

  const bridgeLists = [
    ['mcp', Array.isArray(reg?.mcps) ? reg.mcps : []],
    ['skill', Array.isArray(reg?.skills) ? reg.skills : []],
    ['lsp', Array.isArray(reg?.lsps) ? reg.lsps : []],
    ['utility', Array.isArray(reg?.utilities) ? reg.utilities : []],
  ];
  for (const [itemKind, items] of bridgeLists) {
    const prefixRe = new RegExp(`^${itemKind === 'utility' ? 'util' : itemKind}-`);
    const found = /** @type {Record<string, any>[]} */ (items).find(
      (it) =>
        String(it?.id || '').toLowerCase() === norm ||
        String(it?.id || '').toLowerCase().replace(prefixRe, '') === norm ||
        (typeof it?.checkCmd === 'string' && it.checkCmd.toLowerCase() === norm) ||
        (Array.isArray(it?.altCmds) && it.altCmds.some((alt) => String(alt).toLowerCase() === norm))
    );
    if (found) {
      // Let the target WSL distro's own active registry decide Linux/WSL platform support for non-harness items.
      return { kind: 'bridge', item: found, itemKind: /** @type {string} */ (itemKind) };
    }
  }

  return { kind: 'unknown' };
}

/**
 * Create a streaming line handler honoring `--json` and `--quiet`, replacing the raw WSL
 * wrapper echo with the short package command label.
 * @param {{ isJson: boolean, quiet: boolean, commandLabel?: string | null }} opts
 */
function createWslStreamPrinter({ isJson, quiet, commandLabel = null }) {
  let sawErr = false;
  const onLine = (/** @type {unknown} */ line, /** @type {boolean | undefined} */ isErr, /** @type {Record<string, any> | undefined} */ meta) => {
    if (isJson || meta?.isFailureHint) return;
    if (meta?.isCommandEcho && commandLabel) {
      if (!quiet) console.log(`$ ${asciiVerbatim(cleanSingleLine(commandLabel))}`);
      return;
    }
    const text = streamLineVerbatim(line, meta);
    if (isErr) {
      sawErr = true;
      console.error(cErr.red(text));
    } else if (!quiet) {
      console.log(text);
    }
  };
  return { onLine, sawErr: () => sawErr };
}

/**
 * Load target WSL distro policy (`pinnedVersions`, `ignoredHarnesses`, `offlineMode`) read-only
 * and fail closed if the distro config exists but cannot be read or parsed, or if distro offlineMode is on.
 *
 * @param {'install' | 'update'} commandName
 * @param {string} distroName
 * @param {{ wslExe: string, env: Record<string, string | undefined>, signal: AbortSignal | null, deps: Record<string, any> | null }} opts
 */
async function loadAndEnforceWslDistroPolicy(commandName, distroName, { wslExe, env, signal, deps }) {
  const cfg =
    typeof deps?.loadWslDistroConfig === 'function'
      ? await deps.loadWslDistroConfig(distroName, { wslExe, env, signal })
      : await readWslDistroConfig(distroName, { wslExe, env, signal, execCapture: deps?.execCapture });
  throwIfAborted(signal);
  if (cfg && cfg.ok === false) {
    throw new CliError(
      `Refusing to run \`hm ${commandName} --wsl ${cleanSingleLine(distroName)}\`: could not read target WSL distro config (${cleanSingleLine(cfg.error || 'unreadable')}).`,
      {
        exitCode: 1,
        code: 'WSL_CONFIG_UNREADABLE',
        hint: `Inspect ~/.config/harness-mgr/config.json inside WSL distro "${cleanSingleLine(distroName)}" before retrying.`,
      }
    );
  }
  if (cfg?.offlineMode === true) {
    throw new CliError(
      `Cannot run \`hm ${commandName} --wsl\` while offline mode is active in WSL distro "${cleanSingleLine(distroName)}".`,
      {
        exitCode: 1,
        code: 'OFFLINE_MODE',
        hint: `Run \`hm config offline off\` inside WSL distro "${cleanSingleLine(distroName)}" and retry.`,
      }
    );
  }
  return cfg || { ok: true, pinnedVersions: {}, ignoredHarnesses: new Set(), offlineMode: false };
}

/**
 * Best-effort append of a WSL harness install/update entry inside the target WSL distro's own
 * guest activity log (never writes to the Windows host log).
 * @param {{ distroName: string, wslExe: string, entry: Record<string, any>, env: Record<string, string | undefined>, signal: AbortSignal | null, deps: Record<string, any> | null }} opts
 */
async function recordWslPackageActivity({ distroName, wslExe, entry, env, signal, deps }) {
  if (deps?.recordWslActivity === null) return;
  try {
    if (typeof deps?.recordWslActivity === 'function') {
      await deps.recordWslActivity({ distroName, wslExe, entry, env, signal });
      return;
    }
    await recordWslGuestActivity({ distroName, wslExe, entry, env, signal, execCapture: deps?.execCapture });
  } catch {
    // Best-effort guest activity logging must never fail an already-completed install or update.
  }
}

/**
 * Take a pre-mutation recovery snapshot inside the selected WSL distribution before updating
 * or force-reinstalling a harness, matching native `guardHarnessMutation` / `guardReinstall`.
 *
 * @param {Record<string, any>} ctx
 * @param {{ distroName: string, wslExe: string, action: 'install' | 'update', harnessIds: string[], env: Record<string, string | undefined>, signal: AbortSignal | null, deps: Record<string, any> | null }} opts
 * @returns {Promise<string | null>}
 */
async function guardWslHarnessMutation(ctx, { distroName, wslExe, action, harnessIds, env, signal, deps }) {
  throwIfAborted(signal);
  if (typeof deps?.preMutation === 'function') {
    const id = await deps.preMutation(ctx, action, harnessIds, { distro: distroName, wslExe });
    throwIfAborted(signal);
    return typeof id === 'string' ? id : null;
  }
  if (deps?.runWslPreMutationBackup === null) return null;
  const backupFn =
    typeof deps?.runWslPreMutationBackup === 'function'
      ? deps.runWslPreMutationBackup
      : runWslPreMutationBackup;
  if (!backupFn) return null;
  const res = await backupFn({
    distroName,
    wslExe,
    action,
    harnessIds,
    env,
    signal,
    hostBinPath: deps?.hostBinPath,
    execCapture: deps?.execCapture,
  });
  throwIfAborted(signal);
  if (res?.ok) return res.backupId ?? null;
  console.error(
    cErr.yellow(
      `Warning: pre-${action} backup failed in WSL (${cleanSingleLine(distroName)}): ${cleanSingleLine(res?.error || 'unknown error')}`
    )
  );
  return null;
}

/**
 * Scan one WSL distro without touching host cache or registry files.
 * @param {string} distroName
 * @param {{ signal: AbortSignal | null, wslExe: string, env: Record<string, string | undefined>, registry: Record<string, any>, deps: Record<string, any> | null }} opts
 */
async function scanDistroIsolated(distroName, { signal, wslExe, env, registry, deps }) {
  const scanFn = typeof deps?.scanWslDistro === 'function' ? deps.scanWslDistro : scanWslDistro;
  const scan = await raceWithAbort(
    scanFn(distroName, { signal, wslExe, env, offline: false, registry, execCapture: deps?.execCapture, skipCacheWrite: true }),
    signal
  );
  throwIfAborted(signal);
  if (!scan?.scanned) {
    throw new CliError(
      `Failed to inspect WSL distro "${cleanSingleLine(distroName)}": ${cleanSingleLine(scan?.error || 'unknown error')}`,
      { exitCode: 1, code: 'WSL_SCAN_FAILED', hint: "Verify the distro is accessible with `hm wsl --scan`." }
    );
  }
  return scan;
}

/**
 * Emit `hm install --wsl --dry-run` output.
 * @param {{ distroName: string, entry: Record<string, any>, existing: Record<string, any> | null, owner: string, command: string | null, manualNote: string | null, willSkip?: boolean, isJson: boolean, quiet: boolean }} opts
 */
function emitWslInstallDryRun({ distroName, entry, existing, owner, command, manualNote, willSkip = false, isJson, quiet }) {
  const effectiveCmd = willSkip ? null : command;
  const skipNote = willSkip ? `Already installed in WSL (${distroName}); pass --force to reinstall via ${owner}.` : null;
  const note = skipNote || manualNote;
  const payload = {
    ok: true,
    dryRun: true,
    wsl: true,
    distro: distroName,
    id: entry.id,
    name: entry.name,
    kind: 'harness',
    alreadyInstalled: Boolean(existing),
    ...(willSkip ? { skipped: true } : {}),
    owner,
    command: effectiveCmd,
    manual: !willSkip && !effectiveCmd,
    ...(note ? { note } : {}),
    ...(existing ? { binaryPath: existing.activePath || null, version: existing.installedVersion || null } : {}),
  };
  if (isJson) {
    console.log(JSON.stringify(payload, null, 2));
    return payload;
  }
  if (!quiet) {
    console.log(c.bold(`Dry-run preview for WSL (${cleanSingleLine(distroName)}) (no changes will be made):`));
    console.log(`  Item:    ${c.cyan(cleanSingleLine(entry.name))} (${cleanSingleLine(entry.id)})`);
    console.log(`  Distro:  ${c.cyan(cleanSingleLine(distroName))}`);
    console.log(`  Owner:   ${cleanSingleLine(owner)}`);
    if (existing) {
      console.log(`  Status:  ${c.green(`Already installed (${cleanSingleLine(existing.installedVersion || 'unknown')})`)}`);
    }
    if (willSkip) {
      console.log(`  Action:  ${c.yellow(`Skip (already installed; pass --force to reinstall via ${cleanSingleLine(owner)})`)}`);
    } else {
      console.log(`  Command: ${c.cyan(asciiVerbatim(effectiveCmd || 'Manual install/update required'))}`);
      if (note) console.log(`  Note:    ${c.yellow(asciiVerbatimData(cleanSingleLine(note)))}`);
    }
  }
  return payload;
}

/**
 * Emit already-installed skip response for `hm install --wsl` (without `--force`).
 * @param {{ distroName: string, entry: Record<string, any>, existing: Record<string, any>, owner: string, isJson: boolean, quiet: boolean }} opts
 */
function emitWslAlreadyInstalled({ distroName, entry, existing, owner, isJson, quiet }) {
  const version = existing.installedVersion && existing.installedVersion !== 'unknown' ? existing.installedVersion : null;
  const payload = {
    ok: true,
    wsl: true,
    distro: distroName,
    id: entry.id,
    name: entry.name,
    alreadyInstalled: true,
    skipped: true,
    owner,
    binaryPath: existing.activePath || null,
    version,
    hint: `Pass --force to reinstall via ${owner}.`,
  };
  if (isJson) {
    console.log(JSON.stringify(payload, null, 2));
  } else if (!quiet) {
    const details = [existing.activePath, owner, version ? `v${version}` : null]
      .filter(Boolean)
      .map((s) => cleanSingleLine(String(s)))
      .join(', ');
    console.log(
      c.green(`${cleanSingleLine(entry.name)} is already installed in WSL (${cleanSingleLine(distroName)})${details ? ` (${details})` : ''}.`)
    );
    console.log(`Skipped. Run ${c.bold(`hm install ${cleanSingleLine(entry.id)} --wsl ${cleanSingleLine(distroName)} --force`)} to reinstall.`);
  }
  return payload;
}

/**
 * Re-scan target WSL distro after install to verify executable presence and detected owner.
 * @param {{ distroName: string, entryId: string, owner: string, signal: AbortSignal | null, wslExe: string, env: Record<string, string | undefined>, registry: Record<string, any>, deps: Record<string, any> | null }} opts
 */
async function verifyWslInstallOutcome({ distroName, entryId, owner, signal, wslExe, env, registry, deps }) {
  const scanFn = typeof deps?.scanWslDistro === 'function' ? deps.scanWslDistro : scanWslDistro;
  const afterScan = await raceWithAbort(
    scanFn(distroName, {
      signal,
      wslExe,
      env,
      offline: false,
      registry,
      execCapture: deps?.execCapture,
      skipCacheWrite: true,
    }),
    signal
  );
  if (signal?.aborted || afterScan?.aborted) {
    throw createAbortError('WSL install verification aborted');
  }
  if (!afterScan?.scanned) {
    return {
      verified: false,
      scanFailed: true,
      scanError: afterScan?.error || `Post-install verification scan failed for WSL distro "${distroName}"`,
      binaryPath: null,
      version: null,
      owner,
    };
  }
  const foundAfter = (Array.isArray(afterScan.harnesses) ? afterScan.harnesses : []).find((h) => h.id === entryId) || null;
  if (foundAfter) {
    return {
      verified: true,
      scanFailed: false,
      scanError: null,
      binaryPath: foundAfter.activePath || null,
      version: foundAfter.installedVersion || null,
      owner: foundAfter.updateOwner || owner,
    };
  }
  return { verified: false, scanFailed: false, scanError: null, binaryPath: null, version: null, owner };
}

/**
 * Format the status line when no eligible WSL harnesses need an update, explicitly reporting
 * skipped pinned/ignored harnesses instead of claiming all harnesses are up to date.
 *
 * @param {string} distroName
 * @param {number} skippedPinnedCount
 * @param {number} skippedIgnoredCount
 * @param {boolean} isPreview
 * @returns {string}
 */
function formatWslNoEligibleUpdateMessage(distroName, skippedPinnedCount, skippedIgnoredCount, isPreview) {
  const safeDistro = cleanSingleLine(distroName);
  const skippedTotal = skippedPinnedCount + skippedIgnoredCount;
  if (skippedTotal > 0) {
    const parts = [
      skippedPinnedCount > 0 ? `${skippedPinnedCount} pinned` : null,
      skippedIgnoredCount > 0 ? `${skippedIgnoredCount} ignored` : null,
    ].filter(Boolean);
    return `No eligible harnesses need an update in WSL (${safeDistro}) (${skippedTotal} skipped: ${parts.join(', ')}).`;
  }
  return isPreview
    ? `All detected harnesses in WSL (${safeDistro}) are up to date.`
    : `All detected harnesses in WSL (${safeDistro}) are already up to date!`;
}

/**
 * Handle `hm install <id> --wsl [distro]` end-to-end with owning-manager dispatch and strict isolation.
 *
 * @param {Record<string, any>} ctx
 * @param {Record<string, any> | null} [deps]
 */
export async function runWslInstallCommand(ctx, deps = null) {
  const { flags, positional, signal } = ctx;
  throwIfAborted(signal);
  const targetId = positional[0]?.toLowerCase();
  if (!targetId) throwMissingArgumentError(findCommandSpec('install'), 'Missing required item <id>.');
  const env = deps?.env || process.env;
  requireOnlineWslPackageCommand('install', env);

  const isJson = Boolean(ctx?.jsonMode || flags.has('--json'));
  const dryRun = isDryRun(ctx);
  const quiet = isQuietMode(ctx);
  const force = flags.has('--force') || flags.has('-f');

  const { distro, wslExe } = await resolveTargetWslDistro(ctx.cliWslDistro ?? null, {
    cmdName: 'install',
    signal,
    isWin: deps?.isWin,
    isWsl: deps?.isWsl,
    env,
    platformLabel: deps?.platformLabel,
    allowInSandbox: deps?.allowInSandbox,
    wslExe: deps?.wslExe,
    listDistros: deps?.listDistros,
    execCapture: deps?.execCapture,
    fs: deps?.fs,
    resolveSystemRoot: deps?.resolveSystemRoot,
  });

  const activeRegistry = deps?.registry || loadBundledRegistry();
  const resolved = resolveWslCatalogTarget(targetId, activeRegistry);
  if (resolved.kind === 'unsupported') {
    throw new CliError(
      `Item "${cleanSingleLine(resolved.item.id || targetId)}" (${cleanSingleLine(resolved.item.name || targetId)}) is ${resolved.reason}.`,
      { exitCode: 1, code: 'UNSUPPORTED_PLATFORM', hint: "Run 'hm discover' to inspect WSL-supported CLI harnesses, utilities, MCPs, skills, and LSPs." }
    );
  }
  const isolatedEnv = buildIsolatedWslEnv(env, { noInput: Boolean(ctx.noInput) });
  if (resolved.kind === 'bridge' || resolved.kind === 'unknown') {
    await loadAndEnforceWslDistroPolicy('install', distro.name, { wslExe, env: isolatedEnv, signal, deps });
    // Non-harness items, command aliases (e.g. `rg`), and distro-only registry entries resolve inside WSL.
    return await runWslBridgeCommand('install', ctx, { ...deps, resolvedTarget: { distro, wslExe } });
  }

  for (const badFlag of HARNESS_ONLY_DISALLOWED_FLAGS) {
    if (flags.has(badFlag)) {
      throw new CliError(`Option \`${badFlag}\` is not supported when installing CLI harness "${cleanSingleLine(resolved.entry.id)}".`, {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: `Run \`hm install ${cleanSingleLine(resolved.entry.id)} --wsl ${cleanSingleLine(distro.name)}\`.`,
      });
    }
  }

  await loadAndEnforceWslDistroPolicy('install', distro.name, { wslExe, env: isolatedEnv, signal, deps });
  const scan = await scanDistroIsolated(distro.name, { signal, wslExe, env: isolatedEnv, registry: activeRegistry, deps });
  const entry = resolved.entry;
  const existing = (Array.isArray(scan.harnesses) ? scan.harnesses : []).find((h) => h.id === entry.id) || null;
  let owner = existing?.updateOwner || inferWslInstallOwner(resolved.command);
  const reinstallPlan = existing ? resolveWslForceReinstallCommand(entry, existing, resolved.command) : null;
  const command = existing ? reinstallPlan?.command ?? null : resolved.command;
  const manualNote = existing ? reinstallPlan?.note ?? null : null;

  if (dryRun) {
    return emitWslInstallDryRun({
      distroName: distro.name,
      entry,
      existing,
      owner,
      command,
      manualNote,
      willSkip: Boolean(existing && !force),
      isJson,
      quiet,
    });
  }
  if (existing && !force) {
    return emitWslAlreadyInstalled({ distroName: distro.name, entry, existing, owner, isJson, quiet });
  }
  if (!command) {
    const note = manualNote || `No automated WSL install command is configured for ${entry.name}.`;
    const payload = { ok: false, skipped: true, manual: true, wsl: true, distro: distro.name, id: entry.id, name: entry.name, owner, note };
    if (isJson) console.log(JSON.stringify(payload, null, 2));
    else console.error(cErr.yellow(`[WSL:${cleanSingleLine(distro.name)}] ${cleanSingleLine(entry.name)} (${cleanSingleLine(owner)}): ${cleanSingleLine(note)}`));
    process.exitCode = 1;
    return payload;
  }

  const startedAt = Date.now();
  let backupId = null;
  if (existing && isKnownBackupHarness(entry.id)) {
    backupId = await guardWslHarnessMutation(ctx, { distroName: distro.name, wslExe, action: 'install', harnessIds: [entry.id], env: isolatedEnv, signal, deps });
  }

  if (!isJson && !quiet) {
    console.log(c.bold(c.cyan(`${existing ? 'Reinstalling' : 'Installing'} ${cleanSingleLine(entry.name)} in WSL (${cleanSingleLine(distro.name)}) via ${cleanSingleLine(owner)}…`)));
  }
  const printer = createWslStreamPrinter({ isJson, quiet, commandLabel: command });
  const runWslFn = typeof deps?.updateWslHarness === 'function' ? deps.updateWslHarness : updateWslHarness;
  const res = await runWslFn(
    { ...entry, distro: distro.name, updateLabel: command, updateOwner: owner },
    printer.onLine,
    {
      signal,
      wslExe,
      env: isolatedEnv,
      offline: false,
      isolateCwd: true,
      wslPrelude: buildWslPackageInstallPrelude(command, { owner, activePath: existing?.activePath || null }),
      envUnsetArgs: ctx.noInput ? [...WSL_POLICY_PRESERVING_UNSET_ARGS, 'GIT_TERMINAL_PROMPT=0', 'GCM_INTERACTIVE=never'] : WSL_POLICY_PRESERVING_UNSET_ARGS,
      ...(typeof deps?.runCommand === 'function' ? { runCommand: deps.runCommand } : {}),
    }
  );
  if (signal?.aborted || res?.cancelled) throw createAbortError('WSL install aborted');

  let ok = Boolean(res?.ok);
  const verified =
    ok && deps?.verifyInstall !== false
      ? await verifyWslInstallOutcome({ distroName: distro.name, entryId: entry.id, owner, signal, wslExe, env: isolatedEnv, registry: activeRegistry, deps })
      : null;
  if (verified) {
    owner = verified.owner;
    if (verified.verified === false) ok = false;
  }

  const payload = {
    ok,
    wsl: true,
    distro: distro.name,
    id: entry.id,
    name: entry.name,
    owner,
    command,
    code: res?.code ?? null,
    ...(verified
      ? {
          verified: verified.verified,
          ...(verified.scanFailed ? { verificationScanFailed: true } : {}),
          binaryPath: verified.binaryPath,
          version: verified.version,
        }
      : {}),
    ...(!ok
      ? {
          error:
            verified?.scanFailed
              ? verified.scanError
              : verified?.verified === false
                ? `${entry.name} installer exited 0 in WSL (${distro.name}), but no executable was found on verification.`
                : res?.error || `WSL install failed (exit ${res?.code ?? 1})`,
        }
      : {}),
  };
  await recordWslPackageActivity({
    distroName: distro.name,
    wslExe,
    env: isolatedEnv,
    signal,
    deps,
    entry: { source: 'cli', action: 'install', targets: [entry.id], outcome: ok ? 'ok' : 'failed', durationMs: Math.max(0, Date.now() - startedAt), summary: ok ? `${existing ? 'Reinstalled' : 'Installed'} ${entry.id} in WSL (${distro.name}) via ${owner}` : payload.error || `Install ${entry.id} failed`, command, ...(backupId ? { backupId } : {}), ...(!ok && payload.error ? { error: payload.error } : {}) },
  });
  if (isJson) console.log(JSON.stringify(payload, null, 2));
  else if (!ok && !printer.sawErr()) console.error(cErr.red(`[WSL:${cleanSingleLine(distro.name)}] ${cleanSingleLine(payload.error || 'Install failed')}`));
  else if (ok && !quiet && verified?.verified) {
    console.log(c.green(`Verified ${cleanSingleLine(entry.name)} in WSL (${cleanSingleLine(distro.name)}): ${cleanSingleLine(verified.binaryPath || entry.id)} (${cleanSingleLine(verified.version || 'unknown')}, owner: ${cleanSingleLine(owner)})`));
  }
  process.exitCode = ok ? 0 : 1;
  return payload;
}

/**
 * Format one WSL update target for JSON output.
 * @param {Record<string, any>} h
 * @param {string} distroName
 */
function formatWslUpdatePlanItem(h, distroName) {
  return {
    id: h.id,
    name: h.name,
    distro: distroName,
    owner: h.updateOwner || 'unknown',
    installedVersion: h.installedVersion ?? null,
    latestVersion: h.latestVersion ?? null,
    updateStatus: h.updateStatus || 'unknown',
    command: h.updateLabel || null,
    manual: !h.updateLabel,
    ...(h.updateNote ? { note: h.updateNote } : {}),
  };
}

/**
 * True when upstream version availability could not be verified for one WSL harness.
 * @param {Record<string, any>} h
 */
function isWslVersionCheckIncomplete(h) {
  return Boolean(h?.latestCheckFailed) || h?.updateStatus === 'unknown';
}

/**
 * Execute `hm update --all --wsl [distro]`.
 * @param {{ ctx: Record<string, any>, distroName: string, wslExe: string, isolatedEnv: Record<string, string | undefined>, wslHarnesses: Record<string, any>[], distroConfig?: { pinnedVersions?: Record<string, string>, ignoredHarnesses?: Set<string> }, isJson: boolean, isDry: boolean, isCheck: boolean, isPreview: boolean, quiet: boolean, signal: AbortSignal | null, deps: Record<string, any> | null }} opts
 */
async function runWslUpdateAll({ ctx, distroName, wslExe, isolatedEnv, wslHarnesses, distroConfig, isJson, isDry, isCheck, isPreview, quiet, signal, deps }) {
  const pinnedMap = distroConfig?.pinnedVersions || {};
  const ignoredSet = distroConfig?.ignoredHarnesses instanceof Set ? distroConfig.ignoredHarnesses : new Set();
  const isIgnored = (/** @type {Record<string, any>} */ h) =>
    Boolean(h?.ignored) || ignoredSet.has(String(h?.id || '').toLowerCase());
  const isPinned = (/** @type {Record<string, any>} */ h) =>
    Boolean(h?.pinnedVersion) || Boolean(pinnedMap[String(h?.id || '').toLowerCase()]);
  const skippedPinned = wslHarnesses.filter((h) => !isIgnored(h) && isPinned(h));
  const skippedIgnored = wslHarnesses.filter(isIgnored);
  const eligible = wslHarnesses.filter((h) => !isIgnored(h) && !isPinned(h));
  const unchecked = eligible.filter(isWslVersionCheckIncomplete);
  const outdated = eligible.filter((h) => !isWslVersionCheckIncomplete(h) && h.updateStatus === 'outdated');
  const planned = outdated.filter((h) => Boolean(h.updateLabel));
  const manual = outdated.filter((h) => !h.updateLabel);
  const incompleteFields = {
    ...(unchecked.length > 0 ? { incomplete: true, uncheckedTargets: unchecked.map((h) => formatWslUpdatePlanItem(h, distroName)) } : {}),
    ...(skippedPinned.length > 0 ? { skippedPinned: skippedPinned.map((h) => ({ id: h.id, name: h.name, pinnedVersion: h.pinnedVersion || pinnedMap[String(h.id || '').toLowerCase()] })) } : {}),
    ...(skippedIgnored.length > 0 ? { skippedIgnored: skippedIgnored.map((h) => ({ id: h.id, name: h.name })) } : {}),
  };

  if (isPreview) {
    const payload = {
      ok: unchecked.length === 0,
      wsl: true,
      distro: distroName,
      dryRun: isDry,
      checkOnly: isCheck && !isDry,
      ...incompleteFields,
      targets: planned.map((h) => formatWslUpdatePlanItem(h, distroName)),
      manualTargets: manual.map((h) => formatWslUpdatePlanItem(h, distroName)),
    };
    if (isJson) {
      console.log(JSON.stringify(payload, null, 2));
      if (unchecked.length > 0) process.exitCode = 1;
      return payload;
    }
    if (!quiet) {
      console.log(c.bold(`WSL (${cleanSingleLine(distroName)}) update preview (no changes will be made):`));
      if (planned.length === 0 && manual.length === 0 && unchecked.length === 0) {
        const msg = formatWslNoEligibleUpdateMessage(distroName, skippedPinned.length, skippedIgnored.length, true);
        console.log(skippedPinned.length + skippedIgnored.length > 0 ? c.yellow(`  ${msg}`) : c.green(`  ${msg}`));
      }
      for (const h of planned) {
        console.log(
          `  • ${c.bold(cleanSingleLine(h.name))} [${cleanSingleLine(h.updateOwner || 'native')}] (${cleanSingleLine(String(h.installedVersion || '—'))} -> ${cleanSingleLine(String(h.latestVersion || '—'))}): ${c.cyan(asciiVerbatim(h.updateLabel))}`
        );
      }
      for (const h of manual) {
        console.log(
          `  • ${c.bold(cleanSingleLine(h.name))} [${cleanSingleLine(h.updateOwner || 'manual')}]: ${c.yellow(asciiVerbatimData(cleanSingleLine(h.updateNote || 'Manual update required')))}`
        );
      }
      for (const h of unchecked) {
        console.log(
          `  • ${c.bold(cleanSingleLine(h.name))} [${cleanSingleLine(h.updateOwner || 'unknown')}]: ${c.yellow('version check incomplete (latest or installed version unavailable)')}`
        );
      }
    }
    if (unchecked.length > 0) process.exitCode = 1;
    return payload;
  }

  if (planned.length === 0 && manual.length === 0) {
    const payload = { ok: unchecked.length === 0, wsl: true, distro: distroName, ...incompleteFields, results: [], manualTargets: [] };
    if (isJson) console.log(JSON.stringify(payload, null, 2));
    else if (unchecked.length > 0) {
      console.error(
        cErr.yellow(
          `Warning: could not verify updates for ${unchecked.length} harness(es) in WSL (${cleanSingleLine(distroName)}): ${unchecked.map((h) => cleanSingleLine(h.name || h.id)).join(', ')}.`
        )
      );
    } else if (!quiet) {
      const msg = formatWslNoEligibleUpdateMessage(distroName, skippedPinned.length, skippedIgnored.length, false);
      console.log(skippedPinned.length + skippedIgnored.length > 0 ? c.yellow(msg) : c.green(msg));
    }
    if (unchecked.length > 0) process.exitCode = 1;
    return payload;
  }

  const startedAt = Date.now();
  const runWslFn = typeof deps?.updateWslHarness === 'function' ? deps.updateWslHarness : updateWslHarness;
  const backupId = planned.length > 0
    ? await guardWslHarnessMutation(ctx, { distroName, wslExe, action: 'update', harnessIds: planned.map((h) => h.id), env: isolatedEnv, signal, deps })
    : null;
  let failed = 0;
  const results = [];
  for (const h of planned) {
    throwIfAborted(signal);
    if (!isJson && !quiet) {
      console.log(
        c.bold(
          c.cyan(
            `\n=== Updating ${cleanSingleLine(h.name)} in WSL (${cleanSingleLine(distroName)}) via ${cleanSingleLine(h.updateOwner || 'native')} (${cleanSingleLine(String(h.installedVersion ?? '—'))} -> ${cleanSingleLine(String(h.latestVersion ?? '—'))}) ===`
          )
        )
      );
    }
    const printer = createWslStreamPrinter({ isJson, quiet, commandLabel: h.updateLabel });
    const res = await runWslFn(h, printer.onLine, {
      signal,
      wslExe,
      env: isolatedEnv,
      offline: false,
      isolateCwd: true,
      wslPrelude: buildWslPackageInstallPrelude(h.updateLabel, { owner: h.updateOwner, activePath: h.activePath || null }),
      envUnsetArgs: ctx.noInput ? [...WSL_POLICY_PRESERVING_UNSET_ARGS, 'GIT_TERMINAL_PROMPT=0', 'GCM_INTERACTIVE=never'] : WSL_POLICY_PRESERVING_UNSET_ARGS,
      ...(typeof deps?.runCommand === 'function' ? { runCommand: deps.runCommand } : {}),
    });
    if (signal?.aborted || res?.cancelled) throw createAbortError('WSL update aborted');
    const itemOk = Boolean(res?.ok);
    if (!itemOk) {
      failed++;
      if (!isJson && !printer.sawErr()) {
        console.error(cErr.red(`[WSL:${cleanSingleLine(distroName)}] ${cleanSingleLine(h.name)}: update failed (exit ${res?.code ?? 1})`));
      }
    }
    results.push({ id: h.id, name: h.name, distro: distroName, owner: h.updateOwner || 'unknown', command: h.updateLabel || null, ok: itemOk, code: res?.code ?? null });
  }

  const payload = { ok: failed === 0 && unchecked.length === 0, wsl: true, distro: distroName, ...incompleteFields, results, manualTargets: manual.map((h) => formatWslUpdatePlanItem(h, distroName)) };
  if (planned.length > 0) {
    await recordWslPackageActivity({
      distroName,
      wslExe,
      env: isolatedEnv,
      signal,
      deps,
      entry: { source: 'cli', action: 'update', targets: planned.map((h) => h.id), outcome: payload.ok ? 'ok' : 'failed', durationMs: Math.max(0, Date.now() - startedAt), summary: payload.ok ? `Updated ${results.length} harness(es) in WSL (${distroName})` : `Updated ${results.length - failed}/${results.length} harness(es) in WSL (${distroName})`, ...(backupId ? { backupId } : {}), ...(failed > 0 ? { error: `${failed} WSL harness update(s) failed` } : {}) },
    });
  }
  if (isJson) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    if (!quiet && manual.length > 0) {
      console.log(c.bold(c.yellow(`\nManual update required in WSL (${cleanSingleLine(distroName)}) (${manual.length}):`)));
      for (const h of manual) {
        console.log(`  • ${c.bold(cleanSingleLine(h.name))} [${cleanSingleLine(h.updateOwner || 'manual')}]: ${asciiVerbatimData(cleanSingleLine(h.updateNote || 'Manual update required'))}`);
      }
    }
    if (unchecked.length > 0) {
      console.error(
        cErr.yellow(
          `Warning: could not verify updates for ${unchecked.length} harness(es) in WSL (${cleanSingleLine(distroName)}): ${unchecked.map((h) => cleanSingleLine(h.name || h.id)).join(', ')}.`
        )
      );
    }
  }
  if (failed > 0 || unchecked.length > 0) process.exitCode = 1;
  return payload;
}

/**
 * Execute `hm update <id> --wsl [distro]`.
 * @param {{ ctx: Record<string, any>, rawTarget: string, distroName: string, wslExe: string, isolatedEnv: Record<string, string | undefined>, wslHarnesses: Record<string, any>[], isJson: boolean, isDry: boolean, isCheck: boolean, isPreview: boolean, quiet: boolean, signal: AbortSignal | null, deps: Record<string, any> | null }} opts
 */
async function runWslUpdateSingle({ ctx, rawTarget, distroName, wslExe, isolatedEnv, wslHarnesses, isJson, isDry, isCheck, isPreview, quiet, signal, deps }) {
  const parsedTarget = parseUpdateTargetId(rawTarget);
  if (parsedTarget.kind && parsedTarget.kind !== 'harness') {
    throw new CliError(
      `Updating "${cleanSingleLine(rawTarget)}" (${cleanSingleLine(parsedTarget.kind)}) with \`--wsl\` is not supported; \`hm update --wsl\` updates WSL CLI harnesses.`,
      {
        exitCode: 1,
        code: 'UNSUPPORTED_WSL_UPDATE_KIND',
        hint: `Run \`hm update <harness-id> --wsl ${cleanSingleLine(distroName)}\` or \`hm update --all --wsl ${cleanSingleLine(distroName)}\`.`,
      }
    );
  }
  const matchId = parsedTarget.id || rawTarget;
  const target =
    wslHarnesses.find(
      (h) =>
        String(h.id || '').toLowerCase() === matchId ||
        String(h.activeCommand || '').toLowerCase() === matchId ||
        (Array.isArray(h.commands) && h.commands.some((cmdName) => String(cmdName).toLowerCase() === matchId))
    ) || null;
  if (!target) {
    throw new CliError(`No harness named "${cleanSingleLine(matchId)}" is installed in WSL distro "${cleanSingleLine(distroName)}".`, {
      exitCode: 1,
      code: 'NOT_INSTALLED',
      hint: `Run 'hm wsl --scan' to inspect WSL harnesses, or 'hm install ${cleanSingleLine(matchId)} --wsl ${cleanSingleLine(distroName)}' to install it.`,
    });
  }
  if (isPreview) {
    const incomplete = isWslVersionCheckIncomplete(target);
    const payload = {
      ok: !incomplete,
      ...(incomplete ? { incomplete: true } : {}),
      wsl: true,
      distro: distroName,
      dryRun: isDry,
      checkOnly: isCheck && !isDry,
      ...formatWslUpdatePlanItem(target, distroName),
    };
    if (isJson) console.log(JSON.stringify(payload, null, 2));
    else if (!quiet) {
      console.log(c.bold(`WSL (${cleanSingleLine(distroName)}) update preview (no changes will be made):`));
      console.log(`  Harness: ${c.cyan(cleanSingleLine(target.name))} (${cleanSingleLine(target.id)})`);
      console.log(`  Owner:   ${cleanSingleLine(target.updateOwner || 'unknown')}`);
      console.log(`  Version: ${cleanSingleLine(String(target.installedVersion || '—'))} -> ${cleanSingleLine(String(target.latestVersion || '—'))}`);
      console.log(`  Command: ${c.cyan(asciiVerbatim(target.updateLabel || 'Manual update required'))}`);
      if (target.updateNote) console.log(`  Note:    ${c.yellow(asciiVerbatimData(cleanSingleLine(target.updateNote)))}`);
      if (incomplete) {
        console.error(cErr.yellow(`Warning: could not verify upstream version availability for ${cleanSingleLine(target.name)} in WSL (${cleanSingleLine(distroName)}).`));
      }
    }
    if (incomplete) process.exitCode = 1;
    return payload;
  }
  if (!target.updateLabel) {
    const note = target.updateNote || `No automated update command configured for ${target.name} in WSL (${distroName}).`;
    const payload = { ok: false, skipped: true, manual: true, wsl: true, distro: distroName, id: target.id, name: target.name, owner: target.updateOwner || 'unknown', note };
    if (isJson) console.log(JSON.stringify(payload, null, 2));
    else console.error(cErr.yellow(`[WSL:${cleanSingleLine(distroName)}] ${cleanSingleLine(target.name)} (${cleanSingleLine(payload.owner)}): ${cleanSingleLine(note)}`));
    process.exitCode = 1;
    return payload;
  }
  const startedAt = Date.now();
  const backupId = await guardWslHarnessMutation(ctx, { distroName, wslExe, action: 'update', harnessIds: [target.id], env: isolatedEnv, signal, deps });
  if (!isJson && !quiet) {
    console.log(c.bold(c.cyan(`Updating ${cleanSingleLine(target.name)} in WSL (${cleanSingleLine(distroName)}) via ${cleanSingleLine(target.updateOwner || 'native')}…`)));
  }
  const runWslFn = typeof deps?.updateWslHarness === 'function' ? deps.updateWslHarness : updateWslHarness;
  const printer = createWslStreamPrinter({ isJson, quiet, commandLabel: target.updateLabel });
  const res = await runWslFn(target, printer.onLine, {
    signal,
    wslExe,
    env: isolatedEnv,
    offline: false,
    isolateCwd: true,
    wslPrelude: buildWslPackageInstallPrelude(target.updateLabel, { owner: target.updateOwner, activePath: target.activePath || null }),
    envUnsetArgs: ctx.noInput ? [...WSL_POLICY_PRESERVING_UNSET_ARGS, 'GIT_TERMINAL_PROMPT=0', 'GCM_INTERACTIVE=never'] : WSL_POLICY_PRESERVING_UNSET_ARGS,
    ...(typeof deps?.runCommand === 'function' ? { runCommand: deps.runCommand } : {}),
  });
  if (signal?.aborted || res?.cancelled) throw createAbortError('WSL update aborted');
  const ok = Boolean(res?.ok);
  const payload = {
    ok,
    wsl: true,
    distro: distroName,
    id: target.id,
    name: target.name,
    owner: target.updateOwner || 'unknown',
    command: target.updateLabel,
    code: res?.code ?? null,
    ...(!ok ? { error: res?.error || `WSL update failed (exit ${res?.code ?? 1})` } : {}),
  };
  await recordWslPackageActivity({
    distroName,
    wslExe,
    env: isolatedEnv,
    signal,
    deps,
    entry: { source: 'cli', action: 'update', targets: [target.id], outcome: ok ? 'ok' : 'failed', durationMs: Math.max(0, Date.now() - startedAt), summary: ok ? `Updated ${target.id} in WSL (${distroName}) via ${target.updateOwner || 'native'}` : payload.error || `Update ${target.id} failed`, command: target.updateLabel, ...(backupId ? { backupId } : {}), ...(!ok && payload.error ? { error: payload.error } : {}) },
  });
  if (isJson) console.log(JSON.stringify(payload, null, 2));
  else if (!ok && !printer.sawErr()) console.error(cErr.red(`[WSL:${cleanSingleLine(distroName)}] ${cleanSingleLine(payload.error || 'Update failed')}`));
  process.exitCode = ok ? 0 : 1;
  return payload;
}

/**
 * Handle `hm update <id|--all> --wsl [distro]` with owning-manager dispatch and strict isolation.
 *
 * @param {Record<string, any>} ctx
 * @param {Record<string, any> | null} [deps]
 */
export async function runWslUpdateCommand(ctx, deps = null) {
  const { flags, positional, signal } = ctx;
  throwIfAborted(signal);
  const isAll = flags.has('--all');
  const rawTarget = positional[0] ? String(positional[0]).trim().toLowerCase() : null;
  if (!isAll && !rawTarget) {
    throwMissingArgumentError(findCommandSpec('update'), 'Missing required <id> (or pass --all).');
  }
  const env = deps?.env || process.env;
  requireOnlineWslPackageCommand('update', env);

  const isJson = Boolean(ctx?.jsonMode || flags.has('--json'));
  const isDry = isDryRun(ctx);
  const isCheck = flags.has('--check');
  const isPreview = isDry || isCheck;
  const quiet = isQuietMode(ctx);

  const { distro, wslExe } = await resolveTargetWslDistro(ctx.cliWslDistro ?? null, {
    cmdName: 'update',
    signal,
    isWin: deps?.isWin,
    isWsl: deps?.isWsl,
    env,
    platformLabel: deps?.platformLabel,
    allowInSandbox: deps?.allowInSandbox,
    wslExe: deps?.wslExe,
    listDistros: deps?.listDistros,
    execCapture: deps?.execCapture,
    fs: deps?.fs,
    resolveSystemRoot: deps?.resolveSystemRoot,
  });

  const activeRegistry = deps?.registry || loadBundledRegistry();
  const isolatedEnv = buildIsolatedWslEnv(env, { noInput: Boolean(ctx.noInput) });
  const distroConfig = await loadAndEnforceWslDistroPolicy('update', distro.name, { wslExe, env: isolatedEnv, signal, deps });
  const scan = await scanDistroIsolated(distro.name, { signal, wslExe, env: isolatedEnv, registry: activeRegistry, deps });
  const wslHarnesses = Array.isArray(scan.harnesses) ? scan.harnesses : [];
  const checkVersionsFn =
    typeof deps?.checkLatestVersions === 'function' ? deps.checkLatestVersions : checkLatestVersions;
  if (wslHarnesses.length > 0) {
    await raceWithAbort(
      checkVersionsFn(wslHarnesses, { force: true, includeStars: false, signal, skipCacheWrite: true }),
      signal
    );
    throwIfAborted(signal);
    for (const h of wslHarnesses) {
      h.updateStatus = getWslHarnessStatus(h, h);
    }
  }

  const shared = { ctx, distroName: distro.name, wslExe, isolatedEnv, wslHarnesses, distroConfig, isJson, isDry, isCheck, isPreview, quiet, signal, deps };
  return isAll ? runWslUpdateAll(shared) : runWslUpdateSingle({ ...shared, rawTarget: /** @type {string} */ (rawTarget) });
}

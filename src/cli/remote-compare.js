// `hm remote compare <target>` CLI handler (#669): cross-machine redacted diff, WSL compare, and Gold Setup bridge.

import { asciiVerbatim, c, cErr } from '../ansi.js';
import { callRemote, resolveRemoteTarget } from '../remote/client.js';
import { collectLocalInventorySnapshot } from '../remote/data-rpc.js';
import { compareInventories, formatCompareReportText, parseCompareCategories } from '../remote/compare.js';
import { collectWslInventorySnapshot } from '../remote/compare-wsl.js';
import { applyCompareSelection, exportGoldSetupManifest } from '../remote/compare-bridge.js';
import { resolveSafeSavePath } from './bug-report.js';
import { CliError, cleanSingleLine, isDryRun, writePagedOutput } from './shared.js';

function classifyPositionalTarget(rawTarget) {
  const s = String(rawTarget || '').trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return { kind: 'url', value: s };
  if (/^[1-9]\d*$/.test(s)) return { kind: 'pid', value: s };
  return { kind: 'sessionFile', value: s };
}

function buildCompareTargetLabel(target, isWsl, wslDistro) {
  if (isWsl) return `wsl:${wslDistro || 'default'}`;
  if (target?.url) return target.url;
  if (target?.session?.pid) return `pid:${target.session.pid}`;
  return target?.ipcEndpoint ? 'local-ipc' : 'remote';
}

function resolveCompareRemoteTarget(targetArg, ctx, remoteEnv, deps) {
  const inferred = classifyPositionalTarget(targetArg);
  const explicitSelectors = [
    ctx.cliRemoteUrl ? '--url' : null,
    ctx.cliPid ? '--pid' : null,
    ctx.flags?.has('--session') ? '--session' : null,
    ctx.flags?.has('--session-file') ? '--session-file' : null,
  ].filter(Boolean);

  if (inferred && explicitSelectors.length > 0) {
    throw new CliError(
      `Conflicting remote target: positional target "${cleanSingleLine(targetArg)}" cannot be combined with \`${explicitSelectors[0]}\`.`,
      { exitCode: 2, code: 'CONFLICTING_OPTIONS', hint: 'Pass either a positional target or a single selector flag (`--url`, `--pid`, `--session`).' }
    );
  }
  if (explicitSelectors.length > 1) {
    throw new CliError(
      `Conflicting remote target options \`${explicitSelectors[0]}\` and \`${explicitSelectors[1]}\` cannot be used together.`,
      { exitCode: 2, code: 'CONFLICTING_OPTIONS' }
    );
  }

  const resolveFn = deps.resolveRemoteTarget || resolveRemoteTarget;
  try {
    return resolveFn({
      env: remoteEnv,
      url: ctx.cliRemoteUrl || (inferred?.kind === 'url' ? inferred.value : null),
      tokenFile: ctx.cliTokenFile || null,
      pid: ctx.cliPid || (inferred?.kind === 'pid' ? inferred.value : null),
      sessionFile: ctx.cliSessionFile || (inferred?.kind === 'sessionFile' ? inferred.value : null),
      caFile: ctx.cliCaFile || null,
      allowInsecureHttp: ctx.flags.has('--allow-insecure-http'),
    });
  } catch (err) {
    throw new CliError(cleanSingleLine(err?.message || 'Unable to resolve remote hm target for compare.'), {
      exitCode: err?.code === 'REMOTE_DISABLED' ? 2 : 1,
      code: err?.code || 'REMOTE_TARGET_ERROR',
      hint: "Run 'hm remote sessions' to list local sessions, pass '--url https://<host>:<port>' with HM_REMOTE_TOKEN, or pass '--wsl' on Windows.",
    });
  }
}

function resolveCompareExportPath(cliOutPath, dryRun) {
  if (!cliOutPath) return null;
  if (dryRun) {
    throw new CliError('`--dry-run` / `-n` cannot be combined with `--out` / `--output` / `-o` on `hm remote compare`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Omit `--out` during a dry run, or drop `--dry-run` to write the Gold Setup manifest.',
    });
  }
  if (cliOutPath === '-') {
    throw new CliError('`hm remote compare --out` requires a file path (use `--json` to print to stdout).', {
      exitCode: 2,
      code: 'INVALID_OPTION',
    });
  }
  return resolveSafeSavePath(cliOutPath, '--out');
}

/**
 * Execute `hm remote compare [target] [--wsl] [--diff [item]] [--targets <cats>] [--out <file>] [--apply] [--tui] [--json]`.
 *
 * @param {string[]} rest
 * @param {any} ctx
 * @param {{ remoteEnv?: Record<string, string | undefined>, deps?: Record<string, any>, reqTimeoutMs?: number }} [opts]
 */
export async function cmdRemoteCompare(rest, ctx, { remoteEnv = {}, deps = {}, reqTimeoutMs = 15_000 } = {}) {
  const { flags, jsonMode, signal } = ctx;
  const isWsl = flags.has('--wsl');
  const applyMode = flags.has('--apply');
  const dryRun = isDryRun(ctx);
  const yes = flags.has('--yes') || flags.has('-y');
  const force = flags.has('--force') || flags.has('-f');
  const tuiMode = flags.has('--tui');

  if (rest.length > 1) {
    throw new CliError(`Unexpected argument "${cleanSingleLine(rest[1])}" for \`hm remote compare\`.`, {
      exitCode: 2,
      code: 'INVALID_ARG',
      hint: "Usage: hm remote compare [target] [--wsl] [--diff [item]] [--targets <list>] [--out <file>] [--apply] [--json]",
    });
  }

  const catParsed = parseCompareCategories(ctx.cliTargets);
  if (!catParsed.ok) {
    throw new CliError(catParsed.error, { exitCode: 2, code: 'INVALID_OPTION' });
  }

  if (tuiMode && (jsonMode || applyMode || ctx.cliOutPath)) {
    throw new CliError('`--tui` cannot be combined with `--json`, `--apply`, or `--out`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
    });
  }

  const targetArg = rest[0] || null;
  const diffWasInline = Array.isArray(ctx.rawArgs) && ctx.rawArgs.some((a) => String(a).startsWith('--diff='));
  if (
    !targetArg &&
    !ctx.cliRemoteUrl &&
    !ctx.cliPid &&
    !ctx.cliSessionFile &&
    flags.has('--diff') &&
    !diffWasInline &&
    ctx.cliDiffTarget &&
    (isWsl || /^https?:\/\//i.test(ctx.cliDiffTarget) || /^[1-9]\d*$/.test(ctx.cliDiffTarget) || /^session-\d+\.json$/i.test(ctx.cliDiffTarget))
  ) {
    throw new CliError(
      `Option \`--diff\` consumed "${cleanSingleLine(ctx.cliDiffTarget)}", which looks like a compare target.`,
      {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: 'Pass `<target>` before `--diff` (e.g. `hm remote compare <target> --diff`), or use `--diff=<item>` to filter a specific diff.',
      }
    );
  }
  if (applyMode && !dryRun && !yes) {
    throw new CliError(
      '`hm remote compare --apply` writes selected non-auth configs/rules locally (with a pre-mutation backup). Preview with `--dry-run`, or pass `--yes` to apply.',
      { exitCode: 2, code: 'CONFIRMATION_REQUIRED' }
    );
  }
  if (isWsl && (ctx.cliRemoteUrl || ctx.cliPid || ctx.cliSessionFile)) {
    throw new CliError('`--wsl` cannot be combined with `--url`, `--pid`, or `--session`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
    });
  }

  const exportPath = resolveCompareExportPath(ctx.cliOutPath, dryRun);

  const collectLocal = deps.collectLocalInventorySnapshot || collectLocalInventorySnapshot;
  let remoteSnapshot;
  let targetLabel;
  let activeTarget = null;

  if (isWsl) {
    const collectWsl = deps.collectWslInventorySnapshot || collectWslInventorySnapshot;
    try {
      remoteSnapshot = await collectWsl(targetArg, {
        allowStart: flags.has('--scan'),
        includeContent: true,
        signal,
      });
      const resolvedDistro = remoteSnapshot?.host?.wslDistro || targetArg;
      targetLabel = buildCompareTargetLabel(null, true, resolvedDistro);
      activeTarget = { kind: 'wsl', distro: resolvedDistro, label: targetLabel, allowStart: flags.has('--scan') };
    } catch (err) {
      throw new CliError(cleanSingleLine(err?.message || 'WSL comparison failed.'), {
        exitCode: err?.exitCode || 1,
        code: err?.code || 'WSL_COMPARE_ERROR',
      });
    }
  } else {
    const target = resolveCompareRemoteTarget(targetArg, ctx, remoteEnv, deps);
    const callRemoteFn = deps.callRemote || callRemote;
    remoteSnapshot = await callRemoteFn(target, 'inventory', { includeContent: true, includeDesktop: true }, { timeoutMs: reqTimeoutMs, signal });
    targetLabel = buildCompareTargetLabel(target, false, null);
    activeTarget = {
      kind: 'remote',
      label: targetLabel,
      resolvedTarget: target,
      ...(target.session?.sessionFile
        ? { sessionFile: target.session.sessionFile }
        : target.session?.pid
          ? { pid: target.session.pid }
          : target.url
            ? { url: target.url, tokenFile: ctx.cliTokenFile || null, caFile: ctx.cliCaFile || null, allowInsecureHttp: flags.has('--allow-insecure-http') }
            : {}),
    };
  }

  const localSnapshot = await collectLocal({ includeContent: true, includeDesktop: true, signal });
  const report = compareInventories(localSnapshot, remoteSnapshot, {
    categories: catParsed.categories,
    includeDiffs: true,
    targetLabel,
  });

  if (tuiMode) {
    const { runTui } = await import('../tui.js');
    const { createCompareModalState } = await import('../tui/compare-modal.js');
    await runTui({
      initialState: {
        compareModal: createCompareModalState({
          report,
          targetLabel,
          activeTarget,
          isWsl,
          wslDistro: isWsl ? remoteSnapshot?.host?.wslDistro || targetArg : null,
        }),
      },
    });
    return;
  }

  let exportResult = null;
  if (exportPath) {
    exportResult = exportGoldSetupManifest(exportPath, report, { categories: catParsed.categories });
  }

  let applyResult = null;
  if (applyMode) {
    const applyFn = deps.applyCompareSelection || applyCompareSelection;
    applyResult = await applyFn(report, {
      categories: catParsed.categories,
      dryRun,
      force,
      signal,
    });
    if (!applyResult.ok) {
      throw new CliError(applyResult.error || 'Compare apply failed.', {
        exitCode: 1,
        code: applyResult.code || 'COMPARE_APPLY_FAILED',
      });
    }
  }

  if (jsonMode) {
    const out = {
      ok: true,
      ...report,
      ...(exportResult ? { export: { path: exportResult.path, itemCount: exportResult.itemCount } } : {}),
      ...(applyResult ? { apply: applyResult } : {}),
    };
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  const text = formatCompareReportText(report, {
    showDiff: flags.has('--diff'),
    diffTarget: ctx.cliDiffTarget || null,
    showInSync: flags.has('--all'),
  });
  await writePagedOutput(text, ctx);

  if (exportResult) {
    console.log(c.green(`Exported Gold Setup bridge manifest (${exportResult.itemCount} item(s)) to ${asciiVerbatim(exportResult.path)}`));
  }
  if (applyResult) {
    const verb = applyResult.dryRun ? 'Dry-run would apply' : 'Applied';
    console.log(c.green(`${verb} ${applyResult.applied.length} config/rule file(s).`));
    if (applyResult.backupId) {
      console.log(c.gray(`  Pre-mutation backup: ${applyResult.backupId} (restore with \`hm backup restore ${applyResult.backupId}\`)`));
    } else if (applyResult.backupSkipped) {
      console.error(cErr.yellow(`  Warning: pre-mutation backup failed (${applyResult.backupError || 'unknown error'}); applied without backup because --force was passed.`));
    }
    for (const sk of applyResult.skipped || []) {
      console.log(c.yellow(`  Skipped ${sk.name}: ${sk.reason}`));
    }
    for (const mp of applyResult.manualPlans || []) {
      console.log(c.gray(`  Next step (${mp.category}): ${mp.command}`));
    }
  }
}

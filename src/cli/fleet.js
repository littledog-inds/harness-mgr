// `hm fleet` CLI subcommand — manage named SSH, WSL, Docker, and URL fleet targets (#676).

import { asciiVerbatim, c } from '../ansi.js';
import { deleteRemoteEnv, getRemoteDisableReason } from '../remote/policy.js';
import { resolveNetworkTimeoutMs } from '../net.js';
import {
  addFleetHost,
  formatFleetTargetSpec,
  listFleetHosts,
  removeFleetHost,
} from '../fleet/registry.js';
import { callFleetTarget } from '../fleet/transport.js';
import { GLOBAL_FLAG_SET } from './command-specs.js';
import { CliError, cleanSingleLine } from './shared.js';
import { isPlainMode, writePlainRecords } from './plain.js';

const FLEET_SUBCOMMANDS = Object.freeze(['add', 'list', 'remove', 'ping', 'status']);
const ADD_ONLY_FLAGS = Object.freeze(['--token-env', '--token-file', '--ca', '--allow-insecure-http', '--force', '-f']);

function rejectDisallowedFlags(sub, flags, disallowed) {
  for (const flag of disallowed) {
    if (flags.has(flag)) {
      throw usageError(`Option \`${flag}\` is not valid with \`hm fleet ${sub}\`.`, 'INVALID_OPTION');
    }
  }
}

function usageError(message, code = 'INVALID_ARG') {
  return new CliError(message, {
    exitCode: 2,
    code,
    usage: 'hm fleet <add|list|remove|ping|status> [args...]',
    hint: "Run 'hm fleet --help' for details.",
  });
}

function wrapFleetError(err) {
  if (err instanceof CliError || err?.name === 'AbortError') return err;
  const exitCode = Number.isInteger(err?.exitCode)
    ? err.exitCode
    : err?.code === 'REMOTE_DISABLED'
      ? 2
      : 1;
  return new CliError(cleanSingleLine(String(err?.message || 'Fleet command failed.')), {
    exitCode,
    code: err?.code || 'FLEET_ERROR',
    hint: typeof err?.hint === 'string' && err.hint.trim() ? cleanSingleLine(err.hint) : null,
  });
}

function resolveTimeoutMs(ctx, env, fallback = 15_000) {
  return resolveNetworkTimeoutMs({
    timeoutMs: ctx.cliTimeoutOverride || undefined,
    defaultMs: fallback,
    env,
  });
}

/**
 * Dispatch `hm fleet <add|list|remove|ping|status>`.
 * `add`, `list`, and `remove` operate purely on `<configDir>/fleet.json` (never waking stopped WSL distros).
 * `ping` enforces the remote-control kill-switch and dispatches over the target's transport.
 *
 * @param {any} ctx
 * @param {{
 *   configDir?: string,
 *   filePath?: string,
 *   callFleetTarget?: typeof callFleetTarget,
 *   env?: Record<string, string | undefined>,
 * }} [deps]
 */
export async function cmdFleet(ctx, deps = {}) {
  const { flags, positional, jsonMode, signal } = ctx;
  const sub = positional[0]?.toLowerCase() || '';
  const rest = positional.slice(1);
  const storeOpts = {
    ...(deps.configDir ? { configDir: deps.configDir } : {}),
    ...(deps.filePath ? { filePath: deps.filePath } : {}),
  };

  if (!sub) {
    throw new CliError('Missing `hm fleet` subcommand.', {
      exitCode: 2,
      code: 'MISSING_ARG',
      usage: `hm fleet <${FLEET_SUBCOMMANDS.join('|')}> [args...]`,
      examples: [
        'hm fleet add ssh:studio',
        'hm fleet add wsl:Ubuntu',
        'hm fleet add docker:dev',
        'hm fleet add url:https://192.168.1.50:45821 --token-env HM_REMOTE_TOKEN',
        'hm fleet list',
        'hm fleet remove studio',
        'hm fleet ping studio',
      ],
      hint: "Run 'hm fleet --help' for full usage.",
    });
  }

  try {
    if (sub !== 'status') rejectDisallowedFlags(sub, flags, ['--gold', '--html']);
    if (sub === 'status') {
      rejectDisallowedFlags(sub, flags, [...ADD_ONLY_FLAGS, '--readonly', '--plain']);
      if (rest.length || (flags.has('--html') && jsonMode)) {
        throw usageError('Use hm fleet status [--gold <host>] [--json | --html].');
      }
      const env = { ...(deps.env || process.env) };
      if (!deps.env) deleteRemoteEnv(process.env);
      const { collectFleetStatus } = await import('../fleet/status.js');
      const report = await collectFleetStatus({ ...deps, env, signal, gold: ctx.cliGold, timeoutMs: resolveTimeoutMs(ctx, env) });
      if (jsonMode) console.log(JSON.stringify(report, null, 2));
      else if (flags.has('--html')) console.log((await import('../fleet/contact-sheet.js')).fleetHtml(report));
      else console.log((await import('../fleet/display.js')).formatFleet(report));
      return;
    }
    if (sub === 'add') {
      rejectDisallowedFlags('add', flags, ['--readonly', '--plain']);
      if (rest.length === 0) {
        throw usageError(
          '`hm fleet add` requires a target spec (e.g. `hm fleet add ssh:studio`, `hm fleet add wsl:Ubuntu`, `hm fleet add docker:dev`, or `hm fleet add url:https://host:port`).',
          'MISSING_ARG'
        );
      }
      if (rest.length > 2) {
        throw usageError(`Unexpected argument "${cleanSingleLine(rest[2])}" for \`hm fleet add\`.`, 'UNEXPECTED_ARG');
      }
      const explicitName = rest.length === 2 ? rest[0] : null;
      const targetSpec = rest.length === 2 ? rest[1] : rest[0];
      const res = addFleetHost(targetSpec, {
        ...storeOpts,
        name: explicitName,
        tokenEnv: ctx.cliTokenEnv || null,
        tokenFile: ctx.cliTokenFile || null,
        caFile: ctx.cliCaFile || null,
        allowInsecureHttp: flags.has('--allow-insecure-http'),
        force: flags.has('--force') || flags.has('-f'),
      });
      const target = formatFleetTargetSpec(res.host);
      if (jsonMode) {
        console.log(JSON.stringify({ ok: true, updated: res.updated, host: { ...res.host, target } }, null, 2));
        return;
      }
      const verb = res.updated ? 'Updated' : 'Added';
      if (!ctx.quietMode) {
        console.log(c.green(`${verb} fleet host "${asciiVerbatim(res.host.name)}" (${res.host.kind}: ${asciiVerbatim(target)})`));
      }
      return;
    }

    if (sub === 'list' || sub === 'ls') {
      rejectDisallowedFlags('list', flags, [...ADD_ONLY_FLAGS, '--readonly']);
      if (rest.length > 0) {
        throw usageError(`Unexpected argument "${cleanSingleLine(rest[0])}" for \`hm fleet list\`.`, 'UNEXPECTED_ARG');
      }
      const { hosts } = listFleetHosts(storeOpts);
      const rows = hosts.map((h) => ({ ...h, target: formatFleetTargetSpec(h) }));
      if (jsonMode) {
        console.log(JSON.stringify({ ok: true, count: rows.length, hosts: rows }, null, 2));
        return;
      }
      if (isPlainMode(ctx)) {
        writePlainRecords(rows.map((h) => [h.name, h.kind, h.target, h.addedAt]));
        return;
      }
      if (rows.length === 0) {
        console.log(c.gray('No fleet hosts registered.'));
        console.log(c.gray('Add one with `hm fleet add ssh:studio`, `hm fleet add wsl:Ubuntu`, `hm fleet add docker:dev`, or `hm fleet add url:https://...`.'));
        return;
      }
      console.log(c.bold(c.cyan(`Registered fleet hosts (${rows.length}):`)));
      for (const h of rows) {
        const extra = h.kind === 'url' ? ` (tokenEnv=${h.tokenEnv})` : '';
        console.log(`  ${c.bold(asciiVerbatim(h.name))}  [${h.kind}]  ${asciiVerbatim(h.target)}${c.gray(extra)}`);
      }
      return;
    }

    if (sub === 'remove' || sub === 'rm') {
      rejectDisallowedFlags('remove', flags, [...ADD_ONLY_FLAGS, '--readonly', '--plain']);
      if (rest.length === 0) {
        throw usageError('`hm fleet remove` requires a fleet host name (e.g. `hm fleet remove studio`).', 'MISSING_ARG');
      }
      if (rest.length > 1) {
        throw usageError(`Unexpected argument "${cleanSingleLine(rest[1])}" for \`hm fleet remove\`.`, 'UNEXPECTED_ARG');
      }
      const res = removeFleetHost(rest[0], storeOpts);
      const target = formatFleetTargetSpec(res.removed);
      if (jsonMode) {
        console.log(JSON.stringify({ ok: true, removed: { ...res.removed, target } }, null, 2));
        return;
      }
      if (!ctx.quietMode) {
        console.log(c.green(`Removed fleet host "${asciiVerbatim(res.removed.name)}" (${asciiVerbatim(target)})`));
      }
      return;
    }

    if (sub === 'ping') {
      const disabled = getRemoteDisableReason({ env: deps.env || process.env });
      if (disabled) throw new CliError(disabled, { exitCode: 2, code: 'REMOTE_DISABLED' });
      rejectDisallowedFlags('ping', flags, [...ADD_ONLY_FLAGS, '--plain']);
      if (rest.length === 0) {
        throw usageError('`hm fleet ping` requires a registered host name (e.g. `hm fleet ping studio`).', 'MISSING_ARG');
      }
      if (rest.length > 1) {
        throw usageError(`Unexpected argument "${cleanSingleLine(rest[1])}" for \`hm fleet ping\`.`, 'UNEXPECTED_ARG');
      }
      // Read one verified registry snapshot for both host selection and custom token-env scrubbing.
      const { hosts } = listFleetHosts({ ...storeOpts, env: deps.env || process.env });
      const needle = rest[0].trim().toLowerCase();
      const host = hosts.find((h) => h.name.toLowerCase() === needle) || null;
      if (!host) {
        throw new CliError(`Fleet host "${cleanSingleLine(rest[0])}" not found.`, {
          exitCode: 1,
          code: 'FLEET_HOST_NOT_FOUND',
          hint: "Run 'hm fleet list' to see registered hosts.",
        });
      }
      const extraScrubEnv = hosts
        .filter((h) => h.kind === 'url' && typeof h.tokenEnv === 'string' && h.tokenEnv.trim())
        .map((h) => /** @type {{ tokenEnv: string }} */ (h).tokenEnv);
      const callFn = deps.callFleetTarget || callFleetTarget;
      const callEnv = deps.env || process.env;
      const result = await callFn(host, 'ping', {}, {
        ...storeOpts,
        extraScrubEnv,
        env: callEnv,
        readonly: flags.has('--readonly'),
        wakeStopped: true,
        timeoutMs: resolveTimeoutMs(ctx, callEnv, 15_000),
        signal,
      });
      if (jsonMode) {
        console.log(JSON.stringify({ ok: true, host: host.name, kind: host.kind, result }, null, 2));
        return;
      }
      console.log(
        `pong from ${asciiVerbatim(host.name)} (${host.kind}, v${result?.appVersion || '?'}, protocol v${result?.protocolVersion ?? '?'}${result?.readonly ? ', readonly' : ''})`
      );
      return;
    }

    throw usageError(`Unknown \`hm fleet\` subcommand "${cleanSingleLine(sub)}".`, 'UNKNOWN_ARG');
  } catch (err) {
    throw wrapFleetError(err);
  }
}

export async function cmdPreflight(ctx, deps, timeoutMs) {
  const { flags, positional, jsonMode, signal } = ctx;
  if (positional.length !== 2 || [...flags].some(flag => !GLOBAL_FLAG_SET.has(flag) && !['--json', '--format'].includes(flag))) {
    throw new CliError('Use hm remote preflight <registered-host> [--json].', { exitCode: 2, code: 'INVALID_ARG' });
  }
  const env = { ...process.env };
  deleteRemoteEnv(process.env);
  const { remotePreflight, formatPreflight } = await import('../fleet/preflight.js');
  const report = await remotePreflight(positional[1], { ...deps, env, signal, timeoutMs });
  console.log(jsonMode ? JSON.stringify(report, null, 2) : formatPreflight(report));
}

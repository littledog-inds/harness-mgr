import { asciiVerbatim, c, cErr } from '../ansi.js';
import { appendActivity } from '../activity-log.js';
import { getConfigPath, saveConfigSafe } from '../config.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { buildTelemetryPayload, readUsageStats, resolveTelemetryPolicy } from '../telemetry.js';
import { isQuietMode } from './plain.js';
import { CliError, cleanSingleLine, throwMissingArgumentError } from './shared.js';

const TELEMETRY_CONFIG_USAGE = 'hm config telemetry <on|off>';
const TELEMETRY_CONFIG_EXAMPLES = ['hm config telemetry on', 'hm config telemetry off'];
const TELEMETRY_CLI_USAGE = 'hm telemetry [status|preview|off] [--json]';
const TELEMETRY_CLI_EXAMPLES = ['hm telemetry status', 'hm telemetry preview', 'hm telemetry off'];

function sumCounterMap(map) {
  let total = 0;
  for (const val of Object.values(map || {})) {
    if (typeof val === 'number' && Number.isSafeInteger(val) && val > 0) total += val;
  }
  return total;
}

/**
 * Parse and validate `hm config telemetry <on|off>`.
 *
 * @param {any} _ctx
 * @param {string | undefined} val
 * @returns {boolean}
 */
export function parseTelemetryToggle(_ctx, val) {
  if (!val) {
    throwMissingArgumentError(
      { name: 'config', usage: TELEMETRY_CONFIG_USAGE, examples: TELEMETRY_CONFIG_EXAMPLES },
      'Missing required value <on|off> for `hm config telemetry`.'
    );
  }
  if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
    throw new CliError(`Invalid telemetry setting "${cleanSingleLine(val)}". Expected \`on\` or \`off\`.`, {
      exitCode: 2,
      code: 'INVALID_ARG',
      usage: TELEMETRY_CONFIG_USAGE,
      examples: TELEMETRY_CONFIG_EXAMPLES,
      hint: "Run 'hm config --help' for details.",
    });
  }
  return val === 'on' || val === 'true';
}

/**
 * Render the result of `hm config telemetry <on|off>`.
 *
 * @param {any} ctx
 * @param {boolean} enabled
 * @param {{ path?: string }} saved
 * @param {(...args: unknown[]) => void} logWrite
 */
export function renderTelemetryConfigSaved(ctx, enabled, saved, logWrite) {
  const cfgPath = saved?.path || getConfigPath();
  const policy = resolveTelemetryPolicy({
    config: { telemetry: enabled },
    env: process.env,
    flags: ctx.flags,
    noInput: ctx.noInput,
    jsonMode: Boolean(ctx.jsonMode),
  });
  if (ctx.flags.has('--json')) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          key: 'telemetry',
          value: enabled,
          effective: policy.enabled,
          ...(policy.suppressedBy.length ? { suppressedBy: [...policy.suppressedBy] } : {}),
          mode: policy.mode,
          networkTransmission: false,
          path: cfgPath,
        },
        null,
        2
      )
    );
    return;
  }
  const displayPath = asciiVerbatim(cleanSingleLine(cfgPath));
  if (enabled && policy.suppressedBy.length > 0) {
    logWrite(
      `Opt-in local usage metrics saved as ${c.green('ON')} (suppressed this run by ${c.cyan(policy.suppressedBy.join(', '))}; local-only, zero network) (${c.gray(displayPath)}).`
    );
    return;
  }
  logWrite(
    `Opt-in local usage metrics are now ${enabled ? c.green('ON') : c.yellow('OFF')} (local-only, zero network) (${c.gray(displayPath)}).`
  );
}

/**
 * Execute `hm telemetry [status|preview|off] [--json]`.
 *
 * @param {any} ctx
 */
export async function cmdTelemetry(ctx) {
  const { flags, positional } = ctx;
  const sub = String(positional[0] || 'status').trim().toLowerCase();
  const quiet = isQuietMode(ctx);
  const logWrite = (...args) => {
    if (!quiet) console.log(...args);
  };

  if (sub === 'status') {
    const policy = resolveTelemetryPolicy({
      env: process.env,
      flags,
      noInput: ctx.noInput,
      jsonMode: Boolean(ctx.jsonMode),
    });
    const statsRes = readUsageStats();
    if (!statsRes.valid) {
      throw new CliError(`Telemetry stats file is ${statsRes.status}: ${asciiVerbatim(cleanSingleLine(statsRes.path))}`, {
        exitCode: 1,
        code: statsRes.status === 'unreadable' ? 'TELEMETRY_UNREADABLE' : 'TELEMETRY_CORRUPT',
      });
    }
    const totals = {
      commands: sumCounterMap(statsRes.stats.command),
      tuiTabs: sumCounterMap(statsRes.stats.tuiTab),
    };
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: JSON_SCHEMA_VERSION,
            command: 'telemetry',
            subcommand: 'status',
            optedIn: policy.optedIn,
            enabled: policy.enabled,
            mode: policy.mode,
            networkTransmission: false,
            suppressedBy: [...policy.suppressedBy],
            reason: policy.reason,
            statsPath: statsRes.path,
            statsExists: statsRes.exists,
            totals,
          },
          null,
          2
        )
      );
      return;
    }
    const suppressText =
      policy.suppressedBy.length > 0 ? c.yellow(policy.suppressedBy.join(', ')) : c.gray('none');
    const effText = policy.enabled
      ? c.green('ON (local counters only)')
      : c.yellow(`OFF (${policy.reason || 'disabled'})`);
    console.log(`\n${c.bold(c.cyan('Harness Manager Usage Metrics (Phase 1: Local-Only)'))}`);
    console.log(`  Opt-in config:       ${policy.optedIn ? c.green('on') : c.yellow('off')} ${c.gray('(default: off)')}`);
    console.log(`  Effective status:    ${effText}`);
    console.log(`  Active suppressors:  ${suppressText}`);
    console.log(`  Network sending:     ${c.green('disabled')} ${c.gray('(Phase 1 never sends network requests)')}`);
    console.log(
      `  Local counter file:  ${c.gray(asciiVerbatim(cleanSingleLine(statsRes.path)))} ${c.gray(statsRes.exists ? '(present)' : '(not created)')}`
    );
    console.log(`  Recorded counts:     ${c.cyan(`${totals.commands} command(s), ${totals.tuiTabs} TUI tab(s)`)}`);
    console.log(
      `\n  Controls: ${c.bold('hm config telemetry on')}  ·  ${c.bold('hm telemetry preview')}  ·  ${c.bold('hm telemetry off')}\n`
    );
    return;
  }

  if (sub === 'preview') {
    const built = buildTelemetryPayload();
    if (!built.ok || !built.payload) {
      const code =
        built.status === 'unreadable'
          ? 'TELEMETRY_UNREADABLE'
          : built.status === 'corrupt'
            ? 'TELEMETRY_CORRUPT'
            : 'TELEMETRY_INVALID';
      throw new CliError(`Telemetry payload validation failed: ${built.errors.join('; ')}`, {
        exitCode: 1,
        code,
      });
    }
    console.log(JSON.stringify(built.payload, null, 2));
    return;
  }

  if (sub === 'off') {
    const autoBackup = await import('../auto-backup.js');
    const backup = autoBackup.snapshotBeforeMutationSync('config', autoBackup.hmConfigTargets());
    if (backup && !backup.ok && !quiet) {
      console.error(cErr.yellow(`Warning: pre-config backup failed: ${cleanSingleLine(backup.error)}`));
    }
    const res = saveConfigSafe({ telemetry: false });
    const saveErr = res.ok === true ? null : res.error;
    appendActivity({
      source: 'cli',
      action: 'config',
      targets: ['telemetry'],
      outcome: res.ok ? 'ok' : 'failed',
      summary: 'hm telemetry off',
      ...(backup?.ok ? { backupId: backup.backupId } : {}),
      ...(saveErr ? { error: saveErr } : {}),
    });
    if (!res.ok) {
      throw new CliError(`Failed to disable telemetry: ${cleanSingleLine(saveErr || 'unknown error')}`, {
        exitCode: 1,
        code: 'CONFIG_WRITE_FAILED',
        details: { path: cleanSingleLine(res.path || getConfigPath()) },
      });
    }
    const writtenPath = res.path || getConfigPath();
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: JSON_SCHEMA_VERSION,
            command: 'telemetry',
            subcommand: 'off',
            ok: true,
            optedIn: false,
            enabled: false,
            mode: 'local-only',
            networkTransmission: false,
            path: writtenPath,
          },
          null,
          2
        )
      );
      return;
    }
    logWrite(
      `Opt-in local usage metrics are now ${c.yellow('OFF')} (local-only, zero network) (${c.gray(asciiVerbatim(cleanSingleLine(writtenPath)))}).`
    );
    return;
  }

  throw new CliError(`Unknown telemetry subcommand "${cleanSingleLine(sub)}". Expected \`status\`, \`preview\`, or \`off\`.`, {
    exitCode: 2,
    code: 'INVALID_ARG',
    usage: TELEMETRY_CLI_USAGE,
    examples: TELEMETRY_CLI_EXAMPLES,
    hint: "Run 'hm telemetry --help' for details.",
  });
}

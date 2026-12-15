// CLI side of the self-PATH shadow check (#519): the interactive stderr warning and the post-update fix prompt.

import { cErr } from '../ansi.js';
import { canPromptInteractively, cleanSingleLine, isAbortError, promptConfirm } from './shared.js';
import { isQuietMode } from './plain.js';
import {
  FIX_PATH_COMMAND,
  checkHmSelfInstalls,
  describeHmInstall,
  isPathCheckDisabled,
  isPathCheckSilenced,
} from '../doctor/path-check.js';

// `doctor` and `self-update` report shadowing themselves; the rest speak a protocol or feed a shell.
const NO_WARNING_COMMANDS = new Set(['doctor', 'repair', 'self-update', 'mcp-server', 'troubleshoot-report', 'completion', 'remote', 'help', 'version']);
const MUTED_FLAGS = ['--json', '--plain', '-q', '--quiet', '--ci', '--format'];

/**
 * Print a two-line stderr warning on interactive runs when another `hm` is on PATH.
 *
 * @param {any} ctx
 * @param {string} cmdName Canonical command name.
 * @param {{ check?: typeof checkHmSelfInstalls, env?: Record<string, string | undefined>, stdin?: any, stdout?: any, stderr?: any }} [deps]
 * @returns {Promise<boolean>} true when a warning was written.
 */
export async function maybeWarnPathShadow(ctx, cmdName, deps = {}) {
  const env = deps.env || process.env;
  const stderr = deps.stderr || process.stderr;
  if (NO_WARNING_COMMANDS.has(cmdName) || MUTED_FLAGS.some((f) => ctx.flags.has(f)) || isPathCheckDisabled(env)) return false;
  if (!canPromptInteractively({ flags: ctx.flags, env, stdin: deps.stdin, stdout: deps.stdout, stderr })) return false;
  try {
    const found = await (deps.check || checkHmSelfInstalls)({ env });
    if (!found || isPathCheckSilenced(found.fingerprint)) return false;
    const others = found.shadowed.map(describeHmInstall).join(', ');
    stderr.write(
      `${cErr.yellow('Warning:')} ${cleanSingleLine(`${describeHmInstall(found.active)} shadows ${others} on PATH.`)}\n` +
        `         Fix: ${FIX_PATH_COMMAND}  (silence: HM_NO_PATH_CHECK=1)\n`
    );
    return true;
  } catch {
    return false; // advisory only: never fail the requested command
  }
}

/**
 * After a successful self-update, check whether an `hm` earlier on PATH shadows the updated install.
 * Offers the verified cleanup on an interactive terminal; otherwise prints the command.
 *
 * @param {any} ctx
 * @param {{
 *   check?: typeof checkHmSelfInstalls,
 *   env?: Record<string, string | undefined>,
 *   currentEntryPath?: string,
 *   canPrompt?: boolean,
 *   confirm?: (question: string) => Promise<boolean>,
 *   write?: (line: string) => void,
 *   applyOptions?: Record<string, any>,
 *   updated?: boolean,
 * }} [deps]
 * @returns {Promise<null | { active: string, updated: string, fixCommand: string, fixed: boolean }>}
 */
export async function checkPostUpdatePathShadow(ctx, deps = {}) {
  const env = deps.env || process.env;
  if (env.HM_NO_PATH_CHECK === '1') return null;
  const write = deps.write || ((line) => process.stderr.write(`${line}\n`));
  try {
    const found = await (deps.check || checkHmSelfInstalls)({ env });
    if (!found) return null;
    const { planHmShadowedFix, applyDoctorFix } = await import('../doctor-fixers.js');
    const planOpts = deps.currentEntryPath ? { currentEntryPath: deps.currentEntryPath } : {};
    const overview = await planHmShadowedFix(found.item, planOpts);
    const running = (overview.installs || []).filter((i) => i.isCurrentProcess);
    // Nothing earlier on PATH shadows us when we are the active copy, or are not on PATH at all.
    if (running.length === 0 || running.some((i) => i.isActive)) return null;
    const updated = running[0];
    const active = (overview.installs || []).find((i) => i.isActive);
    const summary = { active: active?.execPath ?? null, updated: updated.execPath, fixCommand: FIX_PATH_COMMAND, fixed: false };

    write(
      `${cErr.yellow('Warning:')} ${cleanSingleLine(`${describeHmInstall(active)} is earlier on PATH and shadows ${deps.updated === false ? 'this' : 'the updated'} ${describeHmInstall(updated)}.`)}`
    );
    const printCommand = () => {
      write(`Fix: ${FIX_PATH_COMMAND}`);
      write(cleanSingleLine(`If the older hm does not know --fix-path, run: ${updated.execPath} doctor --fix-path`));
    };
    const canPrompt =
      deps.canPrompt ??
      (!ctx.flags.has('--json') && !isQuietMode(ctx) && !ctx.flags.has('--yes') && !ctx.flags.has('-y') && canPromptInteractively(ctx));
    if (!canPrompt) {
      printCommand();
      return summary;
    }

    const plan = await planHmShadowedFix(found.item, { ...planOpts, keepPath: updated.execPath });
    const removesActive = plan.status === 'planned' && plan.removed.some((r) => r.execPath === active?.execPath);
    if (!removesActive) {
      write(cleanSingleLine(plan.reason || plan.error || 'The active copy cannot be removed automatically.'));
      for (const line of String(plan.manualGuidance || '').split('\n').filter(Boolean)) write(`  ${cleanSingleLine(line)}`);
      return summary;
    }
    for (const line of plan.previewLines) write(`  ${cleanSingleLine(line)}`);
    const confirm = deps.confirm || ((q) => promptConfirm(q, { signal: ctx.signal }));
    if (!(await confirm('Remove the shadowing hm install(s) now? [y/N]: '))) {
      printCommand();
      return summary;
    }
    const res = await applyDoctorFix(plan, {
      signal: ctx.signal,
      onLine: (line) => write(cleanSingleLine(line)),
      ...deps.applyOptions,
    });
    summary.fixed = Boolean(res.ok && res.status === 'applied' && !res.partial);
    write(cleanSingleLine(res.message || res.error || (summary.fixed ? 'Removed.' : 'Cleanup did not complete.')));
    if (!summary.fixed) printCommand();
    return summary;
  } catch (err) {
    if (isAbortError(err)) throw err;
    write(cleanSingleLine(`Could not check PATH for shadowing hm installs: ${err?.message || err}`));
    return null;
  }
}

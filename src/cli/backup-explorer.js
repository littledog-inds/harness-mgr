// CLI handlers for Time Machine backup exploration (#646):
// `hm backup log [path]`, `hm backup show <ref> [--changed]`, `hm backup diff <refA> [<refB>|--live] [path] [--stat]`.

import { asciiVerbatim, c, cErr, getIconMode, padRight } from '../ansi.js';
import { formatBytes } from '../updater.js';
import {
  diffBackupSnapshot,
  getBackupSnapshot,
  listBackupSnapshots,
  resolveBackupSnapshotRef,
} from '../backup.js';
import { formatLocalBackupTime } from '../backup-time.js';
import {
  buildBackupLog,
  classifyBackupEntryCategory,
  classifyTriggerFamily,
  diffSnapshots,
  resolveSnapshotRef,
} from '../backup-catalog.js';
import { cleanSingleLine, CliError } from './shared.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { redactBackupPath } from '../backup-restore-path.js';

export const redactBackupDiffText = (val, preserveHomePaths = false) =>
  redactBackupPath(val, { preserveHomePaths, singleLine: true }).path;
export const redactBackupJsonPath = (val) => redactBackupPath(val, { preserveHomePaths: true, singleLine: false });
export const cleanRedactedSingleLine = (val) => cleanSingleLine(redactBackupDiffText(val));

function redactBackupDiffResultForJson(res) {
  return {
    ...res,
    files: (res.files || []).map((f) => {
      const checked = redactBackupJsonPath(f.path);
      return {
        ...f,
        path: checked.path,
        restoreSelector: checked.redacted ? null : checked.path,
        ...(checked.redacted ? { pathRedacted: true } : {}),
        ...(f.error ? { error: redactBackupDiffText(f.error) } : {}),
      };
    }),
  };
}

const LOG_USAGE = 'hm backup log [path] [--harness <id>] [--trigger <type>] [--limit <N|all>] [--json]';
const LOG_EXAMPLES = ['hm backup log', 'hm backup log --limit 10', 'hm backup log ~/.zshrc', 'hm backup log --harness claude --trigger manual'];
const SHOW_USAGE = 'hm backup show <id|ref> [--changed] [--json]';
const SHOW_EXAMPLES = ['hm backup show <id>', 'hm backup show HEAD --changed', 'hm backup list'];
const DIFF_USAGE = 'hm backup diff <refA> [<refB>|--live] [path] [--stat] [--cwd <dir>] [--json]';
const DIFF_EXAMPLES = ['hm backup diff <id>', 'hm backup diff <idA> <idB> --stat', 'hm backup diff <id> --live config.json'];

/**
 * Format an ISO timestamp in local time (`YYYY-MM-DD HH:MM:SS`).
 *
 * @param {string | null | undefined} isoStr
 * @returns {string}
 */
export function formatLocalTimestamp(isoStr) {
  const ms = Date.parse(String(isoStr || ''));
  if (!Number.isFinite(ms)) return cleanSingleLine(String(isoStr || 'unknown'));
  const d = new Date(ms);
  const pad2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function formatTriggerChip(trigger, pinned = false) {
  const fam = classifyTriggerFamily(trigger);
  const badge =
    fam === 'manual'
      ? c.cyan('[manual]')
      : fam === 'auto'
        ? c.gray('[auto]')
        : fam === 'pre-restore'
          ? c.yellow('[pre-restore]')
          : c.yellow('[pre-op]');
  if (!pinned) return badge;
  const star = getIconMode() === 'ascii' ? '*' : '★';
  return `${badge} ${c.green(`${star}[pinned]`)}`;
}

function formatStatusGlyph(status) {
  if (status === 'added') return c.green('+');
  if (status === 'removed' || status === 'missing') return c.red('-');
  if (status === 'symlink-changed') return c.magenta('L');
  if (status === 'modified') return c.yellow('~');
  return c.gray('=');
}

function formatSizeDelta(delta) {
  const n = Number(delta) || 0;
  if (n === 0) return c.gray('0 B');
  return n > 0 ? c.green(`+${formatBytes(n)}`) : c.red(`-${formatBytes(Math.abs(n))}`);
}

function parseLogLimit(rawLimit) {
  if (rawLimit === null || rawLimit === undefined) return undefined;
  const s = String(rawLimit).trim().toLowerCase();
  if (s === 'all' || s === '0') return undefined;
  const n = Number.parseInt(s, 10);
  if (!Number.isInteger(n) || n <= 0) {
    throw new CliError(`Invalid \`--limit\` value "${cleanSingleLine(rawLimit)}". Use a positive integer or \`all\`.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Example: `hm backup log --limit 10` or `hm backup log --limit all`.',
    });
  }
  return n;
}

/**
 * Resolve a CLI snapshot ref (exact id, `HEAD`, `latest`, `HEAD~N`, `-N`, `before:<local-time>`,
 * `last-pre-restore`, or unique prefix) to a concrete id.
 *
 * @param {string} rawRef
 * @param {{ ok?: boolean, snapshots?: any[], code?: string, error?: string } | null} [listed]
 * @param {Record<string, any>} [storeOpts]
 * @returns {{ ok: boolean, id?: string, index?: number, code?: string, error?: string, matches?: string[] }}
 */
export function resolveCliSnapshotId(rawRef, listed = null, storeOpts = {}) {
  /** @type {any} */
  const store = listed || listBackupSnapshots(storeOpts);
  if (!store?.ok) return { ok: false, code: store?.code || 'EIO', error: store?.error || 'Unable to read backup store' };
  const snaps = store.snapshots || [];
  const res = resolveSnapshotRef(rawRef, snaps);
  if (res.ok) {
    if (res.isEmpty || !res.snapshot?.id) return { ok: false, code: 'ENOENT', error: `Snapshot "${cleanSingleLine(rawRef)}" not found` };
    return { ok: true, id: res.snapshot.id, index: res.index };
  }
  if (res.code !== 'EAMBIGUOUS') {
    const fallback = resolveBackupSnapshotRef(rawRef, storeOpts);
    if (fallback?.ok && fallback.id) {
      const idx = snaps.findIndex((s) => s?.id === fallback.id);
      return { ok: true, id: fallback.id, index: idx };
    }
    if (fallback && (fallback.code === 'EAMBIGUOUS' || fallback.code === 'ENOENT' || fallback.code === 'EINVAL')) {
      return fallback;
    }
  }
  return res;
}

/**
 * `hm backup log [path] [--harness <id>] [--trigger <type>] [--limit <N|all>] [--json]`.
 *
 * @param {Record<string, any>} ctx
 * @param {{ failUsage: Function, reportError: Function }} helpers
 */
export function runBackupLog(ctx, { failUsage, reportError }) {
  const { flags, positional } = ctx;
  if (positional.length > 2) {
    failUsage(ctx, 'Too many arguments for `hm backup log [path]`.', { usage: LOG_USAGE, examples: LOG_EXAMPLES });
    return;
  }
  const targetPath = positional.length === 2 ? String(positional[1] ?? '').trim() : null;
  if (positional.length === 2 && !targetPath) {
    failUsage(ctx, 'Target [path] for `hm backup log [path]` cannot be empty or whitespace.', { usage: LOG_USAGE, examples: LOG_EXAMPLES });
    return;
  }
  const limit = parseLogLimit(ctx.cliLimitOverride);
  const res = buildBackupLog({
    ...(targetPath ? { path: targetPath } : {}),
    ...(ctx.cliHarness ? { harness: ctx.cliHarness } : {}),
    ...(ctx.cliTrigger ? { trigger: ctx.cliTrigger } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  if (!res.ok) {
    reportError(ctx, res, 1);
    return;
  }
  if (flags.has('--json')) {
    console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
    return;
  }
  if (res.incomplete && Array.isArray(res.unreadableSnapshots) && res.unreadableSnapshots.length > 0) {
    console.error(cErr.yellow(`Warning: ${res.unreadableSnapshots.length} unreadable/corrupt snapshot manifest(s) omitted; log may be incomplete.`));
  }

  if (res.mode === 'path') {
    const revisions = res.revisions || [];
    const cat = classifyBackupEntryCategory(res.path || targetPath || '');
    const catTag = cat === 'shell-profile' ? ` ${c.magenta('[shell]')}` : '';
    console.log(`\n${c.bold(c.cyan(`Backup History`))}${catTag} ${asciiVerbatim(cleanSingleLine(res.path || targetPath || ''))}`);
    if (revisions.length === 0) {
      console.log(c.gray('  No recorded revisions match the current filters.\n'));
      return;
    }
    for (const r of revisions) {
      const hashShort = r.sha256 ? c.gray(r.sha256.slice(0, 8)) : c.gray('--------');
      const note = r.note ? `  ${c.gray(cleanSingleLine(r.note))}` : '';
      console.log(
        `  ${formatStatusGlyph(r.status)} ${padRight(c.cyan(r.snapshotId), 28)} ${padRight(c.gray(formatLocalTimestamp(r.createdAt)), 21)} ` +
          `${padRight(formatTriggerChip(r.trigger, r.pinned), 20)} ${padRight(hashShort, 10)} ${padRight(formatSizeDelta(r.sizeDelta), 10)}${note}`
      );
    }
    console.log('');
    return;
  }

  const entries = res.entries || [];
  if (entries.length === 0) {
    console.log(c.gray('No backup snapshots match the requested log filters.'));
    return;
  }
  console.log(`\n${c.bold(c.cyan(`Backup Log (${entries.length}${res.truncated ? ` of ${res.totalSnapshots}` : ''})`))}\n`);
  for (const e of entries) {
    const deltaStr =
      `${c.green(`+${e.delta.added}`)} ${c.yellow(`~${e.delta.modified + e.delta.symlinkChanged}`)} ${c.red(`-${e.delta.removed}`)}`;
    const shellTag = e.hasShellProfileChanges ? ` ${c.magenta('[shell]')}` : '';
    const note = e.note ? `  ${c.gray(cleanSingleLine(e.note))}` : '';
    console.log(
      `${c.bold(c.cyan(e.id))}  ${c.gray(formatLocalTimestamp(e.createdAt))}  ${formatTriggerChip(e.trigger, e.pinned)}  ${deltaStr}${shellTag}${note}`
    );
    const maxListed = 8;
    const files = e.changedFiles || [];
    for (const f of files.slice(0, maxListed)) {
      const fCat = f.category === 'shell-profile' ? `${c.magenta('[shell]')} ` : '';
      console.log(`  ${formatStatusGlyph(f.status)} ${fCat}${asciiVerbatim(cleanSingleLine(f.path))} ${c.gray(`(${formatSizeDelta(f.sizeDelta)})`)}`);
    }
    if (files.length > maxListed) {
      console.log(c.gray(`  ... and ${files.length - maxListed} more changed file(s)`));
    }
    if (files.length === 0) {
      console.log(c.gray(`  (no file changes vs ${e.previousSnapshotId || 'previous snapshot'})`));
    }
    console.log('');
  }
}

/**
 * `hm backup show <id|ref> [--changed] [--json]`.
 *
 * @param {Record<string, any>} ctx
 * @param {{ failUsage: Function, throwMissingBackupArg: Function, reportError: Function, formatTriggerBadge: Function }} helpers
 */
export function runBackupShow(ctx, { failUsage, throwMissingBackupArg, reportError, formatTriggerBadge }) {
  const { flags, positional } = ctx;
  if (positional.length > 2) {
    failUsage(ctx, 'Too many arguments for `hm backup show <id>`.', { usage: SHOW_USAGE, examples: SHOW_EXAMPLES });
    return;
  }
  const rawRef = positional[1];
  if (!rawRef) {
    throwMissingBackupArg(SHOW_USAGE, SHOW_EXAMPLES, 'Missing required snapshot <id> for `hm backup show <id>`.');
    return;
  }
  const resolved = resolveCliSnapshotId(rawRef);
  const targetId = resolved.ok ? resolved.id : rawRef;
  const res = getBackupSnapshot(targetId);
  if (!res.ok) {
    reportError(ctx, resolved.ok ? res : resolved, 1);
    return;
  }
  const changedOnly = flags.has('--changed');
  if (changedOnly) {
    const diffRes = diffSnapshots('prev', res.snapshot.id, { includeDiff: false });
    if (!diffRes.ok) {
      reportError(ctx, diffRes, 1);
      return;
    }
    const changed = diffRes.files.filter((f) => f.status !== 'identical');
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: JSON_SCHEMA_VERSION,
            ...res,
            changedOnly: true,
            previousSnapshotId: diffRes.fromSnapshotId,
            summary: diffRes.summary,
            changedEntries: changed,
          },
          null,
          2
        )
      );
      return;
    }
    const s = res.snapshot;
    console.log(`\n${c.bold(c.cyan(`Snapshot ${s.id}`))} ${c.gray(`(changed vs ${diffRes.fromSnapshotId || 'empty'})`)}`);
    console.log(`  Created:  ${cleanSingleLine(formatLocalBackupTime(s.createdAt))} ${c.gray(`(${cleanSingleLine(s.createdAt)})`)}`);
    console.log(`  Trigger:  ${formatTriggerBadge(s.trigger, s.pinned === true)}`);
    if (s.pinned) console.log(`  Pinned:   ${c.green('yes')}`);
    if (s.note) console.log(`  Note:     ${cleanSingleLine(s.note)}`);
    console.log(`\n${c.bold(`Changed Entries (${changed.length}):`)}`);
    if (changed.length === 0) {
      console.log(c.gray('  (no entries changed relative to the previous snapshot)'));
    } else {
      for (const f of changed) {
        const catTag = f.category === 'shell-profile' ? `${c.magenta('[shell]')} ` : '';
        console.log(`  ${formatStatusGlyph(f.status)} ${padRight(c.gray(f.status), 16)} ${catTag}${asciiVerbatim(cleanSingleLine(f.path))}`);
      }
    }
    console.log('');
    return;
  }

  if (flags.has('--json')) {
    console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
    return;
  }
  if (res.incomplete && Array.isArray(res.unreadableSnapshots) && res.unreadableSnapshots.length > 0) {
    console.error(cErr.yellow(`Warning: ${res.unreadableSnapshots.length} unreadable/corrupt snapshot manifest(s) omitted; log may be incomplete.`));
  }
  const s = res.snapshot;
  console.log(`\n${c.bold(c.cyan(`Snapshot ${s.id}`))}`);
  console.log(`  Created:  ${cleanSingleLine(formatLocalBackupTime(s.createdAt))} ${c.gray(`(${cleanSingleLine(s.createdAt)})`)}`);
  console.log(`  Trigger:  ${formatTriggerBadge(s.trigger, s.pinned === true)}`);
  if (s.pinned) console.log(`  Pinned:   ${c.green('yes')}`);
  if (s.note) console.log(`  Note:     ${cleanSingleLine(s.note)}`);
  console.log(`  Platform: ${cleanSingleLine(s.platform)} (hm v${cleanSingleLine(s.hmVersion || '?')})`);
  console.log(`\n${c.bold(`Files (${s.entries.length}):`)}`);
  for (const e of s.entries) {
    const meta = e.kind === 'symlink' ? c.yellow(`symlink -> ${asciiVerbatim(cleanSingleLine(e.symlinkTarget || ''))}`) : c.gray(formatBytes(e.sizeBytes));
    const catTag = classifyBackupEntryCategory(e) === 'shell-profile' ? `${c.magenta('[shell]')} ` : '';
    console.log(`  ${padRight(meta, 14)} ${catTag}${asciiVerbatim(cleanSingleLine(e.path))}`);
  }
  if (s.skipped.length > 0) {
    console.log(`\n${c.bold(`Skipped (${s.skipped.length}):`)}`);
    for (const sk of s.skipped) {
      console.log(`  ${padRight(c.yellow(cleanSingleLine(sk.reason)), 18)} ${asciiVerbatim(cleanSingleLine(sk.path))}`);
    }
  }
  console.log('');
}

function renderDiffStatOutput(res, headerText) {
  const files = Array.isArray(res?.files) ? res.files : [];
  const changed = files.filter((f) => f.status !== 'identical');
  console.log(`\n${c.bold(c.cyan(headerText))}`);
  if (changed.length === 0) {
    console.log(c.green('  No differences.\n'));
    return;
  }
  for (const f of changed) {
    const catTag = f.category === 'shell-profile' ? `${c.magenta('[shell]')} ` : '';
    const extra =
      f.status === 'error'
        ? c.yellow(`(${cleanRedactedSingleLine(f.error || 'error')})`)
        : f.stats && (f.stats.added || f.stats.removed)
          ? c.gray(`(+${f.stats.added || 0}/-${f.stats.removed || 0})`)
          : c.gray(`(${f.status})`);
    console.log(`  ${formatStatusGlyph(f.status)} ${padRight(c.gray(f.status), 16)} ${catTag}${asciiVerbatim(cleanRedactedSingleLine(f.path))} ${extra}`);
  }
  const s = res.summary || {
    added: changed.filter((f) => f.status === 'added').length,
    modified: changed.filter((f) => f.status === 'modified').length,
    removed: changed.filter((f) => f.status === 'removed' || f.status === 'missing').length,
    symlinkChanged: changed.filter((f) => f.status === 'symlink-changed').length,
    identical: files.length - changed.length,
  };
  console.log(
    `\n  ${c.green(`+${s.added || 0} added`)}  ${c.yellow(`~${(s.modified || 0) + (s.symlinkChanged || 0)} modified`)}  ${c.red(`-${s.removed || 0} removed`)}  ${c.gray(`${s.identical || 0} unchanged`)}\n`
  );
}

/**
 * `hm backup diff <refA> [<refB>|--live] [path] [--stat] [--cwd <dir>] [--json]`.
 *
 * @param {Record<string, any>} ctx
 * @param {{ failUsage: Function, throwMissingBackupArg: Function, reportError: Function, resolveValidatedBackupCwd: Function }} helpers
 */
export function runBackupDiff(ctx, { failUsage, throwMissingBackupArg, reportError, resolveValidatedBackupCwd }) {
  const { flags, positional } = ctx;
  const forceLive = flags.has('--live');
  const statMode = flags.has('--stat');
  const jsonMode = flags.has('--json');
  const maxPos = forceLive ? 3 : 4;
  if (positional.length > maxPos) {
    failUsage(ctx, 'Too many arguments for `hm backup diff <refA> [<refB>|--live] [path]`. Quote paths containing spaces.', {
      usage: DIFF_USAGE,
      examples: DIFF_EXAMPLES,
    });
    return;
  }
  const refA = positional[1];
  if (!refA) {
    throwMissingBackupArg(DIFF_USAGE, DIFF_EXAMPLES, 'Missing required snapshot <id> for `hm backup diff <refA> [<refB>|--live] [path]`.');
    return;
  }
  for (let i = 2; i < positional.length; i++) {
    if (!String(positional[i] ?? '').trim()) {
      failUsage(ctx, 'Target [path] or snapshot ref for `hm backup diff` cannot be empty or whitespace.', {
        usage: DIFF_USAGE,
        examples: DIFF_EXAMPLES,
      });
      return;
    }
  }

  const listed = listBackupSnapshots();
  const snaps = listed?.ok ? listed.snapshots || [] : [];
  const resolveRefForDiff = (raw, relOpts = {}) => {
    const r = listed?.ok ? resolveSnapshotRef(raw, snaps, relOpts) : null;
    if (r?.ok || r?.code === 'EAMBIGUOUS') return r;
    const fb = resolveBackupSnapshotRef(raw);
    if (fb?.ok && fb.id) {
      const idx = snaps.findIndex((s) => s?.id === fb.id);
      return { ok: true, snapshot: idx >= 0 ? snaps[idx] : { id: fb.id }, index: idx, isEmpty: false };
    }
    return fb?.code === 'EAMBIGUOUS' ? fb : r;
  };
  const resolvedA = resolveRefForDiff(refA);
  let isSnapToSnap = false;
  let resolvedRefA = resolvedA?.ok && resolvedA.snapshot?.id ? resolvedA.snapshot.id : refA;
  /** @type {string | null} */
  let resolvedRefB = null;
  let targetPath = null;

  if (!forceLive && positional.length === 4) {
    isSnapToSnap = true;
    const refB = String(positional[2]);
    const maybeB = resolveRefForDiff(refB, { relativeToIndex: resolvedA?.index });
    if (maybeB?.ok) {
      resolvedRefB = maybeB.isEmpty ? null : maybeB.snapshot?.id || refB;
    } else if (maybeB) {
      reportError(ctx, maybeB, maybeB.code === 'EINVAL' || maybeB.code === 'EAMBIGUOUS' ? 2 : 1);
      return;
    } else {
      resolvedRefB = refB;
    }
    targetPath = String(positional[3]);
  } else if (!forceLive && positional.length === 3) {
    const arg2 = String(positional[2]);
    const maybeB = resolveRefForDiff(arg2, { relativeToIndex: resolvedA?.index });
    if (maybeB?.ok) {
      isSnapToSnap = true;
      resolvedRefB = maybeB.isEmpty ? null : maybeB.snapshot?.id || arg2;
    } else if (maybeB?.code === 'EAMBIGUOUS') {
      reportError(ctx, maybeB, 2);
      return;
    } else {
      targetPath = arg2;
    }
  } else if (positional.length === 3) {
    targetPath = String(positional[2]);
  }

  let res;
  if (isSnapToSnap) {
    // Preserve operand direction (`refA -> refB`, including `oldest -> empty` when `refB` is `prev` of oldest).
    res = diffSnapshots(resolvedRefA, resolvedRefB, {
      ...(targetPath ? { path: targetPath } : {}),
      includeDiff: !statMode,
    });
  } else {
    const projectCwd = resolveValidatedBackupCwd(flags, ctx.cliCwd);
    res = diffBackupSnapshot(resolvedRefA, targetPath, projectCwd ? { extraAllowedRoots: [projectCwd] } : {});
    if (res.ok) {
      const summary = { added: 0, removed: 0, modified: 0, symlinkChanged: 0, identical: 0, errors: 0, total: res.files.length };
      for (const f of res.files) {
        if (f.status === 'error') summary.errors += 1;
        else if (f.status === 'identical') summary.identical += 1;
        else if (f.status === 'missing') summary.removed += 1;
        else if (f.kind === 'symlink') summary.symlinkChanged += 1;
        else if (f.status === 'modified') summary.modified += 1;
        else if (f.status === 'added') summary.added += 1;
      }
      res = { ...res, mode: 'snapshot-to-live', summary };
    }
  }

  if (!res.ok) {
    reportError(ctx, res, 1);
    return;
  }
  const hasErrors = res.files.some((f) => f.status === 'error');
  const hasDifferences = res.files.some((f) => f.status !== 'identical' && f.status !== 'error');
  if (jsonMode) {
    const redactedRes = redactBackupDiffResultForJson(res);
    const outFiles = statMode ? redactedRes.files.map(({ unifiedLines: _u, diff: _d, ...rest }) => rest) : redactedRes.files;
    console.log(
      JSON.stringify(
        { schemaVersion: JSON_SCHEMA_VERSION, ...redactedRes, files: outFiles, ...(statMode ? { stat: true } : {}), ok: !hasErrors, hasErrors, hasDifferences },
        null,
        2
      )
    );
    if (hasErrors || hasDifferences) process.exitCode = 1;
    return;
  }
  if (statMode) {
    const header = isSnapToSnap
      ? `Backup Diffstat: ${res.fromSnapshotId || 'empty'} -> ${res.toSnapshotId}`
      : `Backup Diffstat: ${res.snapshotId} -> live`;
    renderDiffStatOutput(res, header);
    if (res.scopeWarning) console.error(cErr.yellow(`Note: ${cleanSingleLine(res.scopeWarning)}`));
    if (hasErrors || hasDifferences) process.exitCode = 1;
    return;
  }
  let changedCount = 0;
  for (const f of res.files) {
    if (f.status === 'identical') continue;
    changedCount += 1;
    if (f.status === 'error') {
      console.error(cErr.yellow(`! ${asciiVerbatim(cleanRedactedSingleLine(f.path))}: ${cleanRedactedSingleLine(f.error || 'diff unavailable')}`));
      continue;
    }
    f.unifiedLines.forEach((line, i) => {
      const isPathLine = i < 2 || (f.kind === 'symlink' && /^[-+ ]symlink -> /.test(line));
      console.log(isPathLine ? asciiVerbatim(line) : line);
    });
    console.log('');
  }
  if (hasErrors || changedCount > 0) {
    if (res.scopeWarning) console.error(cErr.yellow(`Note: ${cleanSingleLine(res.scopeWarning)}`));
    process.exitCode = 1;
    return;
  }
  if (res.scopeWarning) {
    console.log(c.green(`No differences in backed-up entries for snapshot ${res.snapshotId}.`));
    console.error(cErr.yellow(`Note: ${cleanSingleLine(res.scopeWarning)}`));
    return;
  }
  console.log(
    c.green(
      isSnapToSnap
        ? `No differences between snapshot ${res.fromSnapshotId || 'empty'} and ${res.toSnapshotId}.`
        : `No differences between snapshot ${res.snapshotId} and live disk.`
    )
  );
}

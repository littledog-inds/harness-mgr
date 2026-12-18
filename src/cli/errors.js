// `hm errors` (#675): list recorded errors with live GitHub issue status, file new ones in one batch, dismiss, clear.
import crypto from 'node:crypto';
import { c, cErr, padRight } from '../ansi.js';
import { loadConfigReadOnly, loadConfigStrict } from '../config.js';
import { isOfflineMode } from '../net.js';
import { checkGhCliAvailabilityAsync, GITHUB_REPO } from '../bug-report.js';
import {
  clearErrorJournal,
  countUnfiledErrors,
  describeIssueStatus,
  findErrorEntries,
  isErrorJournalEnabled,
  patchErrorEntries,
  readErrorJournal,
} from '../error-journal.js';
import { buildErrorIssueDraft, isOfflineError, refreshErrorStatuses, uploadErrorBatch } from '../error-upload.js';
import {
  auditRedactedItems,
  formatLeakAuditWarning,
  isLeakAuditOptedIn,
  isTrivialAuditLine,
  maskAuditKeyInLabel,
  resolveLeakAuditApiKey,
  sanitizeLeakAuditForMachineOutput,
} from '../leak-audit.js';
import { canPromptInteractively, promptConfirm, cleanSingleLine, findCommandSpec, CliError, writePagedOutput } from './shared.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { isQuietMode } from './plain.js';

const ACTIONS = ['list', 'upload', 'import', 'dismiss', 'clear'];
const UPLOAD_ONLY_FLAGS = ['--select', '--dismiss-offline', '--dry-run', '-n'];
const IMPORT_ONLY_FLAGS = ['--upload', '--merge'];

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatLocal(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return cleanSingleLine(iso);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function colorStatus(status) {
  const label = padRight(status, 20);
  if (status === 'not uploaded') return c.yellow(label);
  if (status === 'open' || status === 'uploaded') return c.cyan(label);
  if (status === 'in progress') return c.magenta(label);
  if (status.startsWith('fixed') || status === 'closed') return c.green(label);
  return c.gray(label);
}

function journalOpts(deps) {
  return deps.configDir ? { configDir: deps.configDir } : {};
}

function readOrThrow(deps) {
  const read = readErrorJournal(journalOpts(deps));
  if (read.ok) return read;
  throw new CliError(
    read.reason === 'unsafe-target'
      ? 'Refusing to read the error journal: the file is a symbolic link, a hard link, or not a regular file owned by you.'
      : 'Failed to read the error journal.',
    {
      exitCode: 1,
      code: read.reason === 'unsafe-target' ? 'ERROR_JOURNAL_UNSAFE' : 'ERROR_JOURNAL_READ_FAILED',
      hint: "Inspect the file, or run 'hm errors clear --yes' to remove it.",
      details: { path: cleanSingleLine(read.path) },
    }
  );
}

async function confirmOrThrow(ctx, question, commandText, deps = {}) {
  const { flags } = ctx;
  if (flags.has('--yes') || flags.has('-y')) return true;
  const noInput = Boolean(ctx.noInput || flags.has('--no-input'));
  if (flags.has('--json') || noInput || !canPromptInteractively(ctx)) {
    throw new CliError(`Refusing to run \`${commandText}\` non-interactively without confirmation.`, {
      exitCode: 2,
      code: noInput ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
      hint: `Pass --yes (-y) to confirm non-interactively (e.g. '${commandText} --yes').`,
    });
  }
  const prompt = typeof deps?.prompt === 'function' ? deps.prompt : promptConfirm;
  return prompt(question, { input: ctx?.stdin || process.stdin, output: ctx?.stderr || process.stderr, signal: ctx?.signal || null });
}

function toJsonEntry(e) {
  return { ...e, status: describeIssueStatus(e) };
}

function entryLine(e) {
  const status = describeIssueStatus(e);
  const issue = e.issueNumber ? c.bold(`#${e.issueNumber}`) : '    ';
  const cmd = e.subcommand ? c.gray(`hm ${e.subcommand}  `) : '';
  return `  ${c.bold(e.id)}  ${padRight(`${e.count}x`, 5)} ${c.gray(formatLocal(e.lastSeen))}  ${colorStatus(status)} ${padRight(issue, 6)} ${cmd}${cleanSingleLine(e.code)}: ${cleanSingleLine(e.message)}`;
}

/**
 * Resolve id arguments to journal records; every id must match exactly one record.
 *
 * @param {import('../types.js').ErrorJournalEntry[]} entries
 * @param {string[]} ids
 * @param {string} commandText
 * @returns {import('../types.js').ErrorJournalEntry[]}
 */
function resolveIds(entries, ids, commandText) {
  const out = [];
  for (const raw of ids) {
    const matches = findErrorEntries(entries, raw);
    if (matches.length !== 1) {
      throw new CliError(
        matches.length === 0
          ? `No recorded error matches "${cleanSingleLine(raw)}".`
          : `Error id "${cleanSingleLine(raw)}" is ambiguous (${matches.length} matches).`,
        {
          exitCode: 2,
          code: matches.length === 0 ? 'ERROR_NOT_FOUND' : 'AMBIGUOUS_ID',
          hint: `Run 'hm errors --all' to see the ids, then '${commandText} <id>'.`,
        }
      );
    }
    if (!out.includes(matches[0])) out.push(matches[0]);
  }
  return out;
}

async function runList(ctx, deps) {
  const { flags } = ctx;
  const isJson = flags.has('--json');
  const read = readOrThrow(deps);
  let entries = read.entries;
  const refresh = await refreshErrorStatuses(entries, {
    force: flags.has('--refresh'),
    now: deps.now,
    configDir: deps.configDir,
    runGh: deps.runGh,
    env: deps.env,
    signal: ctx.signal || null,
  });
  entries = refresh.entries;
  const shown = flags.has('--all') ? entries : entries.filter((e) => e.state !== 'dismissed');
  const enabled = isErrorJournalEnabled(journalOpts(deps));
  const unfiled = countUnfiledErrors(entries);
  if (isJson) {
    console.log(
      JSON.stringify(
        {
          schemaVersion: JSON_SCHEMA_VERSION,
          path: read.path,
          enabled,
          total: entries.length,
          shown: shown.length,
          unfiled,
          refresh: { checked: refresh.checked, failed: refresh.failed, offline: refresh.offline, ghMissing: refresh.ghMissing },
          entries: shown.map(toJsonEntry),
        },
        null,
        2
      )
    );
    return;
  }
  const lines = ['', c.bold(c.cyan('Recorded Errors')), ''];
  if (shown.length === 0) {
    lines.push(`  ${c.gray(entries.length ? 'No errors to show (pass --all to include dismissed ones).' : 'No errors recorded.')}`);
  } else {
    for (const e of shown) {
      lines.push(entryLine(e));
      if (e.issueUrl) lines.push(`        ${c.gray(e.issueUrl)}`);
    }
  }
  lines.push('');
  if (unfiled > 0) {
    lines.push(c.yellow(`  ${unfiled} ${unfiled === 1 ? 'error is' : 'errors are'} not filed yet. Run 'hm errors upload' to file ${unfiled === 1 ? 'it' : 'them'} as GitHub issues.`));
  }
  if (refresh.offline) lines.push(c.gray('  Offline mode: showing the last known GitHub status.'));
  else if (refresh.ghMissing) lines.push(c.gray('  gh CLI not found: showing the last known GitHub status.'));
  else if (refresh.failed > 0) lines.push(c.yellow(`  Could not refresh ${refresh.failed} issue status(es); showing the last known status.`));
  lines.push(c.gray(`  File: ${cleanSingleLine(read.path)}`));
  if (!enabled) lines.push(c.yellow('  Error recording is OFF (`hm config error-journal on` to record new errors).'));
  lines.push('');
  await writePagedOutput(`${lines.join('\n')}\n`, ctx);
}

function printUploadPreview(
  candidates,
  { flaggedSources = null, cleanTitleSources = null, hasLeakFindings = false, partialAudit = false, interactiveReview = true } = {}
) {
  console.log('');
  console.log(c.bold(`Redacted preview (${candidates.length} new ${candidates.length === 1 ? 'issue' : 'issues'} for ${GITHUB_REPO}):`));
  for (const e of candidates) {
    const src = `error:${e.id}`;
    const rawTitle = cleanSingleLine(buildErrorIssueDraft(e).title);
    const titleSafe =
      interactiveReview ||
      (!hasLeakFindings && !partialAudit) ||
      (!flaggedSources?.has(src) && (isTrivialAuditLine(rawTitle) || cleanTitleSources?.has(src)));
    const title = titleSafe ? rawTitle : '[title omitted: flagged or unaudited by leak audit]';
    console.log(`  ${c.bold(e.id)}  ${padRight(`${e.count}x`, 5)} ${title}`);
  }
  console.log('');
}

function commitDismissedOffline(dismissed, deps, log) {
  if (dismissed.length === 0) return;
  const patch = typeof deps.patchErrorEntries === 'function' ? deps.patchErrorEntries : patchErrorEntries;
  const res = patch(Object.fromEntries(dismissed.map((e) => [e.fingerprint, { state: 'dismissed' }])), journalOpts(deps));
  if (!res?.ok) {
    throw new CliError('Failed to update the error journal.', { exitCode: 1, code: 'ERROR_JOURNAL_WRITE_FAILED', details: { reason: res?.reason || null } });
  }
  for (const e of dismissed) log(c.gray(`  ${e.id}: network/offline error dismissed.`));
}

const WORD_CHAR_END_RE = /[\p{L}\p{N}_]$/u;

function maskClippedKeyEnding(text, key, replacement) {
  if (!key || key.length < 4 || !text.endsWith('…')) return null;
  const head = text.slice(0, -1);
  const maxLen = Math.min(key.length - 1, head.length);
  for (let len = maxLen; len >= 4; len -= 1) {
    if (!head.endsWith(key.slice(0, len))) continue;
    const prefixStart = head.length - len;
    if (len < 6 && prefixStart > 0 && WORD_CHAR_END_RE.test(head.slice(Math.max(0, prefixStart - 2), prefixStart))) {
      continue;
    }
    return `${head.slice(0, prefixStart)}${replacement}…`;
  }
  return null;
}

function maskAuditKeyInLine(line, apiKey, state, replacement = '[REDACTED]') {
  const checked = maskAuditKeyInLabel(line, apiKey, replacement);
  let out = checked.hasKey ? checked.masked : line;
  if (checked.hasKey) state.found = true;
  if (apiKey.length >= 4 && out.endsWith('…')) {
    const cleanedKey = maskAuditKeyInLabel(apiKey, '').masked;
    const clippedDirect = maskClippedKeyEnding(out, apiKey, replacement);
    if (clippedDirect !== null) {
      state.found = true;
      return clippedDirect;
    }
    const stripped = checked.hasKey ? out : checked.masked;
    const clippedStripped =
      maskClippedKeyEnding(stripped, apiKey, replacement) ??
      (cleanedKey && cleanedKey !== apiKey ? maskClippedKeyEnding(stripped, cleanedKey, replacement) : null);
    if (clippedStripped !== null) {
      state.found = true;
      return clippedStripped;
    }
  }
  return out;
}

function maskAuditKeyInString(value, apiKey, state, replacement = '[REDACTED]') {
  if (/[\r\n]/.test(value) && !/[\r\n]/.test(apiKey)) {
    const parts = value.split(/(\r\n|\n|\r)/);
    let changed = false;
    for (let i = 0; i < parts.length; i += 2) {
      const before = state.found;
      const lineState = { found: false };
      const next = maskAuditKeyInLine(parts[i], apiKey, lineState, replacement);
      if (lineState.found) {
        state.found = true;
        parts[i] = next;
        changed = true;
      } else {
        state.found = before;
      }
    }
    return changed ? parts.join('') : value;
  }
  return maskAuditKeyInLine(value, apiKey, state, replacement);
}

function maskAuditKeyDeep(value, apiKey, state, replacement = '[REDACTED]') {
  if (typeof value === 'string') return maskAuditKeyInString(value, apiKey, state, replacement);
  if (Array.isArray(value)) return value.map((item) => maskAuditKeyDeep(item, apiKey, state, replacement));
  if (value && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = maskAuditKeyDeep(v, apiKey, state, replacement);
    return out;
  }
  return value;
}

function maskErrorEntryForDraft(entry, apiKey, state, replacement = '[REDACTED]') {
  const masked = maskAuditKeyDeep(entry, apiKey, state, replacement);
  return { ...masked, id: entry.id, fingerprint: entry.fingerprint };
}

function pickProbeMarker(text) {
  const candidates = ['(HM_MASK1)', '(HM_MASK2)', '!HM_MASK3!', '~HM_MASK4~'];
  for (const m of candidates) if (!text.includes(m)) return m;
  return `(${crypto.randomBytes(4).toString('hex')})`;
}

function prepareMaskedCandidates(candidates, auditApiKey) {
  if (!auditApiKey || !Array.isArray(candidates) || candidates.length === 0) {
    return (Array.isArray(candidates) ? candidates : []).map((e) => ({ original: e, safeEntry: e, found: false }));
  }
  return candidates.map((e) => {
    const state = { found: false };
    const safeEntry = maskErrorEntryForDraft(e, auditApiKey, state);
    return { original: e, safeEntry: state.found ? safeEntry : e, found: state.found };
  });
}

async function runErrorDraftLeakAudit(prepared, ctx, deps, configOffline, { skipAudit = false, auditApiKey = '' } = {}) {
  const safeCandidates = prepared.map((p) => p.safeEntry);
  if (skipAudit || prepared.length === 0) return { result: null, candidates: safeCandidates };
  const env = deps.env || process.env;
  const auditFn = typeof deps.auditLeak === 'function' ? deps.auditLeak : auditRedactedItems;
  if (auditFn === auditRedactedItems && !isLeakAuditOptedIn({ env, apiKey: deps.apiKey, configOffline })) {
    return { result: null, candidates: safeCandidates };
  }
  /** @type {import('../leak-audit.js').LeakFinding[]} */
  const preLocalFindings = [];
  const items = prepared.map(({ original, safeEntry, found }) => {
    const source = `error:${safeEntry.id}`;
    const draft = buildErrorIssueDraft(safeEntry);
    const draftText = `${draft.title}\n${draft.body}`;
    if (auditApiKey && found) {
      // Diff the masked draft against a same-length probe marker to pinpoint the exact draft line(s).
      const probeMarker = pickProbeMarker(draftText);
      const probeDraft = buildErrorIssueDraft(maskErrorEntryForDraft(original, auditApiKey, { found: false }, probeMarker));
      const draftLines = draftText.split(/\r\n|\n|\r/);
      const probeLines = `${probeDraft.title}\n${probeDraft.body}`.split(/\r\n|\n|\r/);
      let matchedAny = false;
      for (let i = 0; i < draftLines.length; i += 1) {
        if (draftLines[i] !== probeLines[i]) {
          matchedAny = true;
          preLocalFindings.push({
            source,
            lineNumber: i + 1,
            snippet: cleanSingleLine(draftLines[i]).slice(0, 120),
            categories: [{ id: 'residual_credential', label: 'residual credential', noul: 1 }],
            maxNoul: 1,
          });
        }
      }
      if (!matchedAny) {
        preLocalFindings.push({
          source,
          lineNumber: 1,
          snippet: cleanSingleLine(draft.title).slice(0, 120),
          categories: [{ id: 'residual_credential', label: 'residual credential', noul: 1 }],
          maxNoul: 1,
        });
      }
    }
    return { source, text: draftText };
  });
  const result = await auditFn(items, {
    context: 'errors_upload',
    env,
    apiKey: deps.apiKey,
    fetchImpl: deps.fetchImpl,
    preLocalFindings,
    signal: ctx.signal || null,
    configOffline,
  });
  const interactiveReview = !ctx.flags.has('--json') && !ctx.noInput && !ctx.flags.has('--no-input') && canPromptInteractively(ctx);
  const warningText = formatLeakAuditWarning(result, { includeSnippet: interactiveReview });
  if (warningText) console.error(cErr.yellow(warningText));
  return { result, candidates: safeCandidates };
}

async function confirmAndAuditUpload(candidates, dismissed, ctx, deps, config, { isJson, quiet, select, noInput, log, skipAudit = false }) {
  const interactiveReview = !isJson && !noInput && canPromptInteractively(ctx);
  const env = deps.env || process.env;
  const auditApiKey = resolveLeakAuditApiKey({ apiKey: deps.apiKey, env });
  // Always mask the caller's API key locally BEFORE previews, prompts, or any skipAudit/offline return.
  const prepared = prepareMaskedCandidates(candidates, auditApiKey);
  const safeAll = prepared.map((p) => p.safeEntry);
  if (select) {
    if (!isJson && !quiet && safeAll.length > 0) {
      printUploadPreview(safeAll, { interactiveReview });
    }
    const prompt = typeof deps.prompt === 'function' ? deps.prompt : promptConfirm;
    const promptOpts = { input: ctx?.stdin || process.stdin, output: ctx?.stderr || process.stderr, signal: ctx?.signal || null };
    if (prepared.length > 0) {
      const pickedPrepared = [];
      for (const entry of prepared) {
        if (await prompt(`File ${entry.safeEntry.id} (${cleanSingleLine(entry.safeEntry.code)}) as a GitHub issue? [y/N]: `, promptOpts)) {
          pickedPrepared.push(entry);
        }
      }
      if (pickedPrepared.length === 0) {
        log(c.gray('Nothing selected.'));
        return { cancelled: true, candidates: [], leakAudit: null };
      }
      // Audit ONLY the drafts the user actually selected so rejected drafts never consume budget or leave the machine.
      const { result: leakAudit, candidates: auditedPicked } = await runErrorDraftLeakAudit(
        pickedPrepared,
        ctx,
        deps,
        config.offlineMode,
        { skipAudit, auditApiKey }
      );
      if (ctx.signal?.aborted || leakAudit?.reason === 'aborted') {
        throw new CliError('Error upload cancelled.', { exitCode: 130, code: 'CANCELLED' });
      }
      if (leakAudit?.status === 'ok' && leakAudit.findings.length > 0) {
        const proceed = await prompt(
          `Potential leaks were flagged above in your selected ${auditedPicked.length === 1 ? 'error' : 'errors'}. File anyway? [y/N]: `,
          promptOpts
        );
        if (!proceed) {
          log(c.gray('Cancelled.'));
          return { cancelled: true, candidates: auditedPicked, leakAudit };
        }
      }
      return { cancelled: false, candidates: auditedPicked, leakAudit };
    }
    if (!(await prompt(`Dismiss ${dismissed.length} offline ${dismissed.length === 1 ? 'error' : 'errors'}? [y/N]: `, promptOpts))) {
      log(c.gray('Cancelled.'));
      return { cancelled: true, candidates: safeAll, leakAudit: null };
    }
    return { cancelled: false, candidates: safeAll, leakAudit: null };
  }

  const { result: leakAudit, candidates: auditedCandidates } = await runErrorDraftLeakAudit(
    prepared,
    ctx,
    deps,
    config.offlineMode,
    { skipAudit, auditApiKey }
  );
  if (ctx.signal?.aborted || leakAudit?.reason === 'aborted') {
    throw new CliError('Error upload cancelled.', { exitCode: 130, code: 'CANCELLED' });
  }
  const flaggedSources = new Set((leakAudit?.status === 'ok' ? leakAudit.findings : []).map((f) => f.source));
  const hasLeakFindings = flaggedSources.size > 0;
  const cleanTitleSources = new Set(
    (leakAudit?.status === 'ok' ? leakAudit.cleanAuditedLines || [] : [])
      .filter((l) => l.lineNumber === 1)
      .map((l) => l.source)
  );
  const partialAudit = Boolean(leakAudit?.status === 'ok' && (leakAudit.truncated || leakAudit.partialError));
  if (!isJson && !quiet && auditedCandidates.length > 0) {
    printUploadPreview(auditedCandidates, { flaggedSources, cleanTitleSources, hasLeakFindings, partialAudit, interactiveReview });
  }
  const question = auditedCandidates.length > 0
    ? hasLeakFindings
      ? `Potential leaks were flagged above. File ${auditedCandidates.length} GitHub ${auditedCandidates.length === 1 ? 'issue' : 'issues'} on ${GITHUB_REPO} anyway? [y/N]: `
      : `File ${auditedCandidates.length} GitHub ${auditedCandidates.length === 1 ? 'issue' : 'issues'} on ${GITHUB_REPO}? [y/N]: `
    : `Dismiss ${dismissed.length} offline ${dismissed.length === 1 ? 'error' : 'errors'}? [y/N]: `;
  const ok = await confirmOrThrow(ctx, question, 'hm errors upload', deps);
  if (!ok) {
    log(c.gray('Cancelled.'));
    return { cancelled: true, candidates: auditedCandidates, leakAudit };
  }
  return { cancelled: false, candidates: auditedCandidates, leakAudit };
}

async function runUpload(ctx, deps, ids) {
  const { flags } = ctx;
  const isJson = flags.has('--json');
  const quiet = isQuietMode(ctx);
  const dryRun = flags.has('--dry-run') || flags.has('-n');
  const select = flags.has('--select');
  if (select && (isJson || flags.has('--yes') || flags.has('-y'))) {
    throw new CliError('Option `--select` asks about each error and cannot be combined with `--json` or `--yes`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: "Pass error ids instead: 'hm errors upload <id> <id> --yes'.",
    });
  }
  const read = readOrThrow(deps);
  const pool = ids.length > 0 ? resolveIds(read.entries, ids, 'hm errors upload') : read.entries.filter((e) => e.state === 'new');
  const alreadyFiled = pool.filter((e) => e.state !== 'new');
  let candidates = pool.filter((e) => e.state === 'new');

  const dismissed = flags.has('--dismiss-offline') ? candidates.filter(isOfflineError) : [];
  if (dismissed.length > 0) candidates = candidates.filter((e) => !dismissed.includes(e));

  const log = (msg) => {
    if (!isJson && !quiet) console.log(msg);
  };
  for (const e of alreadyFiled) {
    log(c.gray(`  ${e.id}: already ${e.state === 'dismissed' ? 'dismissed' : `filed${e.issueNumber ? ` as #${e.issueNumber}` : ''}`}; skipped.`));
  }

  if (candidates.length === 0 && dismissed.length === 0) {
    if (isJson) {
      console.log(JSON.stringify({ ok: true, dryRun, results: [], dismissed: [], skipped: alreadyFiled.map((e) => e.id) }, null, 2));
    } else {
      log(c.gray('No new errors to upload.'));
    }
    return;
  }

  if (dryRun) {
    for (const e of dismissed) log(c.gray(`  ${e.id}: network/offline error would be dismissed.`));
    if (candidates.length === 0) {
      if (isJson) {
        console.log(JSON.stringify({ ok: true, dryRun: true, results: [], dismissed: dismissed.map((e) => e.id), skipped: alreadyFiled.map((e) => e.id) }, null, 2));
      } else {
        log(c.gray('No new errors to upload.'));
      }
      return;
    }
    const dryRunKey = resolveLeakAuditApiKey({ apiKey: deps.apiKey, env: deps.env || process.env });
    const dryRunCandidates = dryRunKey ? prepareMaskedCandidates(candidates, dryRunKey).map((p) => p.safeEntry) : candidates;
    if (!isJson && !quiet) printUploadPreview(dryRunCandidates);
    const res = await uploadErrorBatch(dryRunCandidates, { dryRun: true });
    if (isJson) {
      console.log(JSON.stringify({ ok: true, dryRun: true, results: res.results, dismissed: dismissed.map((e) => e.id), skipped: alreadyFiled.map((e) => e.id) }, null, 2));
    } else {
      log(c.cyan(`Dry run: would file ${candidates.length} GitHub ${candidates.length === 1 ? 'issue' : 'issues'}. Nothing was sent.`));
    }
    return;
  }

  const strictCfg = deps.config
    ? deps.config
    : loadConfigStrict(deps.configDir ? { configDir: deps.configDir } : undefined);
  const config = strictCfg || loadConfigReadOnly();
  const skipAudit = strictCfg === null;
  if (config.bugReportEnabled === false) {
    throw new CliError('Outbound bug reporting is disabled in configuration (`bugReportEnabled: false`).', {
      exitCode: 1,
      code: 'BUG_REPORT_DISABLED',
      hint: "Run 'hm config bug-report on' to allow filing issues.",
    });
  }
  if (isOfflineMode({ env: deps.env || process.env })) {
    throw new CliError('Cannot upload errors while offline mode is active.', {
      exitCode: 1,
      code: 'OFFLINE',
      hint: "Run without --offline / HM_OFFLINE=1, or use 'hm errors upload --dry-run' to preview.",
    });
  }
  const checkGh = typeof deps.checkGh === 'function' ? deps.checkGh : checkGhCliAvailabilityAsync;
  const gh = await checkGh({ signal: ctx.signal || null });
  if (!gh?.authenticated) {
    throw new CliError(`GitHub CLI is not ready: ${cleanSingleLine(gh?.reason || 'gh unavailable')}.`, {
      exitCode: 1,
      code: 'GH_UNAVAILABLE',
      hint: "Run 'hm install util-gh', then 'gh auth login', and try again.",
    });
  }

  // Validate confirmation feasibility BEFORE sending drafts to TypeSafe so impossible prompts never make network calls.
  const noInput = Boolean(ctx.noInput || flags.has('--no-input'));
  if (select) {
    if (!canPromptInteractively(ctx) || noInput) {
      throw new CliError('Option `--select` needs an interactive terminal.', {
        exitCode: 2,
        code: 'INTERACTION_DISABLED',
        hint: "Pass error ids instead: 'hm errors upload <id> <id> --yes'.",
      });
    }
  } else if (!flags.has('--yes') && !flags.has('-y') && (isJson || noInput || !canPromptInteractively(ctx))) {
    throw new CliError('Refusing to run `hm errors upload` non-interactively without confirmation.', {
      exitCode: 2,
      code: noInput ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
      hint: "Pass --yes (-y) to confirm non-interactively (e.g. 'hm errors upload --yes').",
    });
  }

  if (skipAudit && candidates.length > 0 && isLeakAuditOptedIn({ env: deps.env || process.env, apiKey: deps.apiKey, configOffline: false })) {
    console.error(
      cErr.yellow(
        'Warning: opt-in Jev leak audit skipped because config.json could not be read to verify offline policy; relying on deterministic redaction.'
      )
    );
  }
  const confirmed = await confirmAndAuditUpload(candidates, dismissed, ctx, deps, config, {
    isJson,
    quiet,
    select,
    noInput,
    log,
    skipAudit,
  });
  if (confirmed.cancelled) return;
  candidates = confirmed.candidates;
  const leakAudit = confirmed.leakAudit;

  commitDismissedOffline(dismissed, deps, log);
  if (candidates.length === 0) {
    if (isJson) {
      console.log(JSON.stringify({ ok: true, dryRun: false, results: [], dismissed: dismissed.map((e) => e.id), skipped: alreadyFiled.map((e) => e.id) }, null, 2));
    } else {
      log(c.gray('No new errors to upload.'));
    }
    return;
  }

  const res = await uploadErrorBatch(candidates, {
    configDir: deps.configDir,
    runGh: deps.runGh,
    submit: deps.submit,
    ghCmd: gh.ghCmd || undefined,
    signal: ctx.signal || null,
    now: deps.now,
  });
  const failed = res.results.filter((r) => r.action === 'failed' || r.action === 'created-unsaved' || r.error);
  if (isJson) {
    console.log(
      JSON.stringify(
        {
          ok: failed.length === 0,
          dryRun: false,
          results: res.results,
          dismissed: dismissed.map((e) => e.id),
          skipped: alreadyFiled.map((e) => e.id),
          ...(leakAudit && leakAudit.status !== 'skipped'
            ? { leakAudit: sanitizeLeakAuditForMachineOutput(leakAudit) }
            : {}),
        },
        null,
        2
      )
    );
  } else {
    for (const r of res.results) {
      if (r.action === 'created') console.log(`  ${c.green('filed')}   ${c.bold(r.id)} -> ${r.issueNumber ? `#${r.issueNumber} ` : ''}${r.issueUrl || ''}`);
      else if (r.action === 'linked') console.log(`  ${c.cyan('linked')}  ${c.bold(r.id)} -> existing #${r.issueNumber} ${r.issueUrl || ''}`);
      else if (r.action === 'created-unsaved') console.error(`  ${cErr.red('unsaved')} ${cErr.bold(r.id)} -> ${r.issueUrl || 'issue'}: filed, but the journal could not be updated; stopped. Run 'hm errors dismiss ${r.id}' after checking the issue.`);
      else if (r.action === 'failed') console.error(`  ${cErr.red('failed')}  ${cErr.bold(r.id)}: ${cleanSingleLine(r.error || 'unknown error')}`);
    }
    const notSent = candidates.length - res.results.length;
    if (notSent > 0) console.error(cErr.yellow(`  ${notSent} not sent; run 'hm errors upload' again to retry.`));
  }
  if (failed.length > 0 || res.results.length < candidates.length) process.exitCode = 1;
}

async function runDismiss(ctx, deps, ids) {
  if (ids.length === 0) {
    const spec = findCommandSpec('errors');
    throw new CliError('Missing required error <id> for `hm errors dismiss`.', {
      exitCode: 2,
      code: 'MISSING_ARG',
      usage: spec.usage,
      hint: "Run 'hm errors' to see the ids.",
    });
  }
  const read = readOrThrow(deps);
  const targets = resolveIds(read.entries, ids, 'hm errors dismiss');
  const res = patchErrorEntries(Object.fromEntries(targets.map((e) => [e.fingerprint, { state: 'dismissed' }])), journalOpts(deps));
  if (!res.ok) {
    throw new CliError('Failed to update the error journal.', { exitCode: 1, code: 'ERROR_JOURNAL_WRITE_FAILED', details: { reason: res.reason || null } });
  }
  if (ctx.flags.has('--json')) {
    console.log(JSON.stringify({ ok: true, dismissed: targets.map((e) => e.id) }, null, 2));
  } else if (!isQuietMode(ctx)) {
    console.log(c.green(`Dismissed ${targets.length} ${targets.length === 1 ? 'error' : 'errors'}: ${targets.map((e) => e.id).join(', ')}`));
  }
}

async function runClear(ctx, deps) {
  const ok = await confirmOrThrow(ctx, 'Permanently delete all recorded errors? [y/N]: ', 'hm errors clear');
  if (!ok) {
    if (!isQuietMode(ctx)) console.log(c.gray('Cancelled.'));
    return;
  }
  const res = clearErrorJournal(journalOpts(deps));
  if (!res.ok) {
    throw new CliError(`Failed to clear the error journal: ${cleanSingleLine(res.error || 'unknown error')}`, {
      exitCode: 1,
      code: 'ERROR_JOURNAL_CLEAR_FAILED',
      details: { path: cleanSingleLine(res.path) },
    });
  }
  if (ctx.flags.has('--json')) console.log(JSON.stringify({ ok: true, cleared: res.removed, path: res.path }, null, 2));
  else if (!isQuietMode(ctx)) console.log(res.removed ? c.green('Recorded errors cleared.') : c.gray('No errors recorded.'));
}

/**
 * @param {any} ctx
 * @param {{ configDir?: string, runGh?: Function, submit?: Function, checkGh?: Function, prompt?: Function, patchErrorEntries?: Function, config?: Record<string, any>, env?: Record<string, string | undefined>, now?: number, apiKey?: string, fetchImpl?: typeof fetch, auditLeak?: Function }} [deps]
 * @feature network
 * @boundary Implements hm errors: reads the redacted error journal, refreshes linked GitHub issue status through gh, files new errors as issues only after confirmation or --yes, and dismisses or clears records on request.
 */
export async function cmdErrors(ctx, deps = {}) {
  const { flags, positional } = ctx;
  const action = String(positional[0] || 'list').toLowerCase();
  const args = positional.slice(1);
  if (!ACTIONS.includes(action)) {
    const spec = findCommandSpec('errors');
    throw new CliError(`Unknown action "${cleanSingleLine(positional[0])}" for \`hm errors\`.`, {
      exitCode: 2,
      code: 'INVALID_ARG',
      usage: spec.usage,
      hint: `Valid actions: ${ACTIONS.join(', ')}.`,
    });
  }
  if (action !== 'upload' && action !== 'import') {
    const bad = UPLOAD_ONLY_FLAGS.find((f) => flags.has(f));
    if (bad) {
      throw new CliError(`Option \`${bad}\` only applies to \`hm errors upload\` or \`hm errors import\`.`, { exitCode: 2, code: 'INVALID_OPTION' });
    }
  }
  if (action !== 'import') {
    const badImport = IMPORT_ONLY_FLAGS.find((f) => flags.has(f));
    if (badImport) {
      throw new CliError(`Option \`${badImport}\` only applies to \`hm errors import\`.`, { exitCode: 2, code: 'INVALID_OPTION' });
    }
  }
  if ((action === 'list' || action === 'clear') && args.length > 0) {
    throw new CliError(`Unexpected argument "${cleanSingleLine(args[0])}" for \`hm errors ${action}\`.`, { exitCode: 2, code: 'INVALID_ARG' });
  }
  if (action !== 'list' && (flags.has('--refresh') || flags.has('--all'))) {
    throw new CliError(`Options \`--refresh\` and \`--all\` only apply to \`hm errors\` (list).`, { exitCode: 2, code: 'INVALID_OPTION' });
  }
  if (action === 'list') return runList(ctx, deps);
  if (action === 'upload') return runUpload(ctx, deps, args);
  if (action === 'import') return (await import('./doctor-bundle.js')).runErrorsImportCli(ctx, deps);
  if (action === 'dismiss') return runDismiss(ctx, deps, args);
  return runClear(ctx, deps);
}

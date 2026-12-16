// GitHub side of the error journal (#675): build redacted issue drafts, find an issue already filed for a
// fingerprint (from any machine), file new ones in one batch through `gh`, and refresh linked issue status.
// Every subprocess goes through `runCommandAsync` (shell: false, scrubbed env, timeout).
import { isOfflineMode } from './net.js';
import {
  GITHUB_REPO,
  resolveSafeGhExecutable,
  runCommandAsync,
  submitBugReportViaGh,
} from './bug-report.js';
import { describeIssueStatus, patchErrorEntries, readErrorJournal, redactErrorText } from './error-journal.js';

const GH_REPO_ARG = `github.com/${GITHUB_REPO}`;
const GH_QUERY_TIMEOUT_MS = 15000;
export const ERROR_STATUS_TTL_MS = 15 * 60 * 1000;
// One run checks at most this many issues (least recently checked first), so a long journal never stalls `hm errors`.
const MAX_REFRESH_PER_RUN = 25;
const ISSUE_JSON_FIELDS = 'number,url,state,stateReason,labels,milestone';
const MAX_TITLE_MESSAGE_CHARS = 110;

// Network failures say nothing about an hm bug, so `--dismiss-offline` drops them instead of filing them.
const OFFLINE_ERROR_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'OFFLINE',
  'OFFLINE_MODE',
  'ERR_HM_OFFLINE',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * True when a record describes a network/connectivity failure rather than a defect.
 *
 * @param {import('./types.js').ErrorJournalEntry} entry
 * @returns {boolean}
 */
export function isOfflineError(entry) {
  if (!entry) return false;
  if (OFFLINE_ERROR_CODES.has(String(entry.code || '').toUpperCase())) return true;
  return /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|getaddrinfo)\b|offline mode is active/i.test(
    String(entry.message || '')
  );
}

/**
 * The searchable token embedded in every uploaded issue body.
 *
 * @param {string} fingerprint
 * @returns {string}
 */
export function fingerprintMarker(fingerprint) {
  return `hm-error:${fingerprint}`;
}

function fence(text) {
  // A message cannot close the fence early or inject markdown.
  return String(text || '').replace(/`{3,}/g, (m) => m.split('').join('​'));
}

/**
 * Build the redacted GitHub issue draft for one record.
 *
 * @param {import('./types.js').ErrorJournalEntry} entry
 * @param {{ nodeVersion?: string }} [opts]
 * @returns {{ title: string, body: string }}
 * @feature secret-redaction
 * @boundary Builds GitHub issue text only from already-redacted error-journal fields, re-redacting each field and neutralizing @-mentions and code fences.
 */
export function buildErrorIssueDraft(entry, opts = {}) {
  const r = (v, maxLen = 500) => redactErrorText(v, { maxLen });
  const message = r(entry.message);
  const shortMsg = message.length > MAX_TITLE_MESSAGE_CHARS ? `${message.slice(0, MAX_TITLE_MESSAGE_CHARS - 1)}…` : message;
  const title = `[hm error] ${r(entry.code, 64)}: ${shortMsg}`.replace(/@/g, '(at)');
  const nodeMajor = String(opts.nodeVersion || process.versions.node || '').split('.')[0];
  const rows = [
    ['Fingerprint', `\`${fingerprintMarker(entry.fingerprint)}\``],
    ['Kind', entry.kind],
    ['Command', entry.subcommand ? `\`hm ${entry.subcommand}\`` : '—'],
    ['Code', `\`${r(entry.code, 64)}\``],
    ['Occurrences', `${entry.count} (first ${entry.firstSeen}, last ${entry.lastSeen})`],
    ['hm version', entry.appVersion ? `v${entry.appVersion.replace(/^v/, '')}` : 'unknown'],
    ['Platform', `${entry.platform}${nodeMajor ? `, Node.js ${nodeMajor}` : ''}`],
  ];
  const frames = (entry.stack || []).map((f) => r(f, 200)).filter(Boolean);
  const body = [
    `<!-- ${fingerprintMarker(entry.fingerprint)} -->`,
    'Recorded automatically by `hm` and filed with `hm errors upload`. Every field was redacted on the reporting machine before upload.',
    '',
    '| Field | Value |',
    '| --- | --- |',
    ...rows.map(([k, v]) => `| ${k} | ${String(v).replace(/\\/g, '\\\\').replace(/\|/g, '\\|')} |`),
    '',
    '### Message',
    '',
    '```text',
    fence(message),
    '```',
    ...(frames.length ? ['', '### Top stack frames', '', '```text', ...frames.map(fence), '```'] : []),
    '',
  ].join('\n');
  return { title, body };
}

/**
 * @param {unknown} url
 * @returns {number | null}
 */
export function parseIssueNumber(url) {
  const m = /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/(\d{1,9})$/.exec(String(url || ''));
  return m ? Number(m[1]) : null;
}

/**
 * Map `gh issue view|list --json` output to the journal's issue fields.
 *
 * @param {any} issue
 * @returns {{ issueNumber: number | null, issueUrl: string | null, issueState: 'open' | 'closed', issueStateReason: string | null, issueLabels: string[], issueMilestone: string | null }}
 */
export function mapGhIssue(issue) {
  const state = String(issue?.state || '').toLowerCase() === 'closed' ? 'closed' : 'open';
  const number = Number(issue?.number);
  const url = typeof issue?.url === 'string' ? issue.url : null;
  return {
    issueNumber: Number.isInteger(number) && number > 0 ? number : parseIssueNumber(url),
    issueUrl: url && parseIssueNumber(url) ? url : null,
    issueState: state,
    issueStateReason: typeof issue?.stateReason === 'string' && issue.stateReason ? issue.stateReason.toLowerCase() : null,
    issueLabels: Array.isArray(issue?.labels)
      ? issue.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter((n) => typeof n === 'string' && n)
      : [],
    issueMilestone: typeof issue?.milestone?.title === 'string' && issue.milestone.title ? issue.milestone.title : null,
  };
}

function parseJson(text) {
  try {
    return JSON.parse(String(text || ''));
  } catch {
    return null;
  }
}

/**
 * Create the `gh` runner. Tests inject `opts.runGh`; production resolves a safe `gh` and runs it with shell: false.
 *
 * @param {Record<string, any>} opts
 * @returns {((args: string[]) => Promise<{ ok: boolean, stdout: string, stderr?: string, error?: any, timedOut?: boolean, aborted?: boolean }>) | null}
 */
function createGhRunner(opts) {
  if (typeof opts.runGh === 'function') return opts.runGh;
  const ghCmd = typeof opts.ghCmd === 'string' && opts.ghCmd.trim() ? opts.ghCmd.trim() : resolveSafeGhExecutable(opts);
  if (!ghCmd) return null;
  return (args) =>
    runCommandAsync(ghCmd, args, { env: opts.env, signal: opts.signal, timeoutMs: opts.timeoutMs || GH_QUERY_TIMEOUT_MS });
}

/**
 * Fetch the live status of one issue.
 *
 * @param {number} issueNumber
 * @param {Record<string, any>} [opts]
 * @returns {Promise<ReturnType<typeof mapGhIssue> | null>}
 */
export async function fetchIssueStatus(issueNumber, opts = {}) {
  const run = createGhRunner(opts);
  if (!run || !Number.isInteger(issueNumber) || issueNumber <= 0) return null;
  const res = await run(['issue', 'view', String(issueNumber), '--repo', GH_REPO_ARG, '--json', ISSUE_JSON_FIELDS]);
  if (!res?.ok) return null;
  const parsed = parseJson(res.stdout);
  return parsed && typeof parsed === 'object' ? mapGhIssue(parsed) : null;
}

/**
 * Find an issue already filed for this fingerprint (by this or another machine). Only an issue whose body
 * carries the exact fingerprint marker counts, so a loose search hit never links the wrong issue.
 *
 * @param {string} fingerprint
 * @param {Record<string, any>} [opts]
 * @returns {Promise<ReturnType<typeof mapGhIssue> | null>}
 */
export async function findExistingIssue(fingerprint, opts = {}) {
  const run = createGhRunner(opts);
  if (!run || !/^[0-9a-f]{16}$/.test(String(fingerprint))) return null;
  const marker = fingerprintMarker(fingerprint);
  const res = await run([
    'issue',
    'list',
    '--repo',
    GH_REPO_ARG,
    '--state',
    'open',
    '--search',
    `"${marker}" in:body`,
    '--json',
    `${ISSUE_JSON_FIELDS},body`,
    '--limit',
    '10',
  ]);
  if (!res?.ok) return null;
  const list = parseJson(res.stdout);
  if (!Array.isArray(list)) return null;
  const hit = list.find((i) => typeof i?.body === 'string' && i.body.includes(marker));
  return hit ? mapGhIssue(hit) : null;
}

/**
 * Refresh the linked GitHub issue status of journal records and persist it, so later offline runs still
 * show the last known status. Records checked within `ttlMs` are skipped unless `force` is set.
 *
 * @param {import('./types.js').ErrorJournalEntry[]} entries
 * @param {{ force?: boolean, ttlMs?: number, now?: number, offline?: boolean, env?: Record<string, string | undefined>, configDir?: string, runGh?: Function, ghCmd?: string, signal?: AbortSignal | null, persist?: boolean }} [opts]
 * @returns {Promise<{ checked: number, failed: number, skipped: number, offline: boolean, ghMissing: boolean, entries: import('./types.js').ErrorJournalEntry[] }>}
 * @feature network
 * @boundary Queries GitHub issue status for linked error-journal records through gh (shell: false) and caches the result in errors.jsonl; makes no request in offline mode.
 */
export async function refreshErrorStatuses(entries, opts = {}) {
  const now = Number.isFinite(opts.now) ? Number(opts.now) : Date.now();
  const ttl = Number.isFinite(opts.ttlMs) ? Number(opts.ttlMs) : ERROR_STATUS_TTL_MS;
  const list = Array.isArray(entries) ? entries.map((e) => ({ ...e })) : [];
  const out = { checked: 0, failed: 0, skipped: 0, offline: false, ghMissing: false, entries: list };
  const linked = list.filter((e) => e.issueNumber);
  const due = linked
    .filter((e) => {
      if (opts.force || !e.lastCheckedAt) return true;
      const age = now - Date.parse(e.lastCheckedAt);
      return !Number.isFinite(age) || age < 0 || age >= ttl;
    })
    .sort((a, b) => (Date.parse(a.lastCheckedAt || '') || 0) - (Date.parse(b.lastCheckedAt || '') || 0))
    .slice(0, MAX_REFRESH_PER_RUN);
  out.skipped = linked.length - due.length;
  if (due.length === 0) return out;
  if (isOfflineMode({ env: opts.env || process.env, offline: opts.offline })) {
    out.offline = true;
    out.skipped = linked.length;
    return out;
  }
  const run = createGhRunner(opts);
  if (!run) {
    out.ghMissing = true;
    out.skipped = linked.length;
    return out;
  }
  /** @type {Record<string, Partial<import('./types.js').ErrorJournalEntry>>} */
  const patches = {};
  const checkedAt = new Date(now).toISOString();
  for (const e of due) {
    if (opts.signal?.aborted) break;
    const status = await fetchIssueStatus(e.issueNumber, { ...opts, runGh: run });
    if (!status) {
      out.failed++;
      continue;
    }
    const patch = {
      issueState: status.issueState,
      issueStateReason: status.issueStateReason,
      issueLabels: status.issueLabels,
      issueMilestone: status.issueMilestone,
      ...(status.issueUrl ? { issueUrl: status.issueUrl } : {}),
      lastCheckedAt: checkedAt,
    };
    patches[e.fingerprint] = patch;
    Object.assign(e, patch);
    out.checked++;
  }
  if (opts.persist !== false && Object.keys(patches).length > 0) {
    patchErrorEntries(patches, { configDir: opts.configDir });
  }
  return out;
}

/**
 * File every given `new` record as a GitHub issue in one pass. A record that already has an issue number is
 * never filed again; a record whose fingerprint is already on an open issue is linked to that issue instead.
 * Each link is persisted as soon as it exists, so an interrupted batch cannot cause a duplicate on retry.
 *
 * @param {import('./types.js').ErrorJournalEntry[]} entries
 * @param {{ dryRun?: boolean, offline?: boolean, env?: Record<string, string | undefined>, configDir?: string, runGh?: Function, ghCmd?: string, submit?: Function, bugReportEnabled?: boolean, signal?: AbortSignal | null, now?: number, persist?: boolean }} [opts]
 * @returns {Promise<{ results: Array<{ fingerprint: string, id: string, action: 'created' | 'created-unsaved' | 'linked' | 'skipped' | 'failed' | 'would-create', issueNumber: number | null, issueUrl: string | null, error?: string }> }>}
 * @feature network
 * @boundary Creates GitHub issues for redacted error-journal records via gh issue create (shell: false, body over stdin), searches open issues by fingerprint first, and records each issue number in errors.jsonl immediately.
 */
export async function uploadErrorBatch(entries, opts = {}) {
  const results = [];
  const submit = typeof opts.submit === 'function' ? opts.submit : submitBugReportViaGh;
  const run = opts.dryRun ? null : createGhRunner(opts);
  const checkedAt = new Date(Number.isFinite(opts.now) ? Number(opts.now) : Date.now()).toISOString();
  for (const e of Array.isArray(entries) ? entries : []) {
    const base = { fingerprint: e.fingerprint, id: e.id };
    if (e.issueNumber || e.issueUrl || e.state !== 'new') {
      results.push({ ...base, action: 'skipped', issueNumber: e.issueNumber || null, issueUrl: e.issueUrl || null });
      continue;
    }
    if (opts.dryRun) {
      results.push({ ...base, action: 'would-create', issueNumber: null, issueUrl: null });
      continue;
    }
    if (opts.signal?.aborted) {
      results.push({ ...base, action: 'failed', issueNumber: null, issueUrl: null, error: 'Cancelled' });
      continue;
    }
    const existing = run ? await findExistingIssue(e.fingerprint, { ...opts, runGh: run }) : null;
    if (existing?.issueNumber) {
      const patch = { ...existing, state: /** @type {const} */ ('uploaded'), lastCheckedAt: checkedAt };
      const saved = opts.persist === false || patchErrorEntries({ [e.fingerprint]: patch }, { configDir: opts.configDir }).ok;
      results.push({ ...base, action: 'linked', issueNumber: existing.issueNumber, issueUrl: existing.issueUrl, ...(saved ? {} : { error: 'linked, but the error journal could not be updated' }) });
      if (!saved) break;
      continue;
    }
    // Another hm process (a second shell, the TUI) may have filed this error since the caller read the journal.
    // Checked right before the create; two processes that pass this check in the same instant can still both
    // file, a window the fingerprint search on the next upload closes by linking instead of filing again.
    if (opts.persist !== false) {
      const current = readErrorJournal({ configDir: opts.configDir }).entries.find((x) => x.fingerprint === e.fingerprint);
      if (current && (current.issueNumber || current.issueUrl || current.state !== 'new')) {
        results.push({ ...base, action: 'skipped', issueNumber: current.issueNumber || null, issueUrl: current.issueUrl || null });
        continue;
      }
    }
    const draft = buildErrorIssueDraft(e);
    const res = await submit(draft, {
      env: opts.env,
      offline: opts.offline,
      signal: opts.signal,
      bugReportEnabled: opts.bugReportEnabled,
      ...(opts.ghCmd ? { ghCmd: opts.ghCmd } : {}),
    });
    if (!res?.ok) {
      results.push({
        ...base,
        action: 'failed',
        issueNumber: null,
        issueUrl: null,
        error: redactErrorText(res?.error || 'gh issue create failed', { maxLen: 160 }),
      });
      // A timed-out create may still have landed; stop so a retry can find it by fingerprint first.
      if (res?.timedOut || res?.aborted || res?.offline || res?.disabled) break;
      continue;
    }
    const issueNumber = parseIssueNumber(res.issueUrl);
    const patch = {
      state: /** @type {const} */ ('uploaded'),
      issueNumber,
      issueUrl: issueNumber ? res.issueUrl : null,
      issueState: /** @type {const} */ ('open'),
      lastCheckedAt: checkedAt,
    };
    const saved = opts.persist === false || patchErrorEntries({ [e.fingerprint]: patch }, { configDir: opts.configDir }).ok;
    if (!saved) {
      // The issue exists but the journal does not know it: stop, so nothing else is filed, and report the URL.
      results.push({ ...base, action: 'created-unsaved', issueNumber, issueUrl: res.issueUrl || null, error: 'issue created, but the error journal could not be updated' });
      break;
    }
    results.push({ ...base, action: 'created', issueNumber, issueUrl: patch.issueUrl });
  }
  return { results };
}

export { describeIssueStatus };

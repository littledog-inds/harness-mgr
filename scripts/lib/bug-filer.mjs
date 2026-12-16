// Deduplicated GitHub bug filing for the Fuzz Monkey downlevel QA runner (#680).
//
// A failure's fingerprint is a hash of `invariantId + itemKind + command + normalized error +
// platform`; its family key is the same hash without the platform. Each filed issue carries both as
// HTML comment markers. For every failure family the filer looks for an open issue with the family
// marker: none -> file one (`type: bug`, `triage: needed`, assigned to the owner), capped per run;
// one exists -> comment with a repro only when this platform's fingerprint is not on it yet.
// Everything posted is redacted (tokens, home and sandbox paths, user and host names) and capped.
// `gh` runs through execFile with `shell: false`; the body travels on stdin, never on the command line.

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';

import { redactSensitiveOutput } from '../../src/redaction.js';

export const DEFAULT_REPO = 'littledog-inds/harness-mgr';
export const DEFAULT_ASSIGNEE = 'ariel-ookla-ride';
export const DEFAULT_LABELS = Object.freeze(['type: bug', 'triage: needed']);
export const DEFAULT_MAX_ISSUES = 3;
export const HARD_MAX_ISSUES = 3;
export const MAX_COMMENTS = 10;
const MAX_DETAIL = 1200;
// Kept as hm-chaos-* so existing open issues continue to deduplicate after the Fuzz Monkey rename (#840).
const MARK_FAMILY = 'hm-chaos-family';
const MARK_PRINT = 'hm-chaos-fingerprint';
// CI and container accounts are not personal, and replacing them would mangle ordinary words.
export const GENERIC_ACCOUNTS = new Set(['root', 'runner', 'runneradmin', 'admin', 'user', 'ubuntu', 'node']);
const REPO_RE = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;

const literal = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Error text with everything run-specific taken out, so the same fault hashes the same on every run:
 * paths, versions, numbers, hex ids, and quoting.
 *
 * @param {unknown} text
 */
export function normalizeError(text) {
  return String(text ?? '')
    .slice(0, 4000)
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[A-Za-z]:\\[^\s'"`]*/g, '<path>')
    .replace(/(?:~|\.{1,2})?\/[^\s'"`:,)]+/g, '<path>')
    .replace(/<sandbox>[^\s'"`]*/g, '<path>')
    .replace(/\bv?\d+\.\d+\.\d+(?:[-+][\w.]+)?\b/g, '<ver>')
    .replace(/\b[0-9a-f]{8,}\b/gi, '<hex>')
    .replace(/\d+/g, '<n>')
    .replace(/["'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 300);
}

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);

/**
 * @param {{ id: string, kind?: string, command?: string, detail?: string, platform: string }} f
 * @returns {{ fingerprint: string, family: string }}
 */
export function failureFingerprint(f) {
  const base = [String(f.id || ''), String(f.kind || ''), String(f.command || ''), normalizeError(f.detail)].join('\u0000');
  return { family: sha(base), fingerprint: sha(`${base}\u0000${String(f.platform || '')}`) };
}

/**
 * Redact text for a public issue: hm's secret redaction, then sandbox and temp roots, home
 * directories (this host's and any `/Users/x`, `/home/x`, `C:\Users\x`), the user name, the host
 * name, and any extra literal (`secrets`). Capped at `max` characters.
 *
 * @param {unknown} text
 * @param {{ secrets?: string[], max?: number, home?: string, user?: string, host?: string }} [opts]
 */
export function redactForIssue(text, { secrets = [], max = MAX_DETAIL, home = os.homedir(), user = safeUser(), host = os.hostname() } = {}) {
  let out = String(text ?? '').slice(0, 64 * 1024);
  for (const s of secrets.filter((x) => typeof x === 'string' && x.length >= 4)) out = out.replace(new RegExp(literal(s), 'gi'), '[REDACTED]');
  out = redactSensitiveOutput(out, { homeDir: home });
  out = out
    .replace(/[^\s'"`]+/g, (tok) => (tok.includes('hm-fuzz-monkey-') || tok.includes('hm-chaos-') ? '<sandbox>' : tok))
    .replace(/(?:\/private)?\/(?:var\/folders|tmp)\/[^\s'"`]*/g, '<tmp>')
    .replace(/[A-Za-z]:\\Users\\[^\\\s'"`]+/gi, '~')
    .replace(/\/(?:Users|home)\/[^/\s'"`]+/g, '~')
    .replace(/\/root(?=\/|\b)/g, '~');
  if (user && user.length >= 3 && !GENERIC_ACCOUNTS.has(user.toLowerCase())) out = out.replace(new RegExp(`(?<![\\w-])${literal(user)}(?![\\w-])`, 'gi'), '<user>');
  if (host && host.length >= 3 && !/^localhost/i.test(host)) out = out.replace(new RegExp(`(?<![\\w-])${literal(host)}(?![\\w-])`, 'gi'), '<host>');
  out = out.replace(/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{10,}\b/g, '[REDACTED]');
  return out.length > max ? `${out.slice(0, max)}…` : out;
}

function safeUser() {
  try {
    return os.userInfo().username;
  } catch {
    return '';
  }
}

/** Collapse a run's failures to one per fingerprint (first wins), keeping the input order. */
export function dedupeFailures(failures) {
  const seen = new Map();
  for (const f of failures || []) {
    const fp = failureFingerprint(f);
    if (!seen.has(fp.fingerprint)) seen.set(fp.fingerprint, { ...f, ...fp });
  }
  return [...seen.values()];
}

/**
 * Title and body of a new issue (or of a comment, with `comment: true`). Every free-text field
 * passes through redactForIssue.
 *
 * @param {any} f a failure with fingerprint fields, seed, platform, os, replay, steps
 * @param {{ comment?: boolean, secrets?: string[], identity?: { home?: string, user?: string, host?: string } }} [opts]
 */
export function buildIssuePayload(f, { comment = false, secrets = [], identity = {} } = {}) {
  const r = (t, max) => redactForIssue(t, { ...identity, secrets, max });
  const clean = (t, max = 60) => r(t, max).replace(/[\r\n`]/g, ' ').trim();
  const title = `Fuzz Monkey (downlevel): ${clean(f.id, 40)} on ${clean(f.kind || 'item', 20)} \`${clean(f.command || 'hm', 40)}\` (${clean(f.platform, 20)})`.slice(0, 140);
  const steps = (Array.isArray(f.steps) ? f.steps : []).slice(0, 30).map((s, i) => `${i + 1}. \`${clean(s, 120)}\``);
  const lines = [
    comment ? `Seen again on a new platform: **${clean(f.platform, 20)}**.` : `The Fuzz Monkey downlevel runner (#680) found an invariant failure.`,
    '',
    `- Invariant: \`${clean(f.id, 60)}\``,
    `- Item kind: \`${clean(f.kind || 'n/a', 20)}\`${f.item ? ` (\`${clean(f.item, 60)}\`)` : ''}`,
    `- Command: \`${clean(f.command || 'n/a', 80)}\``,
    `- Platform: \`${clean(f.platform, 20)}\` (${clean(f.os || 'unknown OS', 60)}, Node ${clean(f.node || process.version, 20)}, hm ${clean(f.hmVersion || 'unknown', 20)})`,
    `- Seed: \`${Number.isInteger(f.seed) ? f.seed : 'n/a'}\`, package-manager profile \`${clean(f.profile || 'n/a', 20)}\``,
    '',
    'Replay:',
    '',
    '```sh',
    // One command per line: each is cleaned on its own so the newline between them survives.
    ...String(f.replay || `node scripts/fuzz-monkey-downlevel-qa.mjs --seed ${f.seed}`).split('\n').slice(0, 3).map((line) => clean(line, 200)),
    '```',
    '',
  ];
  if (steps.length) lines.push(`Shrunk failing walk (${steps.length} step${steps.length === 1 ? '' : 's'}):`, '', ...steps, '');
  lines.push('Diagnostics (redacted):', '', '```text', r(f.detail, MAX_DETAIL).replace(/```/g, "'''"), '```', '');
  lines.push(`<!-- ${MARK_FAMILY}: ${f.family} -->`, `<!-- ${MARK_PRINT}: ${f.fingerprint} -->`);
  return { title, body: lines.join('\n') };
}

/** Whether an issue body or comment text already records this fingerprint / family. */
export const hasFingerprint = (text, fp) => String(text || '').includes(`<!-- ${MARK_PRINT}: ${fp} -->`);
export const hasFamily = (text, family) => String(text || '').includes(`<!-- ${MARK_FAMILY}: ${family} -->`);

/**
 * Decide what to post. `openIssues` maps a family key to `{ number, text }` (body and comments
 * joined) for an open issue that carries it.
 *
 * @param {any[]} failures deduped failures (with fingerprint fields)
 * @param {Map<string, { number: number, text: string }>} openIssues
 * @param {{ maxIssues?: number, maxComments?: number }} [opts]
 * @returns {{ create: any[], comment: { number: number, failure: any }[], skip: { failure: any, reason: string, number?: number }[] }}
 */
export function planFiling(failures, openIssues, { maxIssues = DEFAULT_MAX_ISSUES, maxComments = MAX_COMMENTS } = {}) {
  const cap = Math.max(0, Math.min(HARD_MAX_ISSUES, Math.trunc(Number(maxIssues) || 0)));
  const plan = { create: [], comment: [], skip: [] };
  const families = new Set();
  for (const f of failures) {
    const existing = openIssues.get(f.family);
    if (existing) {
      if (hasFingerprint(existing.text, f.fingerprint)) plan.skip.push({ failure: f, reason: 'already-reported', number: existing.number });
      else if (plan.comment.length >= maxComments) plan.skip.push({ failure: f, reason: 'comment-cap', number: existing.number });
      else {
        plan.comment.push({ number: existing.number, failure: f });
        existing.text += `\n<!-- ${MARK_PRINT}: ${f.fingerprint} -->`;
      }
    } else if (families.has(f.family)) {
      // A second platform for a family this run is filing now: one issue, not two.
      plan.skip.push({ failure: f, reason: 'same-family-this-run' });
    } else if (plan.create.length >= cap) {
      plan.skip.push({ failure: f, reason: 'issue-cap' });
    } else {
      families.add(f.family);
      plan.create.push(f);
    }
  }
  return plan;
}

/**
 * Run `gh` without a shell; `input` goes to stdin.
 *
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export function runGh(args, { input = null, env = process.env, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const child = execFile('gh', args, { shell: false, windowsHide: true, env, timeout: timeoutMs, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? undefined);
  });
}

/**
 * Find open issues that carry each family marker. Search results are confirmed against the issue
 * body and comments, so a loose search match never counts.
 *
 * @param {string[]} families
 * @param {{ repo: string, gh?: typeof runGh }} o
 */
export async function findOpenIssues(families, { repo, gh = runGh }) {
  /** @type {Map<string, { number: number, text: string }>} */
  const out = new Map();
  for (const family of new Set(families)) {
    const s = await gh(['issue', 'list', '--repo', repo, '--state', 'open', '--search', `"${MARK_FAMILY}: ${family}"`, '--json', 'number', '--limit', '10']);
    if (s.code !== 0) throw new Error(`gh issue list failed (exit ${s.code})`);
    let hits;
    try {
      hits = JSON.parse(s.stdout);
    } catch {
      throw new Error('gh issue list returned invalid JSON');
    }
    if (!Array.isArray(hits) || hits.some((hit) => !Number.isInteger(hit?.number) || hit.number < 1)) {
      throw new Error('gh issue list returned an invalid issue list');
    }
    for (const hit of hits) {
      const v = await gh(['issue', 'view', String(hit.number), '--repo', repo, '--json', 'body,comments']);
      // An issue we could not read may be the duplicate: stop rather than file blind.
      if (v.code !== 0) throw new Error(`gh issue view ${hit.number} failed (exit ${v.code})`);
      let data = null;
      try {
        data = JSON.parse(v.stdout);
      } catch {
        throw new Error(`gh issue view ${hit.number} printed no JSON`);
      }
      const text = [data?.body || '', ...(Array.isArray(data?.comments) ? data.comments.map((c) => c?.body || '') : [])].join('\n');
      if (hasFamily(text, family)) {
        out.set(family, { number: hit.number, text });
        break;
      }
    }
  }
  return out;
}

/**
 * File (or, with `dryRun`, only plan) the issues and comments for a run's failures.
 *
 * @param {any[]} failures raw failures
 * @param {{ repo?: string, dryRun?: boolean, maxIssues?: number, assignee?: string, labels?: readonly string[], secrets?: string[], gh?: typeof runGh, log?: (line: string) => void }} [opts]
 */
export async function fileBugs(failures, { repo = DEFAULT_REPO, dryRun = false, maxIssues = DEFAULT_MAX_ISSUES, assignee = DEFAULT_ASSIGNEE, labels = DEFAULT_LABELS, secrets = [], gh = runGh, log = () => {} } = {}) {
  if (!REPO_RE.test(repo)) throw new Error('--repo must be <owner>/<name>');
  const unique = dedupeFailures(failures);
  const open = dryRun ? new Map() : await findOpenIssues(unique.map((f) => f.family), { repo, gh });
  const plan = planFiling(unique, open, { maxIssues });
  const report = { dryRun, repo, created: [], commented: [], skipped: plan.skip.map((s) => ({ fingerprint: s.failure.fingerprint, reason: s.reason, number: s.number ?? null })), payloads: [] };
  for (const f of plan.create) {
    const payload = buildIssuePayload(f, { secrets });
    if (dryRun) {
      report.payloads.push({ action: 'create', fingerprint: f.fingerprint, ...payload });
      continue;
    }
    const args = ['issue', 'create', '--repo', repo, '--title', payload.title, '--body-file', '-', ...labels.flatMap((l) => ['--label', l])];
    if (assignee) args.push('--assignee', assignee);
    const r = await gh(args, { input: payload.body });
    if (r.code !== 0) {
      log(`gh issue create failed (exit ${r.code}) for ${f.fingerprint}`);
      report.skipped.push({ fingerprint: f.fingerprint, reason: 'create-failed', number: null });
      continue;
    }
    const url = (/https:\/\/github\.com\/\S+\/issues\/\d+/.exec(r.stdout) || [''])[0];
    report.created.push({ fingerprint: f.fingerprint, url });
    log(`filed ${url || 'an issue'} for ${f.id} (${f.fingerprint})`);
  }
  for (const { number, failure } of plan.comment) {
    const payload = buildIssuePayload(failure, { comment: true, secrets });
    if (dryRun) {
      report.payloads.push({ action: 'comment', number, fingerprint: failure.fingerprint, body: payload.body });
      continue;
    }
    const r = await gh(['issue', 'comment', String(number), '--repo', repo, '--body-file', '-'], { input: payload.body });
    if (r.code !== 0) report.skipped.push({ fingerprint: failure.fingerprint, reason: 'comment-failed', number });
    else {
      report.commented.push({ fingerprint: failure.fingerprint, number });
      log(`commented on #${number} for ${failure.platform} (${failure.fingerprint})`);
    }
  }
  return report;
}

#!/usr/bin/env node
// Advisory duplicate-issue linking (#853).
//
// Runs when a new GitHub issue is opened: fetches open issues, runs deterministic exact-title +
// BM25 shortlisting first, and sends only the top borderline candidates to TypeSafe's `jev-1.14.0`
// (`Score` + field `Noul`s) in one batched request.
//
// Strictly advisory: posts or updates ONE idempotent comment (`<!-- hm-duplicate-links -->`)
// linking likely duplicates, and NEVER closes issues, edits issue state, or adds duplicate labels.
// Fails open on any API/key/network error (exits 0); exits 2 only on invalid CLI arguments.
// `gh` runs through `execFile` with `shell: false`; comment bodies travel over stdin.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { writeFileAtomic } from '../src/fs-safe.js';
import {
  JEV_ALIGN_THRESHOLDS,
  JEV_MODEL,
  TYPESAFE_API_KEY_ENV,
  cleanText,
  rankDuplicateIssues,
} from './lib/jev-entity-align.mjs';

export const DUPLICATE_COMMENT_MARKER = '<!-- hm-duplicate-links -->';

const USAGE = `Usage: node scripts/issue-duplicate-link.mjs [options]

Find and optionally link likely duplicate open issues (advisory only; never closes issues).

Options:
  --repo <owner/name>       Repository (default: $GITHUB_REPOSITORY)
  --issue <number>          Opened issue number (default: $ISSUE_NUMBER)
  --comment                 Post or update one advisory link comment when likely duplicates match
  --dry-run                 Evaluate and print output without posting comments or writing files
  --out <file>              Write telemetry JSON atomically (mode 0600)
  --summary <file>          Append markdown summary (default: $GITHUB_STEP_SUMMARY)
  --max-open <n>            Max open issues to scan (default: 200, max: 300)
  --shortlist <n>           Max BM25 candidates sent to Jev (default: ${JEV_ALIGN_THRESHOLDS.issueShortlistLimit})
  -h, --help                Show this help

Environment: TYPESAFE_API_KEY enables Jev jev-1.14.0 re-ranking on the BM25 shortlist; without it,
borderline candidates fail open without posting unverified links. GH_TOKEN needs issues: read
(plus issues: write when --comment is set).
`;

const REPO_RE = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const ISSUE_NUM_RE = /^[1-9]\d{0,9}$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DEFAULT_MAX_OPEN = 200;
const HARD_MAX_OPEN = 300;
const PER_PAGE = 100;

/**
 * Run `gh` without a shell, optionally delivering `stdin` text cleanly over a pipe.
 *
 * @param {string[]} args
 * @param {{ env?: Record<string, string | undefined>, timeoutMs?: number, stdin?: string }} [opts]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export function runGh(args, { env = process.env, timeoutMs = 60_000, stdin } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      'gh',
      args,
      { shell: false, windowsHide: true, env, timeout: timeoutMs, maxBuffer: 32 << 20, encoding: 'utf8' },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        });
      },
    );
    if (stdin !== undefined && child.stdin) {
      child.stdin.end(stdin, 'utf8');
    }
  });
}

/**
 * Escape untrusted issue text for safe GitHub Markdown rendering (no links, HTML, or @mentions).
 * @param {unknown} val
 * @param {number} [maxLen]
 * @returns {string}
 */
export function escapeIssueMarkdown(val, maxLen = 160) {
  return cleanText(val, maxLen)
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([[\]()!`*_~])/g, '\\$1')
    .replace(/@/g, '&#64;');
}

/**
 * Format the idempotent advisory comment linking likely duplicates.
 * Returns null when there are no likely duplicates to report.
 *
 * @param {{ issueNumber: number, model?: string, likelyDuplicates: Array<any> }} report
 * @returns {string | null}
 */
export function formatDuplicateLinkComment(report) {
  const links = Array.isArray(report?.likelyDuplicates) ? report.likelyDuplicates : [];
  if (links.length === 0) return null;

  const lines = [
    DUPLICATE_COMMENT_MARKER,
    '### Potential Duplicate Issues (Advisory)',
    '',
    'These open issues look closely related to this report:',
    '',
  ];

  for (const item of links) {
    const title = escapeIssueMarkdown(item.title || `Issue #${item.number}`, 140);
    let detail = '';
    if (item.source === 'deterministic') {
      detail = 'exact title match';
    } else if (typeof item.dupScore === 'number' && typeof item.sameRootCauseNoul === 'number') {
      detail = `score ${item.dupScore.toFixed(2)}/2, same root cause ${(item.sameRootCauseNoul * 100).toFixed(0)}%`;
    } else {
      detail = 'related';
    }
    lines.push(`- #${item.number} — ${title} _(${detail})_`);
  }

  lines.push(
    '',
    '_Advisory only — this check never closes issues automatically. If one of these already tracks your report, please comment or close as a duplicate at your discretion._',
  );
  return `${lines.join('\n')}\n`;
}

/**
 * Format step-summary markdown for the duplicate-link check.
 * @param {{ issueNumber: number, totalOpenIssuesEvaluated: number, shortlistCount: number, jev: any, likelyDuplicates: any[], commentAction?: string }} report
 * @returns {string}
 */
export function formatStepSummary(report) {
  const u = report.jev?.usage || { inputTokens: 0, outputTokens: 0, estUsd: 0 };
  const lines = [
    `## Advisory duplicate issue links (#${report.issueNumber})`,
    '',
    `Open issues scanned: ${report.totalOpenIssuesEvaluated} · BM25 shortlist: ${report.shortlistCount} · likely duplicates: ${report.likelyDuplicates.length} · Jev: ${report.jev?.status || 'skipped'}${report.jev?.reason ? ` (${report.jev.reason})` : ''} · input tokens: ${u.inputTokens} (~$${Number(u.estUsd || 0).toFixed(5)}) · comment: ${report.commentAction || 'none'}`,
    '',
  ];
  if (report.likelyDuplicates.length > 0) {
    lines.push('| Issue | Title | Source | Detail |', '| ---: | --- | --- | --- |');
    for (const d of report.likelyDuplicates) {
      const detail =
        d.source === 'deterministic'
          ? d.matchReason || 'exact_title'
          : `score=${Number(d.dupScore ?? 0).toFixed(2)}, root=${Number(d.sameRootCauseNoul ?? 0).toFixed(2)}, comp=${Number(d.sameComponentNoul ?? 0).toFixed(2)}`;
      lines.push(`| #${d.number} | ${escapeIssueMarkdown(d.title, 120)} | ${escapeIssueMarkdown(d.source, 32)} | ${escapeIssueMarkdown(detail, 120)} |`);
    }
  } else {
    lines.push('_No likely duplicate issues met the advisory linking threshold._');
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Fetch the target issue via `gh api`.
 * @param {typeof runGh} gh
 * @param {string} repo
 * @param {number} issueNumber
 */
export async function fetchTargetIssue(gh, repo, issueNumber) {
  const res = await gh(['api', `repos/${repo}/issues/${issueNumber}`]);
  if (res.code !== 0) throw new Error(`gh api issue #${issueNumber} failed (exit ${res.code})`);
  return JSON.parse(res.stdout);
}

/**
 * Fetch up to `maxOpen` open issues (excluding PRs) via `gh api`.
 * @param {typeof runGh} gh
 * @param {string} repo
 * @param {number} maxOpen
 */
export async function fetchOpenIssues(gh, repo, maxOpen = DEFAULT_MAX_OPEN) {
  const cap = Math.min(Math.max(1, Math.trunc(maxOpen)), HARD_MAX_OPEN);
  const pages = Math.ceil(cap / PER_PAGE);
  /** @type {any[]} */
  const collected = [];
  for (let page = 1; page <= pages; page += 1) {
    const res = await gh([
      'api',
      `repos/${repo}/issues?state=open&sort=updated&direction=desc&per_page=${PER_PAGE}&page=${page}`,
    ]);
    if (res.code !== 0) throw new Error(`gh api open issues page ${page} failed (exit ${res.code})`);
    const batch = JSON.parse(res.stdout);
    if (!Array.isArray(batch) || batch.length === 0) break;
    for (const item of batch) {
      if (item && typeof item === 'object' && !item.pull_request) {
        collected.push(item);
        if (collected.length >= cap) return collected;
      }
    }
    if (batch.length < PER_PAGE) break;
  }
  return collected;
}

/**
 * Post or idempotently update ONE advisory duplicate-link comment on `issueNumber`.
 * NEVER mutates or closes the issue itself.
 *
 * @param {typeof runGh} gh
 * @param {string} repo
 * @param {number} issueNumber
 * @param {string} body
 * @returns {Promise<'created' | 'updated' | 'error'>}
 */
export async function upsertAdvisoryComment(gh, repo, issueNumber, body) {
  const listRes = await gh(['api', `repos/${repo}/issues/${issueNumber}/comments?per_page=100`]);
  let existingId = null;
  if (listRes.code === 0) {
    try {
      const comments = JSON.parse(listRes.stdout);
      if (Array.isArray(comments)) {
        const hit = comments.find(
          (c) =>
            c &&
            typeof c.body === 'string' &&
            c.body.trimStart().startsWith(DUPLICATE_COMMENT_MARKER) &&
            Number.isInteger(c.id) &&
            (!c.user || c.user.type === 'Bot' || c.user.login === 'github-actions[bot]'),
        );
        if (hit) existingId = hit.id;
      }
    } catch {
      existingId = null;
    }
  }

  const payload = JSON.stringify({ body });
  if (existingId !== null) {
    const patchRes = await gh(['api', '--method', 'PATCH', `repos/${repo}/issues/comments/${existingId}`, '--input', '-'], {
      stdin: payload,
    });
    return patchRes.code === 0 ? 'updated' : 'error';
  }

  const postRes = await gh(['api', '--method', 'POST', `repos/${repo}/issues/${issueNumber}/comments`, '--input', '-'], {
    stdin: payload,
  });
  return postRes.code === 0 ? 'created' : 'error';
}

/**
 * End-to-end advisory duplicate-link workflow for one opened issue.
 * Never throws on Jev errors; fails open cleanly.
 *
 * @param {{
 *   repo: string,
 *   issueNumber: number,
 *   comment?: boolean,
 *   dryRun?: boolean,
 *   maxOpen?: number,
 *   shortlistLimit?: number,
 *   env?: Record<string, string | undefined>,
 *   identity?: { home?: string, user?: string, host?: string },
 * }} opts
 * @param {{ gh?: typeof runGh, fetchImpl?: typeof fetch }} [deps]
 */
export async function processDuplicateLinks(
  {
    repo,
    issueNumber,
    comment = false,
    dryRun = false,
    maxOpen = DEFAULT_MAX_OPEN,
    shortlistLimit = JEV_ALIGN_THRESHOLDS.issueShortlistLimit,
    env = process.env,
    identity = {},
  },
  { gh = runGh, fetchImpl = globalThis.fetch } = {},
) {
  const secrets = [env[TYPESAFE_API_KEY_ENV], env.GH_TOKEN, env.GITHUB_TOKEN].filter(
    (s) => typeof s === 'string' && s.length >= 4,
  );
  const target = await fetchTargetIssue(gh, repo, issueNumber);
  if (!target || target.pull_request || String(target.state || 'open').toLowerCase() !== 'open') {
    return {
      schemaVersion: 1,
      model: JEV_MODEL,
      advisoryOnly: true,
      repo,
      issueNumber,
      skipped: true,
      skipReason: target?.pull_request ? 'pull_request' : 'not_open',
      totalOpenIssuesEvaluated: 0,
      shortlistCount: 0,
      jev: { status: 'skipped', reason: 'ineligible_issue', latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0, estUsd: 0 } },
      candidates: [],
      likelyDuplicates: [],
      commentAction: 'skipped',
    };
  }

  const openIssues = await fetchOpenIssues(gh, repo, maxOpen);
  const ranked = await rankDuplicateIssues(target, openIssues, {
    apiKey: env[TYPESAFE_API_KEY_ENV] || '',
    fetchImpl,
    shortlistLimit,
    redactOpts: { secrets, ...identity },
  });

  const commentBody = formatDuplicateLinkComment(ranked);
  /** @type {'none' | 'dry_run' | 'created' | 'updated' | 'error'} */
  let commentAction = 'none';
  if (comment && commentBody) {
    if (dryRun) {
      commentAction = 'dry_run';
    } else {
      commentAction = await upsertAdvisoryComment(gh, repo, issueNumber, commentBody);
    }
  }

  return {
    ...ranked,
    repo,
    skipped: false,
    skipReason: null,
    commentAction,
    commentBody: dryRun ? commentBody : null,
  };
}

/**
 * Parse and validate CLI arguments.
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} [env]
 */
export function parseDuplicateArgs(argv, env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string' },
      issue: { type: 'string' },
      comment: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      out: { type: 'string' },
      summary: { type: 'string' },
      'max-open': { type: 'string' },
      shortlist: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help) return { help: true };

  const repo = String(values.repo ?? env.GITHUB_REPOSITORY ?? '').trim();
  const issueRaw = String(values.issue ?? env.ISSUE_NUMBER ?? '').trim();
  if (!REPO_RE.test(repo)) throw new Error('Invalid or missing --repo (expected owner/name)');
  if (!ISSUE_NUM_RE.test(issueRaw)) throw new Error('Invalid or missing --issue (expected positive integer)');

  const maxOpen = values['max-open'] !== undefined ? Number.parseInt(values['max-open'], 10) : DEFAULT_MAX_OPEN;
  if (!Number.isInteger(maxOpen) || maxOpen < 1 || maxOpen > HARD_MAX_OPEN) {
    throw new Error(`--max-open must be an integer between 1 and ${HARD_MAX_OPEN}`);
  }
  const shortlistLimit =
    values.shortlist !== undefined ? Number.parseInt(values.shortlist, 10) : JEV_ALIGN_THRESHOLDS.issueShortlistLimit;
  if (!Number.isInteger(shortlistLimit) || shortlistLimit < 1 || shortlistLimit > 20) {
    throw new Error('--shortlist must be an integer between 1 and 20');
  }

  if (values.out && CTRL_CHAR_RE.test(values.out)) {
    throw new Error('--out path contains invalid control characters');
  }
  if (values.summary && CTRL_CHAR_RE.test(values.summary)) {
    throw new Error('--summary path contains invalid control characters');
  }

  return {
    help: false,
    repo,
    issueNumber: Number.parseInt(issueRaw, 10),
    comment: Boolean(values.comment),
    dryRun: Boolean(values['dry-run']),
    out: values.out || null,
    summary: values.summary || env.GITHUB_STEP_SUMMARY || null,
    maxOpen,
    shortlistLimit,
  };
}

/**
 * CLI entrypoint. Exits 2 on bad CLI arguments; exits 0 (fail-open) on all runtime errors.
 *
 * @param {string[]} [argv]
 * @param {{ env?: Record<string, string | undefined>, gh?: typeof runGh, fetchImpl?: typeof fetch, stdout?: (s: string) => void, stderr?: (s: string) => void }} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((s) => process.stdout.write(s));
  const stderr = deps.stderr ?? ((s) => process.stderr.write(s));

  let opts;
  try {
    opts = parseDuplicateArgs(argv, env);
  } catch (err) {
    stderr(`[dup-link] Error: ${/** @type {Error} */ (err).message}\n${USAGE}`);
    return 2;
  }

  if (opts.help) {
    stdout(USAGE);
    return 0;
  }

  let report;
  try {
    report = await processDuplicateLinks(
      {
        repo: opts.repo,
        issueNumber: opts.issueNumber,
        comment: opts.comment,
        dryRun: opts.dryRun,
        maxOpen: opts.maxOpen,
        shortlistLimit: opts.shortlistLimit,
        env,
      },
      { gh: deps.gh ?? runGh, fetchImpl: deps.fetchImpl ?? globalThis.fetch },
    );
  } catch (err) {
    // Fail-open on any runtime or GitHub API failure.
    const msg = cleanText(/** @type {Error} */ (err)?.message || String(err), 200);
    stderr(`[dup-link] Fail-open (advisory only): ${msg}\n`);
    report = {
      schemaVersion: 1,
      model: JEV_MODEL,
      advisoryOnly: true,
      repo: opts.repo,
      issueNumber: opts.issueNumber,
      skipped: true,
      skipReason: 'runtime_error',
      error: msg,
      totalOpenIssuesEvaluated: 0,
      shortlistCount: 0,
      jev: { status: 'error', reason: 'runtime_error', latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0, estUsd: 0 } },
      candidates: [],
      likelyDuplicates: [],
      commentAction: 'none',
    };
  }

  if (opts.out && !opts.dryRun) {
    try {
      const outPath = path.resolve(opts.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      writeFileAtomic(outPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    } catch (err) {
      stderr(`[dup-link] Warning: failed writing --out: ${cleanText(/** @type {Error} */ (err)?.message || err, 160)}\n`);
    }
  }

  const summaryText = formatStepSummary(report);
  if (opts.summary && !opts.dryRun) {
    try {
      fs.appendFileSync(opts.summary, summaryText, 'utf8');
    } catch (err) {
      stderr(`[dup-link] Warning: failed appending summary: ${cleanText(/** @type {Error} */ (err)?.message || err, 160)}\n`);
    }
  } else {
    stdout(summaryText);
    if (opts.dryRun && /** @type {any} */ (report).commentBody) {
      stdout(`\n--- Advisory Comment Preview ---\n${/** @type {any} */ (report).commentBody}`);
    }
  }

  return 0;
}

function isMainModule() {
  if (typeof process.argv[1] !== 'string' || !process.argv[1]) return false;
  try {
    const resolvedArgv = path.resolve(process.argv[1]);
    if (pathToFileURL(resolvedArgv).href === import.meta.url) return true;
    const realArgv = fs.realpathSync.native(resolvedArgv);
    const realSelf = fs.realpathSync.native(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? realArgv.toLowerCase() === realSelf.toLowerCase()
      : realArgv === realSelf;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const code = await main();
  process.exit(code);
}

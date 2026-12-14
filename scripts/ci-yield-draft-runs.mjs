#!/usr/bin/env node
// Release auto-yield helper (#1012).
// Cancels queued pull_request CI runs belonging to open Draft PRs whenever a
// release.yml run or non-draft release/* PR starts, freeing scarce macos-latest
// runners immediately. Zero runtime dependencies; Node >=20 ESM; fail-open on
// transient GitHub API errors so releases are never blocked.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW_RE = /^(?:[A-Za-z0-9_.-]+\.ya?ml|\d+)$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export const ALLOWED_STATUSES = new Set(['queued', 'waiting', 'pending', 'in_progress']);
export const DEFAULT_STATUSES = ['queued', 'waiting', 'pending'];
export const DEFAULT_WORKFLOW = 'ci.yml';

/**
 * Validates and normalizes the GitHub API base URL.
 * Allows https:// anywhere and http:// strictly on loopback hosts (tests).
 * @param {string} raw
 * @returns {string | null}
 */
export function normalizeApiBase(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname))) {
    return null;
  }
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Validates `owner/repo` while rejecting path-traversal segments (`.` / `..`).
 * @param {unknown} value
 * @returns {value is string}
 */
export function isValidRepo(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!REPO_RE.test(trimmed)) return false;
  const [owner, name] = trimmed.split('/');
  if (!owner || !name) return false;
  if (owner === '.' || owner === '..' || name === '.' || name === '..') return false;
  return true;
}

/**
 * Validates workflow filename (e.g. `ci.yml`) or numeric workflow ID.
 * @param {unknown} value
 * @returns {value is string}
 */
export function isValidWorkflow(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!WORKFLOW_RE.test(trimmed)) return false;
  return !trimmed.includes('..');
}

/**
 * Parses a positive safe integer run ID, or returns null when absent/invalid.
 * @param {unknown} value
 * @returns {number | null}
 */
export function parsePositiveInt(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/**
 * Parses comma-separated workflow run statuses against ALLOWED_STATUSES.
 * @param {string} raw
 * @returns {string[] | null}
 */
export function parseStatuses(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  /** @type {string[]} */
  const unique = [];
  for (const status of parts) {
    if (!ALLOWED_STATUSES.has(status)) return null;
    if (!unique.includes(status)) unique.push(status);
  }
  return unique;
}

/**
 * Returns true if a branch ref is a release branch (`release/*`).
 * @param {unknown} ref
 * @returns {boolean}
 */
export function isReleaseBranchRef(ref) {
  return typeof ref === 'string' && ref.startsWith('release/');
}

/**
 * Pure selection of queued pull_request workflow runs that unambiguously belong
 * to open non-release Draft PRs.
 * @param {{
 *   openPulls: readonly any[],
 *   runs: readonly any[],
 *   currentRunId?: number | null,
 *   allowedStatuses?: readonly string[],
 * }} params
 * @returns {{
 *   draftPrNumbers: number[],
 *   toCancel: Array<{ id: number, prNumbers: number[], headBranch: string, status: string }>,
 *   skipped: Array<{ id: number, reason: string }>,
 * }}
 */
export function selectDraftRunsToCancel({
  openPulls,
  runs,
  currentRunId = null,
  allowedStatuses = DEFAULT_STATUSES,
}) {
  const statusSet = new Set(allowedStatuses);
  /** @type {Set<number>} */
  const draftPrNumbers = new Set();
  /** @type {Set<number>} */
  const protectedPrNumbers = new Set();

  for (const pr of Array.isArray(openPulls) ? openPulls : []) {
    const num = parsePositiveInt(pr?.number);
    if (!num) continue;
    const headRef = typeof pr?.head?.ref === 'string' ? pr.head.ref : '';
    const isProtected = pr?.state === 'closed' || !pr?.draft || isReleaseBranchRef(headRef);
    if (isProtected) {
      protectedPrNumbers.add(num);
    } else {
      draftPrNumbers.add(num);
    }
  }

  /** @type {Set<number>} */
  const seenRunIds = new Set();
  /** @type {Array<{ id: number, prNumbers: number[], headBranch: string, status: string }>} */
  const toCancel = [];
  /** @type {Array<{ id: number, reason: string }>} */
  const skipped = [];

  for (const run of Array.isArray(runs) ? runs : []) {
    const id = parsePositiveInt(run?.id);
    if (!id || seenRunIds.has(id)) continue;
    seenRunIds.add(id);

    if (currentRunId !== null && id === currentRunId) {
      skipped.push({ id, reason: 'current_run' });
      continue;
    }
    if (run?.event !== 'pull_request') {
      skipped.push({ id, reason: 'non_pull_request' });
      continue;
    }
    const status = typeof run?.status === 'string' ? run.status : '';
    if (!statusSet.has(status)) {
      skipped.push({ id, reason: 'status_excluded' });
      continue;
    }
    const headBranch = typeof run?.head_branch === 'string' ? run.head_branch : '';
    if (isReleaseBranchRef(headBranch)) {
      skipped.push({ id, reason: 'release_branch' });
      continue;
    }

    // Require explicit run.pull_requests ownership; never infer PR identity from
    // head_sha alone because multiple PRs/forks can share a commit SHA.
    const associatedPrs = Array.isArray(run?.pull_requests) ? run.pull_requests : [];
    if (associatedPrs.length === 0) {
      skipped.push({ id, reason: 'missing_pr_association' });
      continue;
    }

    /** @type {number[]} */
    const matchedPrs = [];
    let blocked = false;
    for (const assoc of associatedPrs) {
      const prNum = parsePositiveInt(assoc?.number);
      const assocRef = typeof assoc?.head?.ref === 'string' ? assoc.head.ref : '';
      if (!prNum || isReleaseBranchRef(assocRef) || protectedPrNumbers.has(prNum) || !draftPrNumbers.has(prNum)) {
        blocked = true;
        break;
      }
      if (!matchedPrs.includes(prNum)) matchedPrs.push(prNum);
    }
    if (blocked || matchedPrs.length === 0) {
      skipped.push({ id, reason: 'not_open_draft_pr' });
      continue;
    }
    toCancel.push({ id, prNumbers: matchedPrs.sort((a, b) => a - b), headBranch, status });
  }

  return {
    draftPrNumbers: [...draftPrNumbers].sort((a, b) => a - b),
    toCancel,
    skipped,
  };
}

/**
 * Lists open pull requests and cancels queued Draft-PR CI runs via GitHub REST API.
 * Never throws on network/HTTP failures; returns a structured summary with warnings.
 * @param {{
 *   repo: string,
 *   token: string,
 *   workflow?: string,
 *   apiBase?: string,
 *   currentRunId?: number | null,
 *   statuses?: readonly string[],
 *   dryRun?: boolean,
 *   maxPullPages?: number,
 *   maxRunPages?: number,
 *   maxCancels?: number,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 * }} options
 */
export async function yieldDraftCiRuns(options) {
  const repo = (options.repo || '').trim();
  const workflow = (options.workflow || DEFAULT_WORKFLOW).trim();
  const token = options.token || '';
  const apiBase = normalizeApiBase(options.apiBase || 'https://api.github.com');
  const currentRunId = parsePositiveInt(options.currentRunId ?? null);
  const statuses = Array.isArray(options.statuses) && options.statuses.length > 0
    ? [...options.statuses]
    : [...DEFAULT_STATUSES];
  const dryRun = Boolean(options.dryRun);
  const maxPullPages = options.maxPullPages ?? 5;
  const maxRunPages = options.maxRunPages ?? 3;
  const maxCancels = options.maxCancels ?? 100;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const fetchFn = options.fetchImpl ?? fetch;

  /** @type {string[]} */
  const warnings = [];
  /** @type {number[]} */
  const cancelledRunIds = [];
  /** @type {number[]} */
  const cancelledPrNumbers = [];
  /** @type {Array<{ id: number, reason: string }>} */
  const skippedRuns = [];

  if (!isValidRepo(repo)) {
    warnings.push('invalid or missing repository slug');
    return {
      ok: false,
      repo,
      workflow,
      dryRun,
      draftPrNumbers: [],
      scannedRuns: 0,
      cancelledRunIds,
      cancelledPrNumbers,
      skippedRuns,
      warnings,
    };
  }
  if (!isValidWorkflow(workflow)) {
    warnings.push('invalid workflow identifier');
    return {
      ok: false,
      repo,
      workflow,
      dryRun,
      draftPrNumbers: [],
      scannedRuns: 0,
      cancelledRunIds,
      cancelledPrNumbers,
      skippedRuns,
      warnings,
    };
  }
  if (!apiBase) {
    warnings.push('invalid GitHub API base URL');
    return {
      ok: false,
      repo,
      workflow,
      dryRun,
      draftPrNumbers: [],
      scannedRuns: 0,
      cancelledRunIds,
      cancelledPrNumbers,
      skippedRuns,
      warnings,
    };
  }
  if (!token) {
    warnings.push('missing GH_TOKEN/GITHUB_TOKEN; skipping Draft-PR CI yield');
    return {
      ok: false,
      repo,
      workflow,
      dryRun,
      draftPrNumbers: [],
      scannedRuns: 0,
      cancelledRunIds,
      cancelledPrNumbers,
      skippedRuns,
      warnings,
    };
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'harness-mgr-ci-yield-draft-runs',
  };

  /**
   * @param {string} urlPath
   * @param {{ method?: string }} [init]
   */
  async function apiRequest(urlPath, init = {}) {
    return fetchFn(`${apiBase}${urlPath}`, {
      method: init.method ?? 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  // 1. List open pull requests to determine current Draft status.
  /** @type {any[]} */
  const openPulls = [];
  for (let page = 1; page <= maxPullPages; page++) {
    let res;
    try {
      res = await apiRequest(`/repos/${repo}/pulls?state=open&per_page=100&page=${page}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'network error';
      warnings.push(`failed to list open pull requests (page ${page}): ${msg}`);
      return {
        ok: false,
        repo,
        workflow,
        dryRun,
        draftPrNumbers: [],
        scannedRuns: 0,
        cancelledRunIds,
        cancelledPrNumbers,
        skippedRuns,
        warnings,
      };
    }
    if (!res.ok) {
      warnings.push(`failed to list open pull requests (page ${page}): HTTP ${res.status}`);
      return {
        ok: false,
        repo,
        workflow,
        dryRun,
        draftPrNumbers: [],
        scannedRuns: 0,
        cancelledRunIds,
        cancelledPrNumbers,
        skippedRuns,
        warnings,
      };
    }
    let batch;
    try {
      batch = await res.json();
    } catch {
      warnings.push(`invalid JSON from open pull requests (page ${page})`);
      return {
        ok: false,
        repo,
        workflow,
        dryRun,
        draftPrNumbers: [],
        scannedRuns: 0,
        cancelledRunIds,
        cancelledPrNumbers,
        skippedRuns,
        warnings,
      };
    }
    if (!Array.isArray(batch)) {
      warnings.push(`unexpected open pull requests payload (page ${page})`);
      return {
        ok: false,
        repo,
        workflow,
        dryRun,
        draftPrNumbers: [],
        scannedRuns: 0,
        cancelledRunIds,
        cancelledPrNumbers,
        skippedRuns,
        warnings,
      };
    }
    openPulls.push(...batch);
    if (batch.length < 100) break;
  }

  // Short-circuit when no open non-release Draft PRs exist.
  const preliminary = selectDraftRunsToCancel({ openPulls, runs: [], currentRunId, allowedStatuses: statuses });
  if (preliminary.draftPrNumbers.length === 0) {
    return {
      ok: true,
      repo,
      workflow,
      dryRun,
      draftPrNumbers: [],
      scannedRuns: 0,
      cancelledRunIds,
      cancelledPrNumbers,
      skippedRuns,
      warnings,
    };
  }

  // 2. List queued/waiting/pending pull_request runs for the target CI workflow.
  /** @type {any[]} */
  const runs = [];
  for (const status of statuses) {
    for (let page = 1; page <= maxRunPages; page++) {
      let res;
      try {
        res = await apiRequest(
          `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs` +
          `?event=pull_request&status=${encodeURIComponent(status)}&per_page=100&page=${page}`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'network error';
        warnings.push(`failed to list ${status} workflow runs (page ${page}): ${msg}`);
        break;
      }
      if (!res.ok) {
        warnings.push(`failed to list ${status} workflow runs (page ${page}): HTTP ${res.status}`);
        break;
      }
      let payload;
      try {
        payload = await res.json();
      } catch {
        warnings.push(`invalid JSON from ${status} workflow runs (page ${page})`);
        break;
      }
      const batch = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : [];
      runs.push(...batch);
      if (batch.length < 100) break;
    }
  }

  const selection = selectDraftRunsToCancel({
    openPulls,
    runs,
    currentRunId,
    allowedStatuses: statuses,
  });
  skippedRuns.push(...selection.skipped);

  /** @type {Set<string>} */
  const statusSet = new Set(statuses);
  /** @type {Set<number>} */
  const cancelledPrSet = new Set();
  const candidates = selection.toCancel.slice(0, maxCancels);
  if (selection.toCancel.length > maxCancels) {
    warnings.push(`capped cancellations at ${maxCancels} (${selection.toCancel.length} matched)`);
  }

  /**
   * Re-verifies live run status and every associated PR's live open/draft/non-release
   * state immediately before cancelling to eliminate TOCTOU races (e.g. a PR marked
   * Ready for Review or a run transitioning to in_progress after the initial listing).
   * @param {{ id: number, prNumbers: number[] }} candidate
   * @returns {Promise<{ ok: true, prNumbers: number[] } | { ok: false, reason: string, warning?: string }>}
   */
  async function reverifyCandidateLive(candidate) {
    let runRes;
    try {
      runRes = await apiRequest(`/repos/${repo}/actions/runs/${candidate.id}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'network error';
      return { ok: false, reason: 'recheck_error', warning: `failed to recheck run ${candidate.id}: ${msg}` };
    }
    if (!runRes.ok) {
      return {
        ok: false,
        reason: runRes.status === 404 ? 'already_finished' : `recheck_http_${runRes.status}`,
        warning: runRes.status === 404 ? undefined : `failed to recheck run ${candidate.id}: HTTP ${runRes.status}`,
      };
    }
    let liveRun;
    try {
      liveRun = await runRes.json();
    } catch {
      return { ok: false, reason: 'recheck_error', warning: `invalid JSON while rechecking run ${candidate.id}` };
    }
    if (liveRun?.event !== 'pull_request') {
      return { ok: false, reason: 'non_pull_request' };
    }
    if (typeof liveRun?.status !== 'string' || !statusSet.has(liveRun.status)) {
      return { ok: false, reason: 'status_changed_before_cancel' };
    }
    if (isReleaseBranchRef(liveRun?.head_branch)) {
      return { ok: false, reason: 'release_branch' };
    }
    const liveAssocs = Array.isArray(liveRun?.pull_requests) ? liveRun.pull_requests : [];
    if (liveAssocs.length === 0) {
      return { ok: false, reason: 'missing_pr_association' };
    }
    /** @type {number[]} */
    const livePrNumbers = [];
    for (const assoc of liveAssocs) {
      const prNum = parsePositiveInt(assoc?.number);
      const assocRef = typeof assoc?.head?.ref === 'string' ? assoc.head.ref : '';
      if (!prNum || isReleaseBranchRef(assocRef)) {
        return { ok: false, reason: 'not_open_draft_pr' };
      }
      if (!livePrNumbers.includes(prNum)) livePrNumbers.push(prNum);
    }

    for (const prNum of livePrNumbers) {
      let prRes;
      try {
        prRes = await apiRequest(`/repos/${repo}/pulls/${prNum}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'network error';
        return { ok: false, reason: 'recheck_error', warning: `failed to recheck PR #${prNum}: ${msg}` };
      }
      if (!prRes.ok) {
        return {
          ok: false,
          reason: `pr_recheck_http_${prRes.status}`,
          warning: `failed to recheck PR #${prNum}: HTTP ${prRes.status}`,
        };
      }
      let livePr;
      try {
        livePr = await prRes.json();
      } catch {
        return { ok: false, reason: 'recheck_error', warning: `invalid JSON while rechecking PR #${prNum}` };
      }
      if (livePr?.state !== 'open' || livePr?.draft !== true || isReleaseBranchRef(livePr?.head?.ref)) {
        return { ok: false, reason: 'pr_no_longer_draft' };
      }
    }
    return { ok: true, prNumbers: livePrNumbers.sort((a, b) => a - b) };
  }

  for (const run of candidates) {
    const liveCheck = await reverifyCandidateLive(run);
    if (!liveCheck.ok) {
      if (liveCheck.warning) warnings.push(liveCheck.warning);
      skippedRuns.push({ id: run.id, reason: liveCheck.reason });
      continue;
    }

    if (dryRun) {
      cancelledRunIds.push(run.id);
      for (const n of liveCheck.prNumbers) cancelledPrSet.add(n);
      continue;
    }
    let res;
    try {
      res = await apiRequest(`/repos/${repo}/actions/runs/${run.id}/cancel`, { method: 'POST' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'network error';
      warnings.push(`failed to cancel run ${run.id}: ${msg}`);
      skippedRuns.push({ id: run.id, reason: 'cancel_error' });
      continue;
    }
    if (res.status === 202 || res.ok) {
      cancelledRunIds.push(run.id);
      for (const n of liveCheck.prNumbers) cancelledPrSet.add(n);
    } else if (res.status === 409) {
      skippedRuns.push({ id: run.id, reason: 'already_finished' });
    } else {
      warnings.push(`failed to cancel run ${run.id}: HTTP ${res.status}`);
      skippedRuns.push({ id: run.id, reason: `http_${res.status}` });
    }
  }

  cancelledPrNumbers.push(...[...cancelledPrSet].sort((a, b) => a - b));

  return {
    ok: warnings.length === 0,
    repo,
    workflow,
    dryRun,
    draftPrNumbers: selection.draftPrNumbers,
    scannedRuns: runs.length,
    cancelledRunIds,
    cancelledPrNumbers,
    skippedRuns,
    warnings,
  };
}

/**
 * CLI entrypoint. Always exits 0 on runtime/API warnings (fail-open) and exits 2
 * only on invalid CLI flags.
 * @param {string[]} [argv]
 * @param {Record<string, string | undefined>} [env]
 * @param {{ fetchImpl?: typeof fetch }} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  let repo = env.GITHUB_REPOSITORY ?? '';
  let workflow = DEFAULT_WORKFLOW;
  let currentRunId = env.GITHUB_RUN_ID ?? '';
  let statusesRaw = DEFAULT_STATUSES.join(',');
  let dryRun = false;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--repo' && argv[i + 1]) {
      repo = argv[++i];
    } else if (arg === '--workflow' && argv[i + 1]) {
      workflow = argv[++i];
    } else if (arg === '--current-run-id' && argv[i + 1]) {
      currentRunId = argv[++i];
    } else if (arg === '--statuses' && argv[i + 1]) {
      statusesRaw = argv[++i];
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '-h' || arg === '--help') {
      process.stdout.write(
        'Usage: node scripts/ci-yield-draft-runs.mjs [--repo <owner/name>] [--workflow <ci.yml>] ' +
        '[--current-run-id <id>] [--statuses <queued,waiting,pending>] [--dry-run] [--json]\n'
      );
      return 0;
    } else {
      process.stderr.write(`Unknown or incomplete argument: ${arg}\n`);
      return 2;
    }
  }

  const statuses = parseStatuses(statusesRaw);
  if (!statuses) {
    process.stderr.write(`Invalid --statuses value: ${statusesRaw}\n`);
    return 2;
  }

  const token = env.GH_TOKEN || env.GITHUB_TOKEN || '';
  const apiBase = env.GITHUB_API_URL || 'https://api.github.com';

  const result = await yieldDraftCiRuns({
    repo,
    token,
    workflow,
    apiBase,
    currentRunId: parsePositiveInt(currentRunId),
    statuses,
    dryRun,
    fetchImpl: deps.fetchImpl,
  });

  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const warning of result.warnings) {
      process.stdout.write(`::warning::${warning}\n`);
    }
    if (result.cancelledRunIds.length > 0) {
      const verb = result.dryRun ? 'Would yield' : 'Yielded';
      const prs = result.cancelledPrNumbers.map((n) => `#${n}`).join(', ');
      process.stdout.write(
        `${verb} ${result.cancelledRunIds.length} queued Draft-PR CI run(s) ` +
        `(PRs: ${prs}; runs: ${result.cancelledRunIds.join(', ')}).\n`
      );
    } else {
      process.stdout.write(
        `No queued Draft-PR CI runs to yield ` +
        `(open draft PRs: ${result.draftPrNumbers.length}, scanned runs: ${result.scannedRuns}).\n`
      );
    }
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stdout.write(`::warning::Draft-PR CI yield failed unexpectedly: ${msg}\n`);
      process.exitCode = 0;
    }
  );
}

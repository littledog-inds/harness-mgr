#!/usr/bin/env node
// Reconcile the shared AC gate comment with the monitored CI run (#1179, #1375).
// Zero runtime dependencies; Node >=20 ESM.

import { evaluateWithContext } from './lib/pr-ac-context.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const AC_GATE_MARKER = '<!-- hm-ac-gate -->';
export const AC_GATE_DATA_PREFIX = '<!-- hm-ac-gate-data:';
export const AC_GATE_DATA_SUFFIX = ' -->';
export const PENDING_CI_NOTE_PREFIX = '> Pending CI:';
export const GITHUB_API_BASE = 'https://api.github.com';
export const MONITORED_CI_WORKFLOW = 'ci.yml';
export const PR_AC_GATE_WORKFLOW = 'pr-ac-gate.yml';
export const DEFAULT_PR_GATE_WAIT_MAX_MS = 240_000;
export const DEFAULT_PR_GATE_POLL_INTERVAL_MS = 5_000;
export const MAX_COMMENT_CHARS = 65_000;

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_40_RE = /^[0-9a-f]{40}$/i;
const HASH_16_RE = /^[0-9a-f]{16}$/i;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

// Linear-time subject + execution-outcome matchers so documentation or test-authoring
// criteria mentioning a tool name (e.g. "Document npm test in README.") stay visible.
const CI_SUBJECT_RE =
  /\b(?:npm\s+(?:run\s+)?(?:test|lint|typecheck|man:check|api:check|trust:check|release:check)|node\s+--test|actionlint|zizmor|ci\s+gate|ci\s+checks?|unit\s+tests?|integration\s+tests?|targeted\s+tests?|test\s+suite|all\s+tests?|tests?|lint(?:ing)?|typecheck(?:ing)?|build)\b/i;

const CI_EXECUTION_OUTCOME_RE =
  /\b(?:(?:all\s+)?tests?\s+pass(?:es|ing)?\b|test\s+suite\s+pass(?:es|ing)?\b|ci\s+(?:gate|checks?)\s+pass(?:es|ing)?\b|build\s+pass(?:es|ing)?\b|(?:npm\s+(?:run\s+)?(?:test|lint|typecheck|man:check|api:check|trust:check|release:check)|lint(?:ing)?|typecheck(?:ing)?)\s+pass(?:es|ing)?\b|pass(?:es|ed|ing)?\s+(?:cleanly|without|on|across|for|all|npm|node)\b|(?:pass|passes|passing|succeed|succeeds|succeeding|green)\b(?:\s*[.,;!?)]|\s*$)|(?:report|reports|with)\s+zero\s+(?:errors?|warnings?|findings?|failures?)\b|zero\s+(?:errors?|warnings?|findings?|failures?)\b|no\s+(?:errors?|failures?|regressions?)\b)/i;

const SELF_CHECK_NAME_RE =
  /^(?:pr-ac-gate|pr-ac-gate\s*\/\s*pr-ac-gate|reconcile pending ci ac verdicts|pr lifecycle & ac gate|pr-ac-checkoff|pr merge ac checkoff)$/i;

/**
 * @typedef {{
 *   passed: number,
 *   failed: number,
 *   pending: number,
 *   skipped: number,
 * }} CiCounts
 *
 * @typedef {{
 *   available: boolean,
 *   incomplete: boolean,
 *   state: 'pending' | 'passed' | 'failed' | 'cancelled' | 'skipped' | 'unavailable',
 *   total: number,
 *   counts: CiCounts,
 *   passed: string[],
 *   passedJobs: string[],
 *   failed: string[],
 *   pending: string[],
 *   skipped: string[],
 * }} CiSummary
 *
 * @typedef {{
 *   issue: number,
 *   hash: string,
 *   verdict: 'PASS' | 'FAIL' | 'UNVERIFIED',
 *   confidence: number,
 * }} GateCriterionMeta
 *
 * @typedef {{
 *   v: number,
 *   headSha: string,
 *   baseSha: string,
 *   prNumber: number,
 *   runId: number,
 *   runAttempt: number,
 *   lifecyclePassed: boolean,
 *   evaluator: string,
 *   overflowCount: number,
 *   criteria: GateCriterionMeta[],
 * }} GateMetadata
 */

/**
 * Validates and normalizes the GitHub API base URL.
 * Allows https:// anywhere and http:// strictly on loopback hosts (tests).
 * @param {unknown} raw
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
 * Parses a positive safe integer, or returns null when absent/invalid.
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
 * Validates a 40-char hexadecimal Git commit SHA.
 * @param {unknown} value
 * @returns {value is string}
 */
export function isValidSha(value) {
  return typeof value === 'string' && SHA_40_RE.test(value.trim());
}

/**
 * Scrubs secret token strings from log or error messages.
 * @param {unknown} text
 * @param {string[]} [tokens]
 * @returns {string}
 */
export function redactTokens(text, tokens = []) {
  let out = String(text ?? '');
  for (const tok of tokens) {
    if (typeof tok === 'string' && tok.length >= 6) {
      out = out.split(tok).join('[REDACTED]');
    }
  }
  return out;
}

/**
 * Normalizes criterion text identically to `littledog-inds/.github`'s `pr-lifecycle-ac.mjs`.
 * @param {unknown} text
 * @returns {string}
 */
export function normalizeCriterionText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Computes the 16-hex-char SHA-256 criterion identity used in `<!-- hm-ac-gate-data -->`.
 * @param {number} issueNumber
 * @param {string} rawText
 * @returns {string}
 */
export function computeCriterionHash(issueNumber, rawText) {
  const normalized = normalizeCriterionText(rawText);
  return crypto.createHash('sha256').update(`${Number(issueNumber)}\0${normalized}`).digest('hex').slice(0, 16);
}

/**
 * Returns true when an acceptance criterion asserts that CI, lint, typecheck, build, or tests
 * execute and pass/succeed cleanly (never matching documentation or test-authoring items that
 * merely name a command or CI concept without asserting execution outcome).
 * @param {unknown} text
 * @returns {boolean}
 */
export function isCiVerificationCriterion(text) {
  const str = String(text ?? '');
  return CI_SUBJECT_RE.test(str) && CI_EXECUTION_OUTCOME_RE.test(str);
}

// The broader pending detector may defer mixed requirements. Only this closed
// grammar can turn a failure into a pass. Never discard arbitrary trailing prose.
// actionlint and zizmor have conditional steps even when Security lint succeeds.
const COMMAND = /^(?:npm test|npm run (?:lint|typecheck|test|test:coverage|man:check|trust:check|api:check)|node --test)$/;
const CHECK_NAME = /^(?:(?:all )?ci(?: gate| checks?)?|(?:all |unit |integration |targeted )?tests?|test suite|lint(?:ing)?|typecheck(?:ing)?)$/i;
const OUTCOME = / (?:pass(?:es|ed|ing)?|succeed(?:s|ed|ing)?|(?:(?:is|are) )?green|(?:reports? )?(?:zero|0|no) (?:errors?|failures?))$/i;

/** @param {string} text */
function pureChecks(text) {
  let value = normalizeCriterionText(text).replaceAll('`', '').trim();
  if (!value || value.length > 1000) return [];
  value = value.replace(/[.!]$/, '').replace(/ (?:with (?:0|zero|no) (?:failures|errors)|without (?:failures|errors|regressions))$/i, '')
    .replace(/ cleanly$/i, '').replace(/ on (?:the )?pr head(?: commit)?$/i, '');
  const prefix = /^(?:pass(?:es)?|run) /i.test(value);
  value = value.replace(/^(?:pass(?:es)?|run) /i, '');
  const parts = value.split(/&&|,|\band\b| \/ /i).map(part => part.trim()).filter(Boolean);
  const commands = parts.map(part => part.replace(OUTCOME, ''));
  if (!commands.every(command => COMMAND.test(command) || CHECK_NAME.test(command))) return [];
  return prefix || OUTCOME.test(parts.at(-1) ?? '') || commands.every(cmd => COMMAND.test(cmd)) ? commands : [];
}

/** @param {string} text */
export function isPureCiCriterion(text) {
  return pureChecks(text).length > 0;
}

/**
 * Match the required jobs in ci.yml, not optional shards or commit status contexts.
 * A green aggregate alone cannot prove that docs-only CI executed the test suite.
 * @param {string} text
 * @param {string[]} passedJobs
 */
function hasExecutionEvidence(text, passedJobs) {
  if (!passedJobs.includes('CI Gate')) return false;
  return pureChecks(text).every(command => {
    if (/\bci\b/i.test(command)) return true;
    if (/\btests?\b/i.test(command)) return passedJobs.some(job => /^ubuntu-latest \/ Node \d+$/.test(job));
    return passedJobs.includes('Static analysis (Oxlint + Typecheck)');
  });
}

/** @param {string} text */
function allowsSupplementalEvaluation(text) {
  // Supplemental facts never establish that an arbitrary command executed.
  return !isCiVerificationCriterion(text) && !isPureCiCriterion(text) &&
    !/\b(?:npm|npx|node|pnpm|yarn|actionlint|zizmor|lint|typecheck|green|pass(?:es|ed|ing)?|succeed(?:s|ed|ing)?|run(?:s|ning)?|execute[ds]?|exits?|test:)\b/i.test(text);
}

/**
 * Extracts `issueNumber:hash -> fullText` entries for markdown checklist items on a linked issue
 * so criteria truncated to 160 characters in the PR comment table are still classified accurately.
 * @param {number} issueNumber
 * @param {unknown} issueBody
 * @returns {Map<string, string>}
 */
export function extractCriteriaByHash(issueNumber, issueBody) {
  /** @type {Map<string, string>} */
  const map = new Map();
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) return map;
  const lines = String(issueBody ?? '').split(/\r?\n/);
  let fence = '';
  let currentText = '';

  const flush = () => {
    const normalized = normalizeCriterionText(currentText);
    if (normalized) {
      map.set(`${issueNumber}:${computeCriterionHash(issueNumber, normalized)}`, normalized);
    }
    currentText = '';
  };

  for (const rawLine of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length && !fenceMatch[2].trim()) {
        fence = '';
      }
      continue;
    }
    if (fenceMatch) {
      flush();
      fence = fenceMatch[1];
      continue;
    }

    const taskMatch = /^ {0,6}[-*+]\s+\[([ xX])\]\s+(.+)$/.exec(rawLine);
    if (taskMatch) {
      flush();
      currentText = taskMatch[2];
      continue;
    }

    if (currentText) {
      const trimmed = rawLine.trim();
      if (!trimmed || /^ {0,3}(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s)/.test(rawLine)) {
        flush();
      } else {
        currentText += ` ${trimmed}`;
      }
    }
  }
  flush();
  return map;
}

/**
 * Returns true when a GitHub check-run belongs to the PR AC gate workflow itself.
 * @param {Record<string, unknown>} run
 * @param {Set<number>} selfRunIds
 * @returns {boolean}
 */
function isSelfCheckRun(run, selfRunIds) {
  const app = /** @type {{ slug?: unknown } | null} */ (run.app);
  const appSlug = String(app?.slug ?? '').trim().toLowerCase();
  if (appSlug && appSlug !== 'github-actions') return false;

  const name = String(run.name ?? '').trim();
  const detailsUrl = String(run.details_url ?? '').trim();
  const htmlUrl = String(run.html_url ?? '').trim();
  const urlMatch = /\/actions\/runs\/(\d+)\//.exec(detailsUrl) || /\/actions\/runs\/(\d+)\//.exec(htmlUrl);
  const observedRunId = urlMatch ? Number(urlMatch[1]) : 0;

  if (selfRunIds.size > 0) {
    if (observedRunId > 0) {
      return selfRunIds.has(observedRunId);
    }
    if (detailsUrl || htmlUrl) return false;
  } else if ((detailsUrl || htmlUrl) && observedRunId === 0) {
    return false;
  }
  return SELF_CHECK_NAME_RE.test(name);
}

/**
 * Classifies the monitored `CI` workflow runs for a commit SHA.
 * Returns `'pending'` only when a `CI` run is still in-flight (or none has started yet for an
 * uncompleted commit), so an unrelated external pending status after `CI` completes never strands
 * a `PENDING` verdict without a matching refresh event.
 *
 * @param {unknown[] | null} monitoredWorkflowRuns
 * @returns {'pending' | 'passed' | 'failed' | 'cancelled' | 'none' | null}
 */
function classifyMonitoredWorkflowRuns(monitoredWorkflowRuns) {
  if (!Array.isArray(monitoredWorkflowRuns)) return null;
  const runs = monitoredWorkflowRuns.filter((r) => Boolean(r && typeof r === 'object'));
  if (runs.length === 0) return 'none';

  // Pick the latest run by numeric id (or first element, as GitHub returns newest first).
  let latest = /** @type {Record<string, unknown>} */ (runs[0]);
  let latestId = parsePositiveInt(latest.id) ?? 0;
  for (const item of runs) {
    const obj = /** @type {Record<string, unknown>} */ (item);
    const id = parsePositiveInt(obj.id) ?? 0;
    if (id > latestId) {
      latest = obj;
      latestId = id;
    }
  }

  const status = String(latest.status ?? '').trim().toLowerCase();
  if (status !== 'completed') return 'pending';

  const conclusion = String(latest.conclusion ?? '').trim().toLowerCase();
  if (conclusion === 'success') return 'passed';
  if (conclusion === 'cancelled') return 'cancelled';
  return 'failed';
}

/**
 * Summarizes commit check-runs, commit statuses, and optional monitored `CI` workflow runs into a
 * deterministic CI state, excluding self-checks belonging to the PR AC gate workflow run.
 * Incomplete or unavailable evidence (missing check-runs, missing commit-status, or truncated
 * pagination) never produces `'pending'` so hidden failures are never masked.
 *
 * @param {unknown[]} [checkRuns]
 * @param {{ state?: unknown, statuses?: unknown[] } | null} [commitStatus]
 * @param {{
 *   available?: boolean,
 *   statusAvailable?: boolean,
 *   incomplete?: boolean,
 *   selfRunId?: number | null,
 *   selfRunIds?: Iterable<number> | null,
 *   monitoredWorkflowRuns?: unknown[] | null,
 * }} [options]
 * @returns {CiSummary}
 */
export function summarizeCiStatus(
  checkRuns = [],
  commitStatus = null,
  {
    available = true,
    statusAvailable = true,
    incomplete = false,
    selfRunId = null,
    selfRunIds = null,
    monitoredWorkflowRuns = null,
  } = {},
) {
  if (!available) {
    return {
      available: false,
      incomplete: true,
      state: 'unavailable',
      total: 0,
      counts: { passed: 0, failed: 0, pending: 0, skipped: 0 },
      passed: [],
      passedJobs: [],
      failed: [],
      pending: [],
      skipped: [],
    };
  }

  /** @type {Set<number>} */
  const selfIds = new Set();
  const singleId = parsePositiveInt(selfRunId);
  if (singleId !== null) selfIds.add(singleId);
  if (selfRunIds) {
    for (const id of selfRunIds) {
      const parsed = parsePositiveInt(id);
      if (parsed !== null) selfIds.add(parsed);
    }
  }

  /** @type {Map<string, Record<string, unknown>>} */
  const dedupedRuns = new Map();
  let anon = 0;
  for (const item of Array.isArray(checkRuns) ? checkRuns : []) {
    if (!item || typeof item !== 'object') continue;
    const run = /** @type {Record<string, unknown>} */ (item);
    const rawName = String(run.name ?? '').trim();
    if (!rawName || isSelfCheckRun(run, selfIds)) continue;
    const id = parsePositiveInt(run.id);
    const key = id !== null ? `run:${id}` : `anon:${anon++}`;
    dedupedRuns.set(key, run);
  }

  /** @type {string[]} */
  const passed = [];
  /** @type {string[]} */
  const failed = [];
  /** @type {string[]} */
  const pending = [];
  /** @type {string[]} */
  const skipped = [];
  /** @type {string[]} */
  const passedJobs = [];
  const monitoredId = monitoredWorkflowRuns?.reduce((/** @type {number} */ max, item) => {
    const run = /** @type {{ id?: unknown }} */ (item);
    return Math.max(max, parsePositiveInt(run?.id) ?? 0);
  }, 0);

  for (const run of dedupedRuns.values()) {
    const name = String(run.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!name) continue;
    const status = String(run.status ?? '').trim().toLowerCase();
    const conclusion = String(run.conclusion ?? '').trim().toLowerCase();
    if (status !== 'completed') {
      pending.push(name);
    } else if (conclusion === 'success') {
      passed.push(name);
      // A commit can also have similarly named jobs from other workflows.
      const details = String(run.details_url ?? '');
      const app = /** @type {{ slug?: string }} */ (run.app);
      if (!monitoredWorkflowRuns || (monitoredId && app?.slug === 'github-actions' &&
          details.includes(`/actions/runs/${monitoredId}/`))) passedJobs.push(name);
    } else if (conclusion === 'neutral' || conclusion === 'skipped') {
      skipped.push(name);
    } else {
      failed.push(name);
    }
  }

  const statuses = Array.isArray(commitStatus?.statuses) ? commitStatus.statuses : [];
  /** @type {Set<string>} */
  const seenContexts = new Set();
  for (const item of statuses) {
    if (!item || typeof item !== 'object') continue;
    const st = /** @type {{ context?: unknown, state?: unknown }} */ (item);
    const rawContext = String(st.context ?? '').trim();
    if (!rawContext) continue;
    const lower = rawContext.toLowerCase();
    if (seenContexts.has(lower)) continue;
    seenContexts.add(lower);
    const name = rawContext.replace(/\s+/g, ' ').slice(0, 100);
    const stState = String(st.state ?? '').trim().toLowerCase();
    if (stState === 'success') {
      passed.push(name);
    } else if (stState === 'pending') {
      pending.push(name);
    } else {
      failed.push(name);
    }
  }

  const combinedState = String(commitStatus?.state ?? '').trim().toLowerCase();
  if ((combinedState === 'failure' || combinedState === 'error') && failed.length === 0) {
    failed.push(`commit-status:${combinedState}`);
  }
  if (combinedState === 'pending' && statuses.length > 0 && pending.length === 0) {
    pending.push('commit-status:pending');
  }

  const counts = {
    passed: passed.length,
    failed: failed.length,
    pending: pending.length,
    skipped: skipped.length,
  };
  const total = counts.passed + counts.failed + counts.pending + counts.skipped;
  const evidenceIncomplete = Boolean(incomplete || !statusAvailable);
  const monitoredState = classifyMonitoredWorkflowRuns(monitoredWorkflowRuns);

  /** @type {CiSummary['state']} */
  let state;
  if (counts.failed > 0 || monitoredState === 'failed') {
    state = 'failed';
  } else if (monitoredState === 'cancelled') {
    state = 'cancelled';
  } else if (evidenceIncomplete) {
    // Incomplete pagination or inaccessible commit statuses can hide a failure; never mark PENDING.
    state = 'unavailable';
  } else if (monitoredState !== null) {
    // Align pending detection strictly with the monitored `CI` workflow that triggers refresh.
    if (monitoredState === 'pending') {
      state = 'pending';
    } else if (monitoredState === 'none') {
      state = total === 0 ? 'pending' : 'unavailable';
    } else {
      state = counts.pending > 0 ? 'unavailable' : counts.passed > 0 ? 'passed' : 'skipped';
    }
  } else if (counts.pending > 0 || total === 0) {
    state = 'pending';
  } else if (counts.passed > 0) {
    state = 'passed';
  } else {
    state = 'skipped';
  }

  return {
    available: !evidenceIncomplete,
    incomplete: evidenceIncomplete,
    state,
    total,
    counts,
    passed: passed.slice(0, 60),
    passedJobs,
    failed: failed.slice(0, 60),
    pending: pending.slice(0, 60),
    skipped: skipped.slice(0, 20),
  };
}

/**
 * Resolves an acceptance criterion's effective verdict given its text, evaluator verdict, and CI state.
 * Only a pure execution assertion can inherit a completed CI verdict.
 * @param {{ criterionText: string, baseVerdict: string, ciState: CiSummary['state'] }} params
 * @returns {'PASS' | 'FAIL' | 'PENDING' | 'UNVERIFIED'}
 */
export function resolveCriterionVerdict({ criterionText, baseVerdict, ciState }) {
  const verdict = String(baseVerdict ?? '').trim().toUpperCase();
  if (!['PASS', 'FAIL', 'PENDING'].includes(verdict)) return 'UNVERIFIED';
  const pure = isPureCiCriterion(criterionText);
  if (ciState === 'pending') {
    if (verdict === 'PASS') return 'PASS';
    if (pure || isCiVerificationCriterion(criterionText)) return 'PENDING';
  }
  if (pure) return ciState === 'passed' ? 'PASS' : 'FAIL';
  if (verdict === 'PASS') return 'PASS';
  return 'FAIL';
}

/**
 * Returns true when a GitHub comment object is an authentic `github-actions[bot]` gate comment.
 * @param {unknown} comment
 * @returns {boolean}
 */
export function isAuthenticBotGateComment(comment) {
  if (!comment || typeof comment !== 'object') return false;
  const obj = /** @type {{ user?: { login?: unknown }, body?: unknown }} */ (comment);
  const login = String(obj.user?.login ?? '').trim().toLowerCase();
  if (login !== 'github-actions[bot]' && login !== 'github-actions') return false;
  return String(obj.body ?? '').trimStart().startsWith(AC_GATE_MARKER);
}

/**
 * Strictly parses the embedded `<!-- hm-ac-gate-data:{...} -->` JSON block from a gate comment.
 * @param {unknown} body
 * @returns {GateMetadata | null}
 */
export function parseGateMetadata(body) {
  const str = String(body ?? '');
  if (!str.trimStart().startsWith(AC_GATE_MARKER)) return null;
  const startIdx = str.lastIndexOf(AC_GATE_DATA_PREFIX);
  if (startIdx === -1) return null;
  const jsonStart = startIdx + AC_GATE_DATA_PREFIX.length;
  const endIdx = str.indexOf('-->', jsonStart);
  if (endIdx === -1) return null;

  let parsed;
  try {
    parsed = JSON.parse(str.slice(jsonStart, endIdx).trim());
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.v !== 1) return null;
  if (!isValidSha(parsed.headSha) || !isValidSha(parsed.baseSha)) return null;
  if (!Number.isInteger(parsed.prNumber) || parsed.prNumber <= 0) return null;
  if (!Number.isSafeInteger(parsed.runId) || parsed.runId < 0) return null;
  if (typeof parsed.lifecyclePassed !== 'boolean') return null;
  if (!Array.isArray(parsed.criteria)) return null;

  /** @type {GateCriterionMeta[]} */
  const criteria = [];
  for (const row of parsed.criteria) {
    if (!row || typeof row !== 'object') return null;
    if (!Number.isInteger(row.issue) || row.issue <= 0) return null;
    if (typeof row.hash !== 'string' || !HASH_16_RE.test(row.hash)) return null;
    if (row.verdict !== 'PASS' && row.verdict !== 'FAIL' && row.verdict !== 'UNVERIFIED') return null;
    if (typeof row.confidence !== 'number' || !Number.isFinite(row.confidence) || row.confidence < 0 || row.confidence > 1) {
      return null;
    }
    criteria.push({
      issue: row.issue,
      hash: row.hash.toLowerCase(),
      verdict: row.verdict,
      confidence: Math.round(row.confidence * 100) / 100,
    });
  }

  return {
    v: 1,
    headSha: String(parsed.headSha).trim().toLowerCase(),
    baseSha: String(parsed.baseSha).trim().toLowerCase(),
    prNumber: parsed.prNumber,
    runId: parsed.runId,
    runAttempt: Number.isSafeInteger(parsed.runAttempt) && parsed.runAttempt > 0 ? parsed.runAttempt : 1,
    lifecyclePassed: parsed.lifecyclePassed,
    evaluator: typeof parsed.evaluator === 'string' ? parsed.evaluator : 'unknown',
    overflowCount: Number.isInteger(parsed.overflowCount) && parsed.overflowCount >= 0 ? parsed.overflowCount : 0,
    criteria,
  };
}

/**
 * Serializes `GateMetadata` into an escaped `<!-- hm-ac-gate-data:{...} -->` comment.
 * @param {GateMetadata} metadata
 * @returns {string}
 */
export function serializeGateMetadata(metadata) {
  const encoded = JSON.stringify(metadata)
    .replace(/--/g, '\\u002d\\u002d')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e');
  return `${AC_GATE_DATA_PREFIX}${encoded}${AC_GATE_DATA_SUFFIX}`;
}

/**
 * Formats the `- **CI checks observed:** ...` status line from a `CiSummary`.
 * @param {CiSummary} ciSummary
 * @returns {string}
 */
function formatCiObservedLine(ciSummary) {
  const { passed, failed, pending, skipped } = ciSummary.counts;
  const skippedPart = skipped > 0 ? `, ${skipped} skipped` : '';
  const incompletePart = ciSummary.incomplete ? ' (incomplete)' : '';
  return `- **CI checks observed:** ${passed} passed, ${failed} failed, ${pending} pending${skippedPart}${incompletePart}`;
}

/**
 * Formats the table evidence text for a `PENDING` CI criterion row.
 * @param {CiSummary} ciSummary
 * @returns {string}
 */
function formatPendingEvidence(ciSummary) {
  if (ciSummary.total > 0) {
    return `CI checks still running (${ciSummary.counts.passed} passed, ${ciSummary.counts.pending} pending); will re-evaluate automatically when CI completes`;
  }
  return 'Waiting for CI checks to start; will re-evaluate automatically when CI completes';
}

/**
 * Parses one Markdown table row from `### Acceptance criteria evaluation` in linear time.
 * @param {string} line
 * @returns {{ issue: number, criterion: string, verdict: string, confidence: string, evidence: string } | null}
 */
function parseCriteriaTableRow(line) {
  if (!line.startsWith('| #') || !line.endsWith('|')) return null;
  const cells = line.split('|');
  if (cells.length !== 7) return null;
  const issueCell = cells[1].trim();
  const issueMatch = /^#([1-9]\d*)$/.exec(issueCell);
  if (!issueMatch) return null;
  const verdictCell = cells[3].trim();
  const verdictMatch = /^\*\*([A-Z]+)\*\*$/.exec(verdictCell);
  if (!verdictMatch) return null;
  return {
    issue: Number(issueMatch[1]),
    criterion: cells[2].trim(),
    verdict: verdictMatch[1],
    confidence: cells[4].trim(),
    evidence: cells[5].trim(),
  };
}

/**
 * Sanitizes criterion text to match the 160-char Markdown table cell truncation in `pr-lifecycle-ac.mjs`.
 * @param {string} text
 * @returns {string}
 */
function toTableCellPrefix(text) {
  return normalizeCriterionText(text).replaceAll('`', '').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('|', '&#124;').slice(0, 160).trim();
}

/**
 * Checks whether a metadata entry's full text (when known) renders to `rowNorm`.
 * @param {GateCriterionMeta} candidate
 * @param {string} rowNorm
 * @param {Map<string, string> | null} fullCriteriaByKey
 * @returns {{ matches: boolean, fullText: string | null }}
 */
function checkCandidateRenderedMatch(candidate, rowNorm, fullCriteriaByKey) {
  const full = fullCriteriaByKey?.get(`${candidate.issue}:${candidate.hash}`) ?? null;
  if (full !== null) {
    const legacy = normalizeCriterionText(full).replaceAll('|', '/').slice(0, 160).trim();
    return { matches: toTableCellPrefix(full) === rowNorm || legacy === rowNorm, fullText: full };
  }
  const exactHash = computeCriterionHash(candidate.issue, rowNorm);
  return { matches: candidate.hash === exactHash, fullText: null };
}

/**
 * Matches a parsed Markdown table row to its corresponding metadata entry and full criterion text.
 * Prefers the positional metadata entry only while rows remain positionally aligned with metadata
 * (and issue, verdict, and rendered text do not conflict), so visually colliding sanitized texts
 * (such as `|` vs `/`) never cross-contaminate sibling `PASS` metadata entries. When out of order,
 * falls back to an unambiguous scan requiring matching issue and verdict; skips metadata mutation
 * when multiple candidates are ambiguous.
 *
 * @param {{ issue: number, criterion: string, verdict: string }} row
 * @param {number} rowIdx
 * @param {GateCriterionMeta[]} criteriaMeta
 * @param {Set<number>} matchedMetaIndices
 * @param {Map<string, string> | null} fullCriteriaByKey
 * @param {boolean} positionalAligned
 * @returns {{ metaRow: GateCriterionMeta | null, fullText: string, ambiguous: boolean, matchedPositionally: boolean }}
 */
function matchRowToMetadata(row, rowIdx, criteriaMeta, matchedMetaIndices, fullCriteriaByKey, positionalAligned) {
  const rowNorm = normalizeCriterionText(row.criterion);
  const expectedMetaVerdict = row.verdict === 'PASS' ? 'PASS' : row.verdict === 'FAIL' ? 'FAIL' : 'UNVERIFIED';

  // 1. Prefer positional alignment while prior rows stayed aligned and issue/verdict/rendered text agree.
  if (positionalAligned && rowIdx < criteriaMeta.length && !matchedMetaIndices.has(rowIdx)) {
    const pos = criteriaMeta[rowIdx];
    if (pos.issue === row.issue && pos.verdict === expectedMetaVerdict) {
      const full = fullCriteriaByKey?.get(`${pos.issue}:${pos.hash}`) ?? null;
      if (full === null || checkCandidateRenderedMatch(pos, rowNorm, fullCriteriaByKey).matches) {
        matchedMetaIndices.add(rowIdx);
        return { metaRow: pos, fullText: full || row.criterion, ambiguous: false, matchedPositionally: true };
      }
    }
  }

  // 2. Fall back to scanning unmatched entries with the same issue and verdict.
  /** @type {Array<{ idx: number, metaRow: GateCriterionMeta, fullText: string }>} */
  const matches = [];
  for (let idx = 0; idx < criteriaMeta.length; idx++) {
    if (matchedMetaIndices.has(idx)) continue;
    const candidate = criteriaMeta[idx];
    if (candidate.issue !== row.issue || candidate.verdict !== expectedMetaVerdict) continue;
    const checked = checkCandidateRenderedMatch(candidate, rowNorm, fullCriteriaByKey);
    if (checked.matches) {
      matches.push({ idx, metaRow: candidate, fullText: checked.fullText || row.criterion });
    }
  }

  if (matches.length === 1) {
    matchedMetaIndices.add(matches[0].idx);
    return { metaRow: matches[0].metaRow, fullText: matches[0].fullText, ambiguous: false, matchedPositionally: false };
  }
  if (matches.length > 1) {
    return { metaRow: null, fullText: row.criterion, ambiguous: true, matchedPositionally: false };
  }

  return { metaRow: null, fullText: row.criterion, ambiguous: false, matchedPositionally: false };
}

/**
 * Reconciles an existing `<!-- hm-ac-gate -->` comment against live CI status.
 * When the monitored `CI` workflow is still in-flight (`ciSummary.state === 'pending'`), upgrades
 * CI/test-execution criteria that scored `FAIL` into `**PENDING**` (with `UNVERIFIED` metadata so
 * merge checkoff remains strictly schema-compatible and never treats pending rows as `PASS`).
 * Reconcile both fresh evaluator rows and previously deferred rows after CI completes.
 * Never promote a truncated or mismatched row without hash-verified full text.
 *
 * @param {string} commentBody
 * @param {CiSummary} ciSummary
 * @param {{ fullCriteriaByKey?: Map<string, string> | null, contextPasses?: Map<string, number> }} [options]
 * @returns {{ changed: boolean, body: string, pendingCount: number, reason: string }}
 */
export function reconcilePendingCiComment(commentBody, ciSummary, { fullCriteriaByKey = null, contextPasses = new Map() } = {}) {
  const raw = String(commentBody ?? '');
  const meta = parseGateMetadata(raw);
  if (!meta) {
    return { changed: false, body: raw, pendingCount: 0, reason: 'invalid-gate-comment' };
  }
  if (!ciSummary) {
    return { changed: false, body: raw, pendingCount: 0, reason: 'ci-unknown' };
  }

  const dataStartIdx = raw.lastIndexOf(AC_GATE_DATA_PREFIX);
  const visiblePart = raw.slice(0, dataStartIdx).trimEnd();
  const lines = visiblePart.split(/\r?\n/);

  /** @type {GateCriterionMeta[]} */
  const nextCriteriaMeta = meta.criteria.map((c) => ({ ...c }));
  /** @type {Set<number>} */
  const matchedMetaIndices = new Set();
  const counts = ciSummary.counts;
  const ciState = !ciSummary.available || ciSummary.incomplete || counts.failed > 0 ||
    (ciSummary.state === 'passed' && (counts.pending > 0 || counts.passed === 0))
    ? 'unavailable' : ciSummary.state;
  let changed = false;
  let deferred = 0;

  let inCriteriaTable = false;
  let rowIdx = 0;
  let pendingCount = 0;
  let positionalAligned = true;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '### Acceptance criteria evaluation') {
      inCriteriaTable = true;
      continue;
    }
    if (inCriteriaTable && line.startsWith('### ')) {
      inCriteriaTable = false;
      continue;
    }
    if (!inCriteriaTable) continue;

    const row = parseCriteriaTableRow(line);
    if (!row) continue;

    const { metaRow, fullText, ambiguous, matchedPositionally } = matchRowToMetadata(
      row,
      rowIdx,
      nextCriteriaMeta,
      matchedMetaIndices,
      fullCriteriaByKey,
      positionalAligned,
    );
    if (!matchedPositionally) positionalAligned = false;
    rowIdx += 1;
    if (!metaRow || ambiguous) continue;
    const rowState = ciState === 'passed' && !hasExecutionEvidence(fullText, ciSummary.passedJobs ?? []) ? 'unavailable' : ciState;
    const score = rowState === 'passed' && row.verdict === 'FAIL' && allowsSupplementalEvaluation(fullText)
      ? contextPasses.get(`${row.issue}:${metaRow.hash}`) : undefined;
    const nextVerdict = score ? 'PASS' : resolveCriterionVerdict({ criterionText: fullText, baseVerdict: row.verdict, ciState: rowState });
    if (nextVerdict === 'PENDING') deferred += 1;
    if (nextVerdict === row.verdict || nextVerdict === 'UNVERIFIED') continue;
    if (nextVerdict === 'PASS' && computeCriterionHash(row.issue, fullText) !== metaRow.hash) continue;

    const passing = nextVerdict === 'PASS';
    const pending = nextVerdict === 'PENDING';
    const evidence = score ? 'Independent evaluation with supplemental LOC or PR body evidence'
      : pending ? formatPendingEvidence(ciSummary)
      : passing ? `CI completed: ${counts.passed} passed, 0 failed, 0 pending`
      : `CI ${rowState}; criterion not verified`;
    const confidence = score ?? (passing ? 1 : 0);
    const percent = pending ? '—' : Math.round(confidence * 100) + '%';
    lines[i] = `| #${row.issue} | ${row.criterion} | **${nextVerdict}** | ${percent} | ${evidence} |`;
    metaRow.verdict = pending ? 'UNVERIFIED' : nextVerdict;
    metaRow.confidence = confidence;
    if (pending) pendingCount += 1;
    changed = true;
  }

  if (!changed) {
    return { changed: false, body: raw, pendingCount: 0, reason: ciState === 'pending' ? 'no-pending-ci-criteria' : `ci-${ciState}` };
  }

  const ciLine = formatCiObservedLine(ciSummary);
  const ciLineIdx = lines.findIndex((l) => l.startsWith('- **CI checks observed:**'));
  if (ciLineIdx >= 0) {
    lines[ciLineIdx] = ciLine;
  } else {
    const lifecycleIdx = lines.findIndex((l) => l.trim() === '### Lifecycle checks');
    if (lifecycleIdx >= 0) {
      let insertAt = lifecycleIdx + 1;
      while (insertAt < lines.length && lines[insertAt].startsWith('- ')) {
        insertAt += 1;
      }
      lines.splice(insertAt, 0, ciLine);
    }
  }

  // Upsert a single pending-CI callout before the footer enforcement line.
  const pendingCallout = `${PENDING_CI_NOTE_PREFIX} ${deferred} CI/test-execution criterion row(s) are marked \`PENDING\` while CI checks are in progress and will be re-evaluated automatically once \`CI\` completes.`;
  const existingCalloutIdx = lines.findIndex((l) => l.startsWith(PENDING_CI_NOTE_PREFIX));
  if (deferred === 0) {
    if (existingCalloutIdx >= 0) lines.splice(existingCalloutIdx, 1);
  } else if (existingCalloutIdx >= 0) {
    lines[existingCalloutIdx] = pendingCallout;
  } else {
    const enforcementIdx = lines.findIndex((l) => l.startsWith('_Enforcement:'));
    if (enforcementIdx >= 0) {
      lines.splice(enforcementIdx, 0, pendingCallout, '');
    } else {
      lines.push('', pendingCallout);
    }
  }

  const nextMetaComment = serializeGateMetadata({ ...meta, criteria: nextCriteriaMeta });
  const nextBody = `${lines.join('\n')}\n${nextMetaComment}`;
  if (nextBody.length > MAX_COMMENT_CHARS) {
    return { changed: false, body: raw, pendingCount: 0, reason: 'comment-size-limit' };
  }
  return { changed: true, body: nextBody, pendingCount, reason: pendingCount ? 'marked-pending' : 'reconciled' };
}

/**
 * Bound decoded bytes even for compressed or chunked blob and compare responses.
 * @param {Response} response
 * @param {number} maxBytes
 */
export async function readBoundedContext(response, maxBytes) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error('GitHub evidence response exceeds byte limit');
    }
    chunks.push(value);
  }
}

/**
 * Performs an authenticated GitHub REST API request with timeout and no redirects.
 * @param {string} token
 * @param {string} apiPath
 * @param {{ method?: string, body?: unknown, apiBase?: string, fetchImpl?: typeof fetch, timeoutMs?: number, maxBytes?: number }} [options]
 * @returns {Promise<{ ok: boolean, status: number, data: unknown }>}
 */
async function ghApiRequest(
  token,
  apiPath,
  { method = 'GET', body = undefined, apiBase = GITHUB_API_BASE, fetchImpl = fetch, timeoutMs = 15_000, maxBytes = 0 } = {},
) {
  const base = normalizeApiBase(apiBase);
  if (!base) throw new Error('Invalid GitHub API base URL');
  const url = `${base}${apiPath}`;
  const res = await fetchImpl(url, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let data = null;
  if (res.status !== 204) {
    const text = maxBytes ? await readBoundedContext(res, maxBytes) : await res.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { message: text.slice(0, 200) };
      }
    }
  }
  return { ok: res.ok, status: res.status, data };
}

/**
 * Fetches paginated check-runs, commit status, and monitored `CI` workflow runs for `headSha`.
 * Any missing read scope (403/404) or truncated check-run pagination marks evidence incomplete so
 * failures are never masked as `PENDING`.
 *
 * @param {{
 *   token: string,
 *   repo: string,
 *   headSha: string,
 *   selfRunId?: number | null,
 *   monitoredWorkflow?: string,
 *   apiBase?: string,
 *   fetchImpl?: typeof fetch,
 * }} params
 * @returns {Promise<CiSummary>}
 */
export async function fetchCommitCiStatus({
  token,
  repo,
  headSha,
  selfRunId = null,
  monitoredWorkflow = MONITORED_CI_WORKFLOW,
  apiBase = GITHUB_API_BASE,
  fetchImpl = fetch,
}) {
  /** @type {unknown[]} */
  const checkRuns = [];
  let checkRunsAvailable = false;
  let incomplete = false;
  const maxPages = 5;

  for (let page = 1; page <= maxPages; page++) {
    const res = await ghApiRequest(
      token,
      `/repos/${repo}/commits/${headSha}/check-runs?filter=latest&per_page=100&page=${page}`,
      { apiBase, fetchImpl },
    );
    if (!res.ok) {
      if (res.status === 403 || res.status === 404) {
        incomplete = true;
        break;
      }
      throw new Error(`check-runs API failed (${res.status})`);
    }
    checkRunsAvailable = true;
    const payload = /** @type {{ check_runs?: unknown[], total_count?: unknown } | null} */ (res.data);
    const batch = Array.isArray(payload?.check_runs) ? payload.check_runs : [];
    checkRuns.push(...batch);
    const totalCount = Number(payload?.total_count ?? 0);
    if (!Array.isArray(payload?.check_runs) || !Number.isSafeInteger(payload?.total_count) ||
        (batch.length < 100 && totalCount !== checkRuns.length)) incomplete = true;
    if (batch.length < 100 || (totalCount > 0 && checkRuns.length >= totalCount)) {
      break;
    }
    if (page === maxPages) {
      incomplete = true;
    }
  }

  let commitStatus = null;
  let statusAvailable = false;
  const statusRes = await ghApiRequest(token, `/repos/${repo}/commits/${headSha}/status?per_page=100`, {
    apiBase,
    fetchImpl,
  });
  if (statusRes.ok && statusRes.data && typeof statusRes.data === 'object') {
    const status = /** @type {{ statuses?: unknown[], total_count?: number }} */ (statusRes.data);
    statusAvailable = Array.isArray(status.statuses) &&
      (status.total_count === undefined ? status.statuses.length < 100 : status.total_count === status.statuses.length);
    commitStatus = /** @type {{ state?: unknown, statuses?: unknown[] }} */ (statusRes.data);
  } else if (statusRes.status !== 403 && statusRes.status !== 404) {
    throw new Error(`commit status API failed (${statusRes.status})`);
  }

  /** @type {unknown[] | null} */
  let monitoredWorkflowRuns = null;
  if (monitoredWorkflow) {
    const wfRes = await ghApiRequest(
      token,
      `/repos/${repo}/actions/workflows/${encodeURIComponent(monitoredWorkflow)}/runs?head_sha=${headSha}&event=pull_request&per_page=20`,
      { apiBase, fetchImpl },
    );
    if (wfRes.ok && wfRes.data && typeof wfRes.data === 'object') {
      const wfPayload = /** @type {{ workflow_runs?: unknown[], total_count?: number }} */ (wfRes.data);
      monitoredWorkflowRuns = Array.isArray(wfPayload.workflow_runs) ? wfPayload.workflow_runs : [];
      if (!Array.isArray(wfPayload.workflow_runs) || (wfPayload.total_count ?? 0) > monitoredWorkflowRuns.length) incomplete = true;
    } else if (wfRes.status === 403 || wfRes.status === 404) {
      incomplete = true;
    } else {
      throw new Error(`workflow runs API failed (${wfRes.status})`);
    }
  }

  return summarizeCiStatus(checkRuns, commitStatus, {
    available: checkRunsAvailable,
    statusAvailable,
    incomplete,
    selfRunId,
    monitoredWorkflowRuns,
  });
}

/**
 * Fetches the live PR, finds its latest authentic `<!-- hm-ac-gate -->` comment for `headSha`,
 * checks the monitored workflow and live commit checks before updating CI-dependent rows.
 *
 * @param {{
 *   token: string,
 *   repo: string,
 *   prNumber: number,
 *   expectedHeadSha?: string,
 *   key?: string,
 *   evaluate?: typeof evaluateWithContext,
 *   selfRunId?: number | null,
 *   apiBase?: string,
 *   fetchImpl?: typeof fetch,
 * }} params
 * @returns {Promise<{ updated: boolean, reason: string, pendingCount: number, commentId?: number, ciSummary?: CiSummary }>}
 */
export async function reconcilePrPendingCi({
  token,
  repo,
  prNumber,
  expectedHeadSha = '',
  key = '',
  evaluate = evaluateWithContext,
  selfRunId = null,
  apiBase = GITHUB_API_BASE,
  fetchImpl = fetch,
}) {
  if (!token || !isValidRepo(repo) || parsePositiveInt(prNumber) === null) {
    throw new Error('Missing or invalid required parameters: token, repo, prNumber');
  }
  const cleanExpectedSha = expectedHeadSha ? String(expectedHeadSha).trim().toLowerCase() : '';
  if (cleanExpectedSha && !isValidSha(cleanExpectedSha)) {
    throw new Error('Invalid expectedHeadSha');
  }

  const prRes = await ghApiRequest(token, `/repos/${repo}/pulls/${prNumber}`, { apiBase, fetchImpl });
  if (!prRes.ok || !prRes.data || typeof prRes.data !== 'object') {
    throw new Error(`Failed to fetch PR #${prNumber} (${prRes.status})`);
  }
  const pr = /** @type {{ state?: unknown, head?: { sha?: unknown }, base?: { sha?: string }, body?: string, changed_files?: number }} */ (prRes.data);
  if (String(pr.state ?? '').toLowerCase() !== 'open') {
    return { updated: false, reason: 'pr-not-open', pendingCount: 0 };
  }
  const headSha = String(pr.head?.sha ?? '').trim().toLowerCase();
  if (!isValidSha(headSha)) {
    return { updated: false, reason: 'invalid-head-sha', pendingCount: 0 };
  }
  if (cleanExpectedSha && headSha !== cleanExpectedSha) {
    return { updated: false, reason: 'head-sha-moved', pendingCount: 0 };
  }

  // Locate the latest authentic bot `<!-- hm-ac-gate -->` comment matching this PR and head SHA.
  /** @type {{ id: number, body: string, meta: GateMetadata } | null} */
  let gateComment = null;
  for (let page = 1; page <= 10; page++) {
    const res = await ghApiRequest(token, `/repos/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`, {
      apiBase,
      fetchImpl,
    });
    if (!res.ok) throw new Error(`Failed to list PR #${prNumber} comments (${res.status})`);
    const batch = Array.isArray(res.data) ? res.data : [];
    for (const item of batch) {
      if (!isAuthenticBotGateComment(item)) continue;
      const obj = /** @type {{ id?: unknown, body?: unknown }} */ (item);
      const commentId = parsePositiveInt(obj.id);
      const body = String(obj.body ?? '');
      const meta = parseGateMetadata(body);
      if (commentId !== null && meta && meta.prNumber === prNumber && meta.headSha === headSha) {
        gateComment = { id: commentId, body, meta };
      }
    }
    if (batch.length < 100) break;
  }

  if (!gateComment) {
    return { updated: false, reason: 'no-gate-comment', pendingCount: 0 };
  }

  // When running inside a specific workflow run (`selfRunId`), never rewrite a comment already
  // published by a different/newer gate run (for example a completed CI refresh).
  if (pr.base?.sha && pr.base.sha !== gateComment.meta.baseSha) {
    return { updated: false, reason: 'stale-pr-state', pendingCount: 0 };
  }
  const expectedRunId = parsePositiveInt(selfRunId);
  if (expectedRunId !== null && gateComment.meta.runId > 0 && gateComment.meta.runId !== expectedRunId) {
    return { updated: false, reason: 'stale-gate-run', pendingCount: 0 };
  }

  const ciSummary = await fetchCommitCiStatus({ token, repo, headSha, selfRunId, apiBase, fetchImpl });

  // Best-effort: fetch full linked issue bodies so >160-char criteria truncated in the table match cleanly.
  /** @type {Map<string, string>} */
  const fullCriteriaByKey = new Map();
  const uniqueIssues = [...new Set(gateComment.meta.criteria.map((c) => c.issue))].slice(0, 10);
  for (const issueNum of uniqueIssues) {
    try {
      const issRes = await ghApiRequest(token, `/repos/${repo}/issues/${issueNum}`, { apiBase, fetchImpl });
      if (issRes.ok && issRes.data && typeof issRes.data === 'object') {
        const iss = /** @type {{ body?: unknown, pull_request?: unknown }} */ (issRes.data);
        if (!iss.pull_request) {
          for (const [k, v] of extractCriteriaByHash(issueNum, iss.body)) {
            fullCriteriaByKey.set(k, v);
          }
        }
      }
    } catch {
      // Best-effort; fall back to visible table criterion text.
    }
  }

  const contextPasses = new Map();
  if (ciSummary.state === 'passed' && pr.base?.sha === gateComment.meta.baseSha && pr.changed_files) {
    const criteria = gateComment.meta.criteria.flatMap(({ issue, hash, verdict }) => {
      const text = fullCriteriaByKey.get(`${issue}:${hash}`);
      if (!text || verdict !== 'FAIL' || !allowsSupplementalEvaluation(text)) return [];
      return [{ issue, text }];
    });
    try {
      const results = await evaluate({
        criteria, body: pr.body ?? '', changedFiles: pr.changed_files, baseSha: pr.base.sha, headSha, token, key,
        get: async suffix => {
          const maxBytes = suffix.startsWith('/git/blobs/') ? 1_600_000 : 8 * 1024 * 1024;
          const res = await ghApiRequest(token, `/repos/${repo}${suffix}`, { apiBase, fetchImpl, maxBytes });
          return res.ok ? res.data : null;
        },
      });
      for (const result of results) {
        if (result.verdict === 'PASS' && Number.isFinite(result.confidence) && result.confidence > 0 && result.confidence <= 1) {
          contextPasses.set(`${result.issue}:${result.hash}`, result.confidence);
        }
      }
    } catch {
      // Extra context is optional. Keep the shared verdict on API or evaluator failure.
    }
  }
  const options = { fullCriteriaByKey, contextPasses };
  const reconciled = reconcilePendingCiComment(gateComment.body, ciSummary, options);
  if (!reconciled.changed) {
    return { updated: false, reason: reconciled.reason, pendingCount: 0, ciSummary };
  }

  // Re-verify live PR state, live comment revision, and live CI status immediately before patching
  // so a concurrent push or CI-completion refresh can never be overwritten with stale PENDING rows.
  const livePrRes = await ghApiRequest(token, `/repos/${repo}/pulls/${prNumber}`, { apiBase, fetchImpl });
  if (!livePrRes.ok || !livePrRes.data || typeof livePrRes.data !== 'object') {
    throw new Error(`Failed to re-verify PR #${prNumber} before patch (${livePrRes.status})`);
  }
  const livePr = /** @type {typeof pr} */ (livePrRes.data);
  const liveHeadSha = String(livePr.head?.sha ?? '').trim().toLowerCase();
  if (String(livePr.state ?? '').toLowerCase() !== 'open' || liveHeadSha !== headSha ||
      livePr.body !== pr.body || livePr.base?.sha !== pr.base?.sha) {
    return { updated: false, reason: 'stale-pr-state', pendingCount: 0, ciSummary };
  }

  const liveCommentRes = await ghApiRequest(token, `/repos/${repo}/issues/comments/${gateComment.id}`, {
    apiBase,
    fetchImpl,
  });
  if (!liveCommentRes.ok || !liveCommentRes.data || typeof liveCommentRes.data !== 'object') {
    throw new Error(`Failed to re-verify gate comment #${gateComment.id} before patch (${liveCommentRes.status})`);
  }
  const liveCommentObj = /** @type {{ user?: { login?: unknown }, body?: unknown }} */ (liveCommentRes.data);
  const liveCommentBody = String(liveCommentObj.body ?? '');
  const liveCommentMeta = parseGateMetadata(liveCommentBody);
  if (
    !isAuthenticBotGateComment(liveCommentObj) ||
    !liveCommentMeta ||
    liveCommentBody !== gateComment.body ||
    liveCommentMeta.runId !== gateComment.meta.runId ||
    liveCommentMeta.runAttempt !== gateComment.meta.runAttempt
  ) {
    return { updated: false, reason: 'comment-changed', pendingCount: 0, ciSummary };
  }

  const liveCiSummary = await fetchCommitCiStatus({ token, repo, headSha, selfRunId, apiBase, fetchImpl });
  if (liveCiSummary.state !== ciSummary.state) {
    return { updated: false, reason: `ci-${liveCiSummary.state}`, pendingCount: 0, ciSummary: liveCiSummary };
  }

  const final = reconcilePendingCiComment(gateComment.body, liveCiSummary, options);
  if (!final.changed) return { updated: false, reason: final.reason, pendingCount: 0, ciSummary: liveCiSummary };
  const patchRes = await ghApiRequest(token, `/repos/${repo}/issues/comments/${gateComment.id}`, {
    method: 'PATCH',
    body: { body: final.body },
    apiBase,
    fetchImpl,
  });
  if (!patchRes.ok) {
    throw new Error(`Failed to patch PR #${prNumber} gate comment (${patchRes.status})`);
  }

  return {
    updated: true,
    reason: final.reason,
    pendingCount: final.pendingCount,
    commentId: gateComment.id,
    ciSummary: liveCiSummary,
  };
}

/**
 * Waits for any in-flight `pull_request` runs of `pr-ac-gate.yml` on `headSha` to complete before
 * `pr-ac-gate-refresh` starts on `workflow_run`, preventing an earlier `pull_request` evaluation
 * from overwriting the final post-CI verdict (and preventing `pr-ac-gate-reusable.yml`'s internal
 * concurrency from cancelling an active required `pull_request` gate run).
 * Stops immediately with `shouldRefresh: false` if the PR closes or its head SHA advances.
 *
 * @param {{
 *   token: string,
 *   repo: string,
 *   prNumber: number,
 *   headSha: string,
 *   workflowFile?: string,
 *   maxWaitMs?: number,
 *   pollIntervalMs?: number,
 *   apiBase?: string,
 *   fetchImpl?: typeof fetch,
 *   sleepImpl?: (ms: number) => Promise<void>,
 *   nowImpl?: () => number,
 * }} params
 * @returns {Promise<{ shouldRefresh: boolean, reason: string, waitedMs: number, activeRunIds: number[] }>}
 */
export async function waitForActivePrGateRuns({
  token,
  repo,
  prNumber,
  headSha,
  workflowFile = PR_AC_GATE_WORKFLOW,
  maxWaitMs = DEFAULT_PR_GATE_WAIT_MAX_MS,
  pollIntervalMs = DEFAULT_PR_GATE_POLL_INTERVAL_MS,
  apiBase = GITHUB_API_BASE,
  fetchImpl = fetch,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nowImpl = () => Date.now(),
}) {
  if (!token || !isValidRepo(repo) || parsePositiveInt(prNumber) === null || !isValidSha(headSha)) {
    throw new Error('Missing or invalid required parameters: token, repo, prNumber, headSha');
  }
  const normalizedSha = String(headSha).trim().toLowerCase();
  const boundedMaxWait = Math.max(0, Math.min(300_000, Number(maxWaitMs) || 0));
  const boundedPoll = Math.max(1, Math.min(30_000, Number(pollIntervalMs) || DEFAULT_PR_GATE_POLL_INTERVAL_MS));
  const startedAt = nowImpl();
  const deadline = startedAt + boundedMaxWait;

  while (true) {
    const prRes = await ghApiRequest(token, `/repos/${repo}/pulls/${prNumber}`, { apiBase, fetchImpl });
    if (!prRes.ok || !prRes.data || typeof prRes.data !== 'object') {
      throw new Error(`Failed to fetch PR #${prNumber} (${prRes.status})`);
    }
    const pr = /** @type {{ state?: unknown, head?: { sha?: unknown } }} */ (prRes.data);
    if (String(pr.state ?? '').toLowerCase() !== 'open') {
      return { shouldRefresh: false, reason: 'pr-not-open', waitedMs: Math.max(0, nowImpl() - startedAt), activeRunIds: [] };
    }
    const liveHeadSha = String(pr.head?.sha ?? '').trim().toLowerCase();
    if (liveHeadSha && liveHeadSha !== normalizedSha) {
      return { shouldRefresh: false, reason: 'head-sha-moved', waitedMs: Math.max(0, nowImpl() - startedAt), activeRunIds: [] };
    }

    const runsRes = await ghApiRequest(
      token,
      `/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?head_sha=${normalizedSha}&event=pull_request&per_page=20`,
      { apiBase, fetchImpl },
    );
    if (!runsRes.ok || !runsRes.data || typeof runsRes.data !== 'object') {
      throw new Error(`Failed to list ${workflowFile} runs (${runsRes.status})`);
    }
    const payload = /** @type {{ workflow_runs?: unknown[] }} */ (runsRes.data);
    const runs = Array.isArray(payload.workflow_runs) ? payload.workflow_runs : [];
    /** @type {number[]} */
    const activeRunIds = [];
    for (const item of runs) {
      if (!item || typeof item !== 'object') continue;
      const run = /** @type {{ id?: unknown, status?: unknown }} */ (item);
      const status = String(run.status ?? '').trim().toLowerCase();
      if (status !== 'completed') {
        const id = parsePositiveInt(run.id);
        activeRunIds.push(id ?? 0);
      }
    }

    const elapsed = Math.max(0, nowImpl() - startedAt);
    if (activeRunIds.length === 0) {
      return { shouldRefresh: true, reason: 'settled', waitedMs: elapsed, activeRunIds: [] };
    }

    const remaining = deadline - nowImpl();
    if (remaining <= 0) {
      return { shouldRefresh: true, reason: 'wait-timeout', waitedMs: elapsed, activeRunIds };
    }
    await sleepImpl(Math.min(boundedPoll, remaining));
  }
}

/**
 * CLI entrypoint for `.github/workflows/pr-ac-gate.yml` (`reconcile-pending-ci` and
 * `wait-for-active-pr-gate`). Fail-open on transient GitHub API errors so advisory helpers
 * never block PRs.
 * @param {{ env?: Record<string, string | undefined>, fetchImpl?: typeof fetch, log?: (msg: string) => void, warn?: (msg: string) => void, sleepImpl?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<{ ok: boolean, updated: boolean, shouldRefresh?: boolean, reason: string, pendingCount: number }>}
 */
export async function runCli({
  env = process.env,
  fetchImpl = fetch,
  log = console.log,
  warn = console.warn,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const mode = String(env.MODE || 'reconcile').trim().toLowerCase();
  const token = String(env.GITHUB_TOKEN || env.GH_TOKEN || '').trim();
  const repo = String(env.REPO || env.GITHUB_REPOSITORY || '').trim();
  const prNumber = parsePositiveInt(env.PR_NUMBER);
  const expectedHeadSha = String(env.HEAD_SHA || '').trim();
  const selfRunId = parsePositiveInt(env.GITHUB_RUN_ID);
  const apiBase = normalizeApiBase(env.GITHUB_API_URL || GITHUB_API_BASE);

  const writeRefreshOutput = (/** @type {boolean} */ shouldRefresh) => {
    const outputPath = String(env.GITHUB_OUTPUT || '').trim();
    if (!outputPath) return;
    fs.appendFileSync(outputPath, `should_refresh=${shouldRefresh ? 'true' : 'false'}\n`, 'utf8');
  };

  if (mode === 'wait-pr-gate') {
    if (!token || !isValidRepo(repo) || prNumber === null || !isValidSha(expectedHeadSha) || !apiBase) {
      warn('[pr-ac-gate-pending] Missing or invalid wait-pr-gate env vars; defaulting should_refresh=true.');
      writeRefreshOutput(true);
      return { ok: false, updated: false, shouldRefresh: true, reason: 'invalid-env', pendingCount: 0 };
    }
    try {
      const waitRes = await waitForActivePrGateRuns({
        token,
        repo,
        prNumber,
        headSha: expectedHeadSha,
        apiBase,
        fetchImpl,
        sleepImpl,
      });
      writeRefreshOutput(waitRes.shouldRefresh);
      log(
        `[pr-ac-gate-pending] PR #${prNumber} wait-pr-gate: shouldRefresh=${waitRes.shouldRefresh}, reason=${waitRes.reason}, waitedMs=${waitRes.waitedMs}`,
      );
      return { ok: true, updated: false, shouldRefresh: waitRes.shouldRefresh, reason: waitRes.reason, pendingCount: 0 };
    } catch (err) {
      const msg = redactTokens(err instanceof Error ? err.message : String(err), [token]);
      warn(`[pr-ac-gate-pending] wait-pr-gate failed open (should_refresh=true): ${msg}`);
      writeRefreshOutput(true);
      return { ok: false, updated: false, shouldRefresh: true, reason: 'error', pendingCount: 0 };
    }
  }

  if (!token || !isValidRepo(repo) || prNumber === null || !apiBase) {
    warn('[pr-ac-gate-pending] Missing or invalid required environment variables (GITHUB_TOKEN, REPO, PR_NUMBER, GITHUB_API_URL); skipping.');
    return { ok: false, updated: false, reason: 'invalid-env', pendingCount: 0 };
  }

  try {
    const result = await reconcilePrPendingCi({
      key: env.TYPESAFE_API_KEY,
      token,
      repo,
      prNumber,
      expectedHeadSha,
      selfRunId,
      apiBase,
      fetchImpl,
    });
    log(
      `[pr-ac-gate-pending] PR #${prNumber}: updated=${result.updated}, pendingCount=${result.pendingCount}, reason=${result.reason}`,
    );
    return { ok: true, updated: result.updated, reason: result.reason, pendingCount: result.pendingCount };
  } catch (err) {
    const msg = redactTokens(err instanceof Error ? err.message : String(err), [token]);
    warn(`[pr-ac-gate-pending] Advisory reconciliation skipped due to error: ${msg}`);
    return { ok: false, updated: false, reason: 'error', pendingCount: 0 };
  }
}

const isDirectRun = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  runCli().catch((err) => {
    console.warn(`[pr-ac-gate-pending] Unexpected error: ${err instanceof Error ? err.message : String(err)}`);
  });
}

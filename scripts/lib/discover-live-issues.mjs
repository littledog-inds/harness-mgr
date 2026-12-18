// Deduplicated GitHub bug & improvement issue tracking for Discovery Live Install QA (#1185).
//
// Groups failures by cross-OS `family` hash and platform-specific `fingerprint` hash, embedding
// HTML comment markers in every issue/comment. Reuses `redactForIssue` and `runGh` from
// `scripts/lib/bug-filer.mjs` so all GitHub calls run via `execFile` with `shell: false` and stdin
// bodies, and every free-text field is stripped of tokens, paths, usernames, and hostnames.

import fs from 'node:fs';
import path from 'node:path';

import { readRegularFileNoFollowSafe } from '../../src/fs-safe.js';
import { DEFAULT_ASSIGNEE, DEFAULT_REPO, redactForIssue, runGh } from './bug-filer.mjs';
import { FAILURE_CLASSES, buildFailureFingerprint } from './discover-live-core.mjs';

export const MARK_DISCOVER_FAMILY = 'hm-discover-qa-family';
export const MARK_DISCOVER_PRINT = 'hm-discover-qa-fingerprint';
export const DEFAULT_MAX_ISSUES = 5;
export const HARD_MAX_ISSUES = 10;
export const MAX_COMMENTS = 15;
const MAX_REPORT_BYTES = 8 * 1024 * 1024;
const MAX_REPORT_FILES = 500;
const MAX_WALK_DEPTH = 6;
const MAX_DETAIL_CHARS = 1200;
const REPO_RE = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;

export { DEFAULT_ASSIGNEE, DEFAULT_REPO };

/**
 * Whether an issue body/comments text already contains `family` marker.
 * @param {string | null | undefined} text
 * @param {string} family
 */
export const hasDiscoverFamily = (text, family) =>
  String(text || '').includes(`<!-- ${MARK_DISCOVER_FAMILY}: ${family} -->`);

/**
 * Whether an issue body/comments text already contains `fingerprint` marker.
 * @param {string | null | undefined} text
 * @param {string} fp
 */
export const hasDiscoverFingerprint = (text, fp) =>
  String(text || '').includes(`<!-- ${MARK_DISCOVER_PRINT}: ${fp} -->`);

/**
 * Normalize a raw failure record, computing deterministic `family` and `fingerprint` hashes if absent.
 *
 * @param {any} raw
 */
export function normalizeDiscoverFailure(raw) {
  const itemId = String(raw?.itemId || raw?.id || 'unknown').trim();
  const itemName = String(raw?.itemName || raw?.name || itemId).trim();
  const category = String(raw?.category || 'harnesses').trim().toLowerCase();
  const platform = String(raw?.platform || raw?.os || process.platform).trim();
  const osLabel = String(raw?.os || platform).trim();
  const installMethod = String(raw?.installMethod || 'manual').trim();
  const failureClass =
    typeof raw?.failureClass === 'string' && Object.hasOwn(FAILURE_CLASSES, raw.failureClass)
      ? raw.failureClass
      : 'broken_install_command';
  const meta = FAILURE_CLASSES[failureClass];
  const issueType = raw?.issueType === 'feature' || raw?.issueType === 'bug' ? raw.issueType : meta.issueType;
  const labels =
    Array.isArray(raw?.labels) && raw.labels.length > 0
      ? [...new Set(raw.labels.map((l) => String(l).trim()).filter(Boolean))]
      : [...meta.labels];
  const detail = String(raw?.detail || raw?.summary || '').trim();
  const summary = String(raw?.summary || detail.split(/\r?\n/)[0] || failureClass).trim().slice(0, 240);
  const reproCommand = String(
    raw?.reproCommand || `node scripts/discover-live-install-qa.mjs --category ${category} --only ${itemId}`
  ).trim();
  const fp =
    raw?.family && raw?.fingerprint
      ? { family: String(raw.family), fingerprint: String(raw.fingerprint) }
      : buildFailureFingerprint({ itemId, category, failureClass, installMethod, detail: detail || summary, platform });

  return {
    itemId,
    itemName,
    category,
    platform,
    os: osLabel,
    nodeVersion: String(raw?.nodeVersion || process.version),
    hmVersion: String(raw?.hmVersion || 'unknown'),
    executionMode: String(raw?.executionMode || 'live-install'),
    nonHeadlessReason: raw?.nonHeadlessReason ? String(raw.nonHeadlessReason) : null,
    installMethod,
    failureClass,
    issueType,
    labels,
    summary,
    detail,
    reproCommand,
    family: fp.family,
    fingerprint: fp.fingerprint,
  };
}

/**
 * Collapse duplicate failures by exact `(family, fingerprint)` while preserving first-seen order.
 *
 * @param {any[]} failures
 */
export function dedupeDiscoverFailures(failures) {
  /** @type {Map<string, ReturnType<typeof normalizeDiscoverFailure>>} */
  const seen = new Map();
  for (const raw of failures || []) {
    const f = normalizeDiscoverFailure(raw);
    const key = `${f.family}:${f.fingerprint}`;
    if (!seen.has(key)) seen.set(key, f);
  }
  return [...seen.values()];
}

/**
 * Group deduped failures by `family` so cross-OS occurrences of the same root failure are handled
 * together as one issue instead of creating duplicate issues across platforms.
 *
 * @param {ReturnType<typeof normalizeDiscoverFailure>[]} failures
 * @returns {Array<{ family: string, primary: ReturnType<typeof normalizeDiscoverFailure>, occurrences: ReturnType<typeof normalizeDiscoverFailure>[] }>}
 */
export function groupFailuresByFamily(failures) {
  /** @type {Map<string, ReturnType<typeof normalizeDiscoverFailure>[]>} */
  const byFamily = new Map();
  for (const f of dedupeDiscoverFailures(failures)) {
    const list = byFamily.get(f.family);
    if (list) list.push(f);
    else byFamily.set(f.family, [f]);
  }
  return [...byFamily.entries()].map(([family, occurrences]) => ({
    family,
    primary: occurrences[0],
    occurrences,
  }));
}

/**
 * Build a redacted GitHub issue title + body (or platform follow-up comment when `comment: true`).
 *
 * @param {ReturnType<typeof normalizeDiscoverFailure>[]} occurrences
 * @param {{
 *   comment?: boolean,
 *   secrets?: string[],
 *   identity?: { home?: string, user?: string, host?: string },
 * }} [opts]
 * @returns {{ title: string, body: string, labels: string[] }}
 */
export function buildDiscoverIssuePayload(occurrences, { comment = false, secrets = [], identity = {} } = {}) {
  const list = Array.isArray(occurrences) && occurrences.length > 0 ? occurrences : [];
  const primary = list[0];
  const r = (t, max) => redactForIssue(t, { ...identity, secrets, max });
  const clean = (t, max = 80) => r(t, max).replace(/[\r\n`]/g, ' ').replace(/\s+/g, ' ').trim();
  const platforms = [...new Set(list.map((o) => clean(o.platform, 32)))];
  const fingerprints = [...new Set(list.map((o) => o.fingerprint))];
  const prefix = primary.issueType === 'feature' ? 'feat(discover)' : 'fix(discover)';
  const upgrade = primary.executionMode === 'live-upgrade';
  const suite = upgrade ? 'Upgrade' : 'Install';
  const title = `${prefix}: ${clean(primary.itemId, 48)} fails live ${suite.toLowerCase()} QA (${clean(primary.failureClass, 32)})`.slice(
    0,
    140
  );

  const lines = [
    comment
      ? `Observed the same Discovery Live ${suite} QA failure on **${platforms.join(', ')}**.`
      : `The automated Discovery Live ${suite} QA harness (#${upgrade ? 1227 : 1185}) detected a **${primary.issueType === 'feature' ? 'missing capability / improvement' : 'broken install or detection bug'}** for \`${clean(primary.itemId, 60)}\`.`,
    '',
    `- Item: \`${clean(primary.itemId, 60)}\` (${clean(primary.itemName, 60)}, category: \`${clean(primary.category, 24)}\`)`,
    `- Failure class: \`${clean(primary.failureClass, 40)}\` (\`type: ${primary.issueType}\`)`,
    `- Platform(s): ${platforms.map((p) => `\`${p}\``).join(', ')} (Node ${clean(primary.nodeVersion, 24)}, hm ${clean(primary.hmVersion, 24)})`,
    `- Execution mode: \`${clean(primary.executionMode, 32)}\`${primary.nonHeadlessReason ? ` (\`${clean(primary.nonHeadlessReason, 32)}\`)` : ''}`,
    `- Install method: \`${clean(primary.installMethod, 120)}\``,
    '',
    'Reproduce:',
    '',
    '```sh',
    clean(primary.reproCommand, 200),
    '```',
    '',
    'Error snippet (redacted):',
    '',
    '```text',
    ...(upgrade ? list : [primary]).map((o) => r(o.detail || o.summary, MAX_DETAIL_CHARS).replace(/```/g, "'''")),
    '```',
    '',
    `<!-- ${MARK_DISCOVER_FAMILY}: ${primary.family} -->`,
    ...fingerprints.map((fp) => `<!-- ${MARK_DISCOVER_PRINT}: ${fp} -->`),
  ];

  return {
    title,
    body: lines.join('\n'),
    labels: [...primary.labels],
  };
}

/**
 * Decide which issues to create, comment on, or skip based on currently open GitHub issues.
 *
 * @param {any[]} rawFailures
 * @param {Map<string, { number: number, text: string }>} openIssues
 * @param {{ maxIssues?: number, maxComments?: number }} [opts]
 * @returns {{
 *   create: Array<{ family: string, occurrences: ReturnType<typeof normalizeDiscoverFailure>[] }>,
 *   comment: Array<{ number: number, family: string, occurrences: ReturnType<typeof normalizeDiscoverFailure>[] }>,
 *   skip: Array<{ family: string, fingerprint: string, itemId: string, reason: string, number: number | null }>,
 * }}
 */
export function planDiscoverIssueFiling(
  rawFailures,
  openIssues,
  { maxIssues = DEFAULT_MAX_ISSUES, maxComments = MAX_COMMENTS } = {}
) {
  const cap = Math.max(0, Math.min(HARD_MAX_ISSUES, Math.trunc(Number(maxIssues) || 0)));
  const commentCap = Math.max(0, Math.trunc(Number(maxComments) || 0));
  const groups = groupFailuresByFamily(rawFailures);
  /** @type {{ create: any[], comment: any[], skip: any[] }} */
  const plan = { create: [], comment: [], skip: [] };

  for (const group of groups) {
    const existing = openIssues.get(group.family);
    if (existing) {
      const unseen = group.occurrences.filter((o) => !hasDiscoverFingerprint(existing.text, o.fingerprint));
      const seen = group.occurrences.filter((o) => hasDiscoverFingerprint(existing.text, o.fingerprint));
      for (const s of seen) {
        plan.skip.push({
          family: group.family,
          fingerprint: s.fingerprint,
          itemId: s.itemId,
          reason: 'already-reported',
          number: existing.number,
        });
      }
      if (unseen.length > 0) {
        if (plan.comment.length >= commentCap) {
          for (const u of unseen) {
            plan.skip.push({
              family: group.family,
              fingerprint: u.fingerprint,
              itemId: u.itemId,
              reason: 'comment-cap',
              number: existing.number,
            });
          }
        } else {
          plan.comment.push({ number: existing.number, family: group.family, occurrences: unseen });
          existing.text += `\n${unseen.map((u) => `<!-- ${MARK_DISCOVER_PRINT}: ${u.fingerprint} -->`).join('\n')}`;
        }
      }
      continue;
    }

    if (plan.create.length >= cap) {
      for (const o of group.occurrences) {
        plan.skip.push({
          family: group.family,
          fingerprint: o.fingerprint,
          itemId: o.itemId,
          reason: 'issue-cap',
          number: null,
        });
      }
      continue;
    }

    plan.create.push({ family: group.family, occurrences: group.occurrences });
  }

  return plan;
}

/**
 * Find open GitHub issues matching any `family` marker (verifying exact marker presence in issue
 * body/comments so fuzzy search never causes false matches).
 *
 * @param {string[]} families
 * @param {{ repo: string, gh?: typeof runGh }} opts
 * @returns {Promise<Map<string, { number: number, text: string }>>}
 */
export async function findOpenDiscoverIssues(families, { repo, gh = runGh }) {
  /** @type {Map<string, { number: number, text: string }>} */
  const out = new Map();
  for (const family of new Set(families)) {
    const res = await gh([
      'issue',
      'list',
      '--repo',
      repo,
      '--state',
      'open',
      '--search',
      `"${MARK_DISCOVER_FAMILY}: ${family}"`,
      '--json',
      'number',
      '--limit',
      '10',
    ]);
    if (res.code !== 0) throw new Error(`gh issue list failed (exit ${res.code})`);
    let hits;
    try {
      hits = JSON.parse(res.stdout);
    } catch {
      throw new Error('gh issue list returned invalid JSON');
    }
    if (!Array.isArray(hits) || hits.some((h) => !Number.isInteger(h?.number) || h.number < 1)) {
      throw new Error('gh issue list returned an invalid issue list');
    }
    for (const hit of hits) {
      const view = await gh(['issue', 'view', String(hit.number), '--repo', repo, '--json', 'body,comments']);
      if (view.code !== 0) throw new Error(`gh issue view ${hit.number} failed (exit ${view.code})`);
      let data;
      try {
        data = JSON.parse(view.stdout);
      } catch {
        throw new Error(`gh issue view ${hit.number} returned invalid JSON`);
      }
      const text = [
        data?.body || '',
        ...(Array.isArray(data?.comments) ? data.comments.map((c) => c?.body || '') : []),
      ].join('\n');
      if (hasDiscoverFamily(text, family)) {
        out.set(family, { number: hit.number, text });
        break;
      }
    }
  }
  return out;
}

/**
 * Recursively collect failures from JSON report files inside `dirPath` without following symlinks.
 *
 * @param {string} dirPath
 * @returns {{ reports: any[], failures: any[], skippedFiles: Array<{ file: string, reason: string }> }}
 */
export function loadReportsFromDir(dirPath) {
  const absRoot = path.resolve(dirPath);
  /** @type {any[]} */
  const reports = [];
  /** @type {any[]} */
  const failures = [];
  /** @type {Array<{ file: string, reason: string }>} */
  const skippedFiles = [];
  let filesVisited = 0;

  /**
   * @param {string} curDir
   * @param {number} depth
   */
  const walk = (curDir, depth) => {
    if (depth > MAX_WALK_DEPTH || filesVisited >= MAX_REPORT_FILES) return;
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      skippedFiles.push({ file: path.basename(curDir), reason: 'unreadable_dir' });
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (filesVisited >= MAX_REPORT_FILES) break;
      if (ent.isSymbolicLink()) {
        if (ent.name.endsWith('.json')) {
          skippedFiles.push({ file: ent.name, reason: 'symlink_skipped' });
        }
        continue;
      }
      const full = path.join(curDir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith('.json')) {
        filesVisited += 1;
        const readRes = readRegularFileNoFollowSafe(full, {
          maxBytes: MAX_REPORT_BYTES,
          skipTruncated: true,
        });
        if (readRes.status !== 'ok') {
          skippedFiles.push({ file: ent.name, reason: readRes.status });
          continue;
        }
        if (readRes.truncated) {
          skippedFiles.push({ file: ent.name, reason: 'too_large' });
          continue;
        }
        let parsed;
        try {
          parsed = JSON.parse(readRes.raw);
        } catch {
          skippedFiles.push({ file: ent.name, reason: 'invalid_json' });
          continue;
        }
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.failures) && parsed.schemaVersion === 1) {
          reports.push(parsed);
          failures.push(...parsed.failures);
        }
      }
    }
  };

  let st;
  try {
    st = fs.lstatSync(absRoot);
  } catch {
    return { reports, failures, skippedFiles: [{ file: path.basename(absRoot), reason: 'missing' }] };
  }
  if (st.isSymbolicLink()) {
    return { reports, failures, skippedFiles: [{ file: path.basename(absRoot), reason: 'symlink_skipped' }] };
  }
  if (st.isDirectory()) {
    walk(absRoot, 0);
  } else if (st.isFile()) {
    const readRes = readRegularFileNoFollowSafe(absRoot, { maxBytes: MAX_REPORT_BYTES, skipTruncated: true });
    if (readRes.status === 'ok' && !readRes.truncated) {
      try {
        const parsed = JSON.parse(readRes.raw);
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.failures)) {
          reports.push(parsed);
          failures.push(...parsed.failures);
        }
      } catch {
        skippedFiles.push({ file: path.basename(absRoot), reason: 'invalid_json' });
      }
    }
  }
  return { reports, failures, skippedFiles };
}

/**
 * File (or plan in `dryRun` mode) deduplicated GitHub bug/improvement issues for QA failures.
 *
 * @param {any[]} failures
 * @param {{
 *   repo?: string,
 *   dryRun?: boolean,
 *   maxIssues?: number,
 *   maxComments?: number,
 *   assignee?: string | null,
 *   milestone?: string | null,
 *   secrets?: string[],
 *   identity?: { home?: string, user?: string, host?: string },
 *   gh?: typeof runGh,
 *   log?: (line: string) => void,
 * }} [opts]
 */
export async function fileDiscoverIssues(
  failures,
  {
    repo = DEFAULT_REPO,
    dryRun = false,
    maxIssues = DEFAULT_MAX_ISSUES,
    maxComments = MAX_COMMENTS,
    assignee = DEFAULT_ASSIGNEE,
    milestone = null,
    secrets = [],
    identity = {},
    gh = runGh,
    log = () => {},
  } = {}
) {
  if (!REPO_RE.test(repo)) {
    throw new Error('--repo must be <owner>/<name>');
  }
  const normalized = dedupeDiscoverFailures(failures);
  const families = [...new Set(normalized.map((f) => f.family))];
  const openIssues = dryRun ? new Map() : await findOpenDiscoverIssues(families, { repo, gh });
  const plan = planDiscoverIssueFiling(normalized, openIssues, { maxIssues, maxComments });

  /** @type {{
   *   dryRun: boolean,
   *   repo: string,
   *   created: Array<{ family: string, itemId: string, issueType: string, labels: string[], url: string }>,
   *   commented: Array<{ family: string, number: number, platforms: string[] }>,
   *   failed: Array<{ family: string, fingerprint: string, itemId: string, reason: string, number: number | null }>,
   *   skipped: Array<{ family: string, fingerprint: string, itemId: string, reason: string, number: number | null }>,
   *   payloads: Array<{ action: 'create' | 'comment', family: string, number?: number, title?: string, labels?: string[], body: string }>,
   * }} */
  const report = {
    dryRun: Boolean(dryRun),
    repo,
    created: [],
    commented: [],
    failed: [],
    skipped: [...plan.skip],
    payloads: [],
  };

  for (const group of plan.create) {
    const payload = buildDiscoverIssuePayload(group.occurrences, { comment: false, secrets, identity });
    if (dryRun) {
      report.payloads.push({
        action: 'create',
        family: group.family,
        title: payload.title,
        labels: payload.labels,
        body: payload.body,
      });
      continue;
    }
    const args = [
      'issue',
      'create',
      '--repo',
      repo,
      '--title',
      payload.title,
      '--body-file',
      '-',
      ...payload.labels.flatMap((l) => ['--label', l]),
    ];
    if (assignee) args.push('--assignee', assignee);
    if (milestone) args.push('--milestone', milestone);
    const res = await gh(args, { input: payload.body });
    if (res.code !== 0) {
      log(`gh issue create failed (exit ${res.code}) for ${group.family}`);
      report.failed.push({
        family: group.family,
        fingerprint: group.occurrences[0].fingerprint,
        itemId: group.occurrences[0].itemId,
        reason: 'create-failed',
        number: null,
      });
      continue;
    }
    const url = (/https:\/\/github\.com\/\S+\/issues\/\d+/.exec(res.stdout) || [''])[0];
    report.created.push({
      family: group.family,
      itemId: group.occurrences[0].itemId,
      issueType: group.occurrences[0].issueType,
      labels: payload.labels,
      url,
    });
    log(`filed ${url || 'issue'} for ${group.occurrences[0].itemId} (${group.family})`);
  }

  for (const item of plan.comment) {
    const payload = buildDiscoverIssuePayload(item.occurrences, { comment: true, secrets, identity });
    if (dryRun) {
      report.payloads.push({
        action: 'comment',
        family: item.family,
        number: item.number,
        body: payload.body,
      });
      continue;
    }
    const res = await gh(['issue', 'comment', String(item.number), '--repo', repo, '--body-file', '-'], {
      input: payload.body,
    });
    if (res.code !== 0) {
      log(`gh issue comment failed (exit ${res.code}) for #${item.number}`);
      report.failed.push({
        family: item.family,
        fingerprint: item.occurrences[0].fingerprint,
        itemId: item.occurrences[0].itemId,
        reason: 'comment-failed',
        number: item.number,
      });
      continue;
    }
    report.commented.push({
      family: item.family,
      number: item.number,
      platforms: [...new Set(item.occurrences.map((o) => o.platform))],
    });
    log(`commented on #${item.number} for ${item.occurrences[0].itemId} (${item.family})`);
  }

  return report;
}

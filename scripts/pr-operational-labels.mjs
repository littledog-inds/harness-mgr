// This workflow owns only these two labels. A null decision preserves the live label.
const BLOCKED = 'status: blocked';
const REBASE = 'pr: needs-rebase';

export function labelDiff(pr, checksBlocked) {
  const state = pr.mergeable_state;
  let blocked = null;
  if (pr.draft) blocked = false;
  else if (state === 'blocked' || checksBlocked === true) blocked = true;
  // UNSTABLE means mergeable with non-passing checks (which may be optional).
  else if (['clean', 'has_hooks', 'unstable'].includes(state) && checksBlocked === false) blocked = false;

  const rebase = state === 'dirty' || pr.mergeable === false ? true : pr.mergeable === true ? false : null;
  const current = new Set(pr.labels.map(({ name }) => name));
  return [[BLOCKED, blocked], [REBASE, rebase]]
    .filter(([name, wanted]) => wanted !== null && current.has(name) !== wanted)
    .map(([name, add]) => ({ name, add }));
}

const alertLevels = ['note', 'warning', 'error'];
const securityLevels = ['low', 'medium', 'high', 'critical'];
const alertMinimum = { all: 'note', errors_and_warnings: 'warning', errors: 'error' };
const securityMinimum = { all: 'low', medium_or_higher: 'medium', high_or_higher: 'high', critical: 'critical' };

function meetsThreshold(levels, value, minimum) {
  return levels.includes(minimum) && levels.indexOf(value) >= levels.indexOf(minimum);
}

function blocksScan(rule, tool) {
  return rule.security_severity_level
    ? meetsThreshold(securityLevels, rule.security_severity_level, securityMinimum[tool.security_alerts_threshold])
    : meetsThreshold(alertLevels, rule.severity, alertMinimum[tool.alerts_threshold]);
}

const repoPath = '/repos/{owner}/{repo}';
const pulls = `GET ${repoPath}/pulls`;

async function* targetNumbers(github, { repo, eventName, payload }) {
  if (eventName === 'pull_request' || eventName === 'pull_request_target') {
    yield payload.pull_request.number;
    return;
  }
  if (eventName === 'workflow_run') {
    const run = payload.workflow_run;
    if (run.pull_requests?.length) {
      for (const pr of run.pull_requests) yield pr.number;
    } else {
      // Fork runs can omit pull_requests. The commit lookup also works after a branch rename.
      const route = `GET ${repoPath}/commits/{commit_sha}/pulls`;
      for await (const { data } of github.paginate.iterator(route, { ...repo, commit_sha: run.head_sha, per_page: 100 })) {
        for (const pr of data) if (pr.state === 'open' && pr.base.ref === 'main') yield pr.number;
      }
    }
    return;
  }
  // Bound each push. The six-hour and manual sweeps visit every page, in creation order.
  for await (const { data } of github.paginate.iterator(pulls, {
    ...repo, state: 'open', base: 'main', sort: 'created', direction: 'asc', per_page: 100,
  })) {
    for (const pr of data) yield pr.number;
    if (eventName === 'push') return;
  }
}

async function scanningBlocks(github, repo, number, tools) {
  for (const tool of tools) {
    if (tool.alerts_threshold === 'none' && tool.security_alerts_threshold === 'none') continue;
    const options = { ...repo, pr: number, state: 'open', tool_name: tool.tool, per_page: 100 };
    for await (const { data } of github.paginate.iterator(`GET ${repoPath}/code-scanning/alerts`, options)) {
      if (data.some(({ rule }) => blocksScan(rule, tool))) return true;
    }
  }
  return false;
}

// A conflict or a failing optional check can mask a required failure in the aggregate state.
async function requiredCheckBlocks(github, repo, pr) {
  const query = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        headRefOid
        statusCheckRollup { contexts(first: 100, after: $cursor) {
          nodes {
            ... on CheckRun { isRequired(pullRequestNumber: $number) status conclusion }
            ... on StatusContext { isRequired(pullRequestNumber: $number) state }
          }
          pageInfo { hasNextPage endCursor }
        } }
      }
    }
  }`;
  let cursor = null;
  do {
    const { repository } = await github.graphql(query, { ...repo, number: pr.number, cursor });
    const current = repository.pullRequest;
    if (current.headRefOid !== pr.head.sha) throw new Error('PR head changed');
    const contexts = current.statusCheckRollup?.contexts;
    if (!contexts) return false;
    if (contexts.nodes.some((check) => check.isRequired && (check.state
      ? check.state !== 'SUCCESS'
      : check.status !== 'COMPLETED' || !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(check.conclusion)))) return true;
    cursor = contexts.pageInfo.hasNextPage ? contexts.pageInfo.endCursor : null;
  } while (cursor);
  return false;
}

export async function syncLabels(github, context, warn) {
  const { repo } = context;
  let scanningTools;
  try {
    for await (const number of targetNumbers(github, context)) {
      if (!Number.isSafeInteger(number) || number <= 0) continue;
      try {
        const { data: pr } = await github.request(`${pulls}/{pull_number}`, { ...repo, pull_number: number });
        if (pr.state !== 'open' || pr.base.ref !== 'main') continue;
        let checksBlocked = null;
        if (!pr.draft && pr.mergeable_state !== 'blocked') {
          try {
            // Use the active base rules, including inherited rules, rather than hard-coded severities.
            scanningTools ??= (await github.paginate(`GET ${repoPath}/rules/branches/main`, { ...repo, per_page: 100 }))
              .filter(({ type }) => type === 'code_scanning')
              .flatMap(({ parameters }) => parameters.code_scanning_tools);
            checksBlocked = await scanningBlocks(github, repo, number, scanningTools) ||
              (!['clean', 'has_hooks'].includes(pr.mergeable_state) && await requiredCheckBlocks(github, repo, pr));
          } catch {
            warn(`PR #${number}: check state unavailable; deferring the blocked label.`);
          }
        }
        for (const { name, add } of labelDiff(pr, checksBlocked)) {
          const issue = { ...repo, issue_number: number };
          if (add) await github.rest.issues.addLabels({ ...issue, labels: [name] });
          else await github.rest.issues.removeLabel({ ...issue, name });
        }
      } catch {
        warn(`PR #${number}: label sync incomplete; the next sweep will retry.`);
      }
    }
  } catch {
    warn('PR list unavailable; the next sweep will retry.');
  }
}

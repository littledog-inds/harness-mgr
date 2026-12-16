// Deduplicated tracking issue for the upstream drift monitor (#724).
// One open issue created by the workflow bot carries the marker; later runs update it in place.
export const ISSUE_MARKER = '<!-- upstream-drift-monitor -->';
export const ISSUE_TITLE = 'chore(catalog): live upstream drift breaks catalog entries';
export const ISSUE_LABELS = ['type: chore', 'priority: P2', 'area: ecosystem'];
const BOT_LOGIN = 'github-actions[bot]';
const STATE_RE = /<!-- upstream-drift-state: (\[[^\n]*?\]) -->/;
const MAX_ROWS = 100;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_PAGES = 20;

/** @param {{kind:string, subject:string}} f */
export const findingKey = (f) => `${f.kind}|${f.subject}`;

/** Escape text for a markdown table cell. */
const cell = (s) => String(s).replace(/[\r\n]+/g, ' ').replace(/[|`<>\\]/g, (c) => `\\${c}`).slice(0, 200);

/** @param {string} body @returns {string[]} */
export function readState(body) {
  try {
    const v = JSON.parse(STATE_RE.exec(body || '')?.[1] ?? '[]');
    return Array.isArray(v) ? v.filter((k) => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Merge this run with the previous issue state. A previous finding survives only while the check
 * that could confirm its recovery was inconclusive (rate limit, timeout), so a flaky API never closes the issue.
 * @returns {{ findings: any[], carried: string[] }}
 */
export function mergeWithPrevious(findings, inconclusive, previousKeys) {
  const have = new Set(findings.map(findingKey));
  const unsureKeys = new Set();
  const unsureSubjects = new Set();
  for (const i of inconclusive) {
    if (Array.isArray(i.kinds)) {
      for (const kind of i.kinds) unsureKeys.add(`${kind}|${i.subject}`);
    } else {
      unsureSubjects.add(i.subject);
    }
  }
  const carried = [...new Set(previousKeys.filter((k) => {
    if (have.has(k)) return false;
    if (unsureKeys.has(k)) return true;
    return unsureSubjects.has(k.slice(k.indexOf('|') + 1));
  }))];
  return { findings, carried };
}

/** Render the issue body. Only catalog ids, slugs and fixed phrases appear; no tokens or paths. */
export function formatIssueBody({ findings, carried, inconclusive, checked }) {
  const rows = findings.slice(0, MAX_ROWS).map((f) =>
    `| \`${cell(f.kind)}\` | ${cell(f.subject)} | ${cell(f.ids.join(', '))} | ${cell(f.detail)} |`);
  const keys = [...new Set([...findings.map(findingKey), ...carried])];
  return [
    ISSUE_MARKER,
    `<!-- upstream-drift-state: ${JSON.stringify(keys)} -->`,
    'Live upstream sources no longer match the catalog. Fix the catalog entry or document an exemption in `scripts/lib/upstream-drift.mjs`.',
    '',
    `Checked ${checked} upstream sources.`,
    '',
    ...(rows.length ? ['| Check | Source | Catalog ids | Detail |', '| --- | --- | --- | --- |', ...rows] : []),
    ...(findings.length > MAX_ROWS ? ['', `${findings.length - MAX_ROWS} more finding(s) not shown. Run \`node scripts/qa-upstream-drift.mjs\` locally.`] : []),
    ...(carried.length ? ['', `Not re-checked this run (rate limit or outage), still listed from the last run: ${carried.length}.`] : []),
    ...(inconclusive.length ? ['', `Inconclusive this run (not drift): ${inconclusive.length} source(s) hit a rate limit, timeout, or server error.`] : []),
    '',
    'The nightly `upstream-drift.yml` workflow updates this issue and closes it when no drift remains.',
  ].join('\n');
}

/**
 * Create, update, or close the tracking issue. `fetchImpl` and `env` are injectable for tests.
 * @returns {Promise<{ action: 'created'|'updated'|'closed'|'none', number?: number }>}
 */
export async function syncIssue({ result, env = process.env, fetchImpl = fetch, log = () => {} }) {
  const token = env.GITHUB_TOKEN;
  const repo = env.GITHUB_REPOSITORY;
  if (!token || !repo) throw new Error('GITHUB_TOKEN and GITHUB_REPOSITORY are required to sync the issue');
  const apiUrl = env.GITHUB_API_URL || 'https://api.github.com';
  const origin = new URL(apiUrl).origin;
  const api = `${apiUrl}/repos/${repo}`;

  async function call(url, { method = 'GET', body } = {}) {
    const target = new URL(url);
    if (target.origin !== origin) throw new Error(`Refusing to send the token to another origin: ${target.origin}`);
    const res = await fetchImpl(target.href, {
      method,
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'user-agent': 'hm-upstream-drift-monitor', 'x-github-api-version': '2022-11-28' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`${method} ${target.pathname} failed: HTTP ${res.status}`);
    return { data: await res.json(), next: /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') || '')?.[1] };
  }
  const send = async (url, options) => (await call(url, options)).data;

  // Only bot-created issues count: anyone can paste the marker into an issue.
  const open = [];
  let next = `${api}/issues?state=open&creator=${encodeURIComponent(BOT_LOGIN)}&per_page=100`;
  for (let page = 0; next; page++) {
    if (page >= MAX_PAGES) throw new Error(`Issue list exceeded ${MAX_PAGES} pages`);
    const res = await call(next);
    open.push(...res.data);
    next = res.next;
  }
  const tracking = open
    .filter((i) => !i.pull_request && i.user?.login === BOT_LOGIN && i.body?.includes(ISSUE_MARKER))
    .sort((a, b) => a.number - b.number)[0];
  const { findings, carried } = mergeWithPrevious(result.findings, result.inconclusive, readState(tracking?.body));

  if (findings.length + carried.length > 0) {
    const body = formatIssueBody({ findings, carried, inconclusive: result.inconclusive, checked: result.checked });
    if (tracking) {
      if (tracking.body !== body) await send(`${api}/issues/${tracking.number}`, { method: 'PATCH', body: { body } });
      log(`[upstream-drift] Updated issue #${tracking.number}`);
      return { action: 'updated', number: tracking.number };
    }
    const created = await send(`${api}/issues`, { method: 'POST', body: { title: ISSUE_TITLE, body, labels: ISSUE_LABELS, assignees: ['ariel-ookla-ride'] } });
    log(`[upstream-drift] Created issue #${created.number}`);
    return { action: 'created', number: created.number };
  }
  if (!tracking) return { action: 'none' };
  await send(`${api}/issues/${tracking.number}/comments`, { method: 'POST', body: { body: 'Closing: every checked upstream source matches the catalog again.' } });
  await send(`${api}/issues/${tracking.number}`, { method: 'PATCH', body: { state: 'closed', state_reason: 'completed' } });
  log(`[upstream-drift] Closed issue #${tracking.number}`);
  return { action: 'closed', number: tracking.number };
}

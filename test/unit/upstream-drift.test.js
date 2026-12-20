import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectTargets, createHttp, runChecks, hasSkill, isParseableVersion } from '../../scripts/lib/upstream-drift.mjs';
import { ISSUE_MARKER, formatIssueBody, mergeWithPrevious, readState, syncIssue } from '../../scripts/lib/upstream-drift-issue.mjs';
import { main, parseArgs } from '../../scripts/qa-upstream-drift.mjs';
import { HARNESS_CATALOG, getHarnessById } from '../../src/catalog.js';
import { DESKTOP_CATALOG } from '../../src/desktop.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const json = (body, { status = 200, headers = {} } = {}) => new Response(JSON.stringify(body), { status, headers });
const noSleep = async () => {};

/** Fake upstream: routes maps "host/path" (no query) to a body, [status, body], or a function. */
function fakeUpstream(routes) {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const u = new URL(input);
    calls.push({ url: u.href, auth: init.headers?.authorization });
    const hit = routes[`${u.host}${decodeURIComponent(u.pathname)}`];
    if (hit === undefined) return json({}, { status: 404 });
    const v = typeof hit === 'function' ? hit(u) : hit;
    if (v instanceof Response) return v;
    return Array.isArray(v) ? json(v[1], { status: v[0] }) : json(v);
  };
  return { fetchImpl, calls };
}
const http = (routes, extra = {}) => {
  const f = fakeUpstream(routes);
  return { ...f, http: createHttp({ fetchImpl: f.fetchImpl, delayMs: 0, sleepFn: noSleep, ...extra }) };
};
const registry = (over = {}) => ({ apps: [], utilities: [], mcps: [], skills: [], lsps: [], harnesses: [], ...over });

test('collectTargets dedupes sources and marks which versions are expected', () => {
  const targets = collectTargets({
    registry: registry({
      utilities: [{ id: 'u1', npmPkg: 'pkg-a', githubRepo: 'o/a' }, { id: 'u2', githubRepo: 'o/b' }],
      mcps: [{ id: 'm1', npmPkg: 'pkg-a', githubRepo: 'o/c' }],
      skills: [{ id: 's1', skillRepo: 'o/s', skillSelector: 'one' }, { id: 's2', skillRepo: 'O/S', skillSelector: 'two' }],
    }),
    harnesses: [{ id: 'h1', latestSource: { type: 'npm', pkg: 'pkg-a' }, githubRepo: 'o/a' }, { id: 'h2', latestSource: { type: 'none' }, githubRepo: null, npmPackages: [] }],
  });
  const by = (k, s) => targets.find((t) => t.kind === k && t.subject.toLowerCase() === s);
  assert.deepEqual(by('npm', 'pkg-a').ids, ['h1', 'u1', 'm1']);
  assert.equal(by('npm', 'pkg-a').expectVersion, true);
  assert.equal(by('github-release', 'o/b').expectVersion, true, 'github-only utility resolves from releases');
  assert.ok(by('github-repo', 'o/a'), 'repo of an npm-versioned utility is still checked for moves');
  assert.equal(by('github-repo', 'o/c').expectVersion, false);
  assert.deepEqual(by('skill-repo', 'o/s').selectors, ['one', 'two']);
  assert.equal(targets.filter((t) => t.kind === 'skill-repo').length, 1);
});

test('exempt ids do not expect a version; latestSource none is exempt', () => {
  const targets = collectTargets({
    registry: registry({ utilities: [{ id: 'u1', npmPkg: 'pkg-x' }] }),
    harnesses: [{ id: 'h2', latestSource: { type: 'none' }, githubRepo: null }],
    exemptions: { u1: 'private feed' },
  });
  assert.equal(targets.find((t) => t.subject === 'pkg-x').expectVersion, false);
  assert.equal(targets.length, 1);
});

test('#1316: the catalog checks Zoekt without a release and accepts tmux patch tags', async () => {
  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'registry.json'), 'utf8'));
  const targets = collectTargets({ registry: reg, harnesses: [] })
    .filter((t) => t.ids.includes('util-zoekt') || t.ids.includes('util-tmux'));
  const { http: h, calls } = http({
    'api.github.com/repos/sourcegraph/zoekt': { full_name: 'sourcegraph/zoekt' },
    'api.github.com/repos/tmux/tmux': { full_name: 'tmux/tmux' },
    'api.github.com/repos/tmux/tmux/releases/latest': { tag_name: '3.8a' },
  });
  const res = await runChecks({ targets, http: h, nodeDist: false });
  assert.deepEqual(res.findings, []);
  assert.deepEqual(res.inconclusive, []);
  assert.deepEqual(calls.map(({ url }) => new URL(url).pathname).sort(), [
    '/repos/sourcegraph/zoekt',
    '/repos/tmux/tmux',
    '/repos/tmux/tmux/releases/latest',
  ]);
});

test('#1316: Zoekt still reports repository drift and other repos still reject letter suffixes', async () => {
  const targets = collectTargets({
    registry: registry({ utilities: [
      { id: 'util-zoekt', githubRepo: 'sourcegraph/zoekt' },
      { id: 'other', githubRepo: 'other/tmux' },
    ] }),
    harnesses: [],
  });
  const { http: h } = http({
    'api.github.com/repos/sourcegraph/zoekt': { archived: true },
    'api.github.com/repos/other/tmux': { full_name: 'other/tmux' },
    'api.github.com/repos/other/tmux/releases/latest': { tag_name: '3.8a' },
  });
  const res = await runChecks({ targets, http: h, nodeDist: false });
  assert.deepEqual(res.findings.map((f) => `${f.kind}:${f.subject}`).sort(), [
    'github-archived:sourcegraph/zoekt',
    'version-unparseable:other/tmux',
  ]);
});

test('#1316: tmux still requires a release with a valid version', async () => {
  const targets = collectTargets({
    registry: registry({ utilities: [{ id: 'util-tmux', githubRepo: 'tmux/tmux' }] }),
    harnesses: [],
  });
  for (const [tag, expected] of [
    ['3.9', []], ['3.10b', []], ['3.8ab', ['version-unparseable']],
    ['nightly', ['version-unparseable']], [null, ['github-no-release']],
  ]) {
    const { http: h } = http({
      'api.github.com/repos/tmux/tmux': { full_name: 'tmux/tmux' },
      'api.github.com/repos/tmux/tmux/releases/latest': tag === null ? [404, {}] : { tag_name: tag },
    });
    const res = await runChecks({ targets, http: h, nodeDist: false });
    assert.deepEqual(res.inconclusive, []);
    assert.deepEqual(res.findings.map((f) => f.kind), expected, String(tag));
  }
});

test('isParseableVersion accepts semver-ish and rejects junk', () => {
  for (const v of ['1.2.3', 'v2.0', '10.1.0-beta.1', '1.2.3+build', '1.2.3-rc.1+build.5']) assert.ok(isParseableVersion(v), v);
  for (const v of ['', 'latest', null, undefined, 42, 'x.y.z']) assert.ok(!isParseableVersion(v), String(v));
});

test('healthy npm, pypi, github and skill sources produce no findings', async () => {
  const { http: h } = http({
    'registry.npmjs.org/@scope/pkg/latest': { version: '1.2.3' },
    'pypi.org/pypi/pp/json': { info: { version: '0.4.1' } },
    'api.github.com/repos/o/r': { full_name: 'o/r', default_branch: 'main' },
    'api.github.com/repos/o/r/releases/latest': { tag_name: 'v3.1.0' },
    'api.github.com/repos/o/skills': { full_name: 'o/skills', default_branch: 'main' },
    'api.github.com/repos/o/skills/git/trees/main': { tree: [{ type: 'blob', path: 'skills/one/SKILL.md' }] },
  });
  const targets = [
    { kind: 'npm', subject: '@scope/pkg', ids: ['a'], expectVersion: true, selectors: [] },
    { kind: 'pypi', subject: 'pp', ids: ['b'], expectVersion: true, selectors: [] },
    { kind: 'github-release', subject: 'o/r', ids: ['c'], expectVersion: true, selectors: [] },
    { kind: 'skill-repo', subject: 'o/skills', ids: ['d'], expectVersion: false, selectors: ['one'] },
  ];
  const res = await runChecks({ targets, http: h, nodeDist: false });
  assert.deepEqual(res.findings, []);
  assert.deepEqual(res.inconclusive, []);
});

test('drift: missing npm, moved/missing/archived repo, bad version, missing selector, broken node index', async () => {
  const { http: h } = http({
    'registry.npmjs.org/gone/latest': [404, {}],
    'registry.npmjs.org/nover/latest': { version: 'nightly' },
    'api.github.com/repos/o/old': { full_name: 'new/name', default_branch: 'main' },
    'api.github.com/repos/o/dead': [404, {}],
    'api.github.com/repos/o/arch': { full_name: 'o/arch', archived: true },
    'api.github.com/repos/o/norel': { full_name: 'o/norel' },
    'api.github.com/repos/o/norel/releases/latest': [404, {}],
    'api.github.com/repos/o/sk': { full_name: 'o/sk', default_branch: 'main' },
    'api.github.com/repos/o/sk/git/trees/main': { tree: [{ type: 'blob', path: 'skills/other/SKILL.md' }, { type: 'tree', path: 'skills/one/SKILL.md' }] },
    'nodejs.org/dist/index.json': json([{ version: 'v22.0.0', lts: false }]),
  });
  const t = (kind, subject, extra = {}) => ({ kind, subject, ids: ['x'], expectVersion: true, selectors: [], ...extra });
  const res = await runChecks({
    targets: [t('npm', 'gone'), t('npm', 'nover'), t('github-repo', 'o/old'), t('github-repo', 'o/dead'), t('github-repo', 'o/arch'),
      t('github-release', 'o/norel'), t('skill-repo', 'o/sk', { selectors: ['one'] })],
    http: h,
  });
  assert.deepEqual(res.findings.map((f) => `${f.kind}:${f.subject}`).sort(), [
    'endpoint-broken:https://nodejs.org/dist/index.json',
    'github-archived:o/arch',
    'github-missing:o/dead',
    'github-moved:o/old',
    'github-no-release:o/norel',
    'npm-missing:gone',
    'skill-selector-missing:o/sk',
    'version-unparseable:nover',
  ]);
  assert.match(res.findings.find((f) => f.kind === 'github-moved').detail, /new\/name/);
});

test('a hostile full_name from upstream is not echoed into findings', async () => {
  const { http: h } = http({ 'api.github.com/repos/o/r': { full_name: 'x/y`\n| injected' } });
  const res = await runChecks({ targets: [{ kind: 'github-repo', subject: 'o/r', ids: ['a'], expectVersion: false, selectors: [] }], http: h, nodeDist: false });
  assert.match(res.findings[0].detail, /another repository/);
  assert.ok(!res.findings[0].detail.includes('injected'));
});

test('a body failure after HTTP 200 is retried then inconclusive, not unparseable', async () => {
  let n = 0;
  const fetchImpl = async () => { n++; return new Response('{"version":', { status: 200 }); };
  const h = createHttp({ fetchImpl, delayMs: 0, sleepFn: noSleep });
  const res = await runChecks({ targets: [{ kind: 'npm', subject: 'p', ids: ['a'], expectVersion: true, selectors: [] }], http: h, nodeDist: false });
  assert.deepEqual(res.findings, []);
  assert.equal(res.inconclusive.length, 1);
  assert.equal(n, 2);
});

test('exempt PyPI entries skip the version check', async () => {
  const { http: h } = http({ 'pypi.org/pypi/pp/json': { info: { version: 'weird' } } });
  const res = await runChecks({ targets: [{ kind: 'pypi', subject: 'pp', ids: ['a'], expectVersion: false, selectors: [] }], http: h, nodeDist: false });
  assert.deepEqual(res.findings, []);
});

test('selector findings name only the entries that use the missing selector; inline owner/repo@skill is parsed', async () => {
  const targets = collectTargets({
    registry: registry({ skills: [{ id: 's1', skillRepo: 'o/sk', skillSelector: 'good' }, { id: 's2', skillRepo: 'o/sk', skillSelector: 'bad' }, { id: 's3', skillRepo: 'o/sk@inl' }] }),
    harnesses: [],
  });
  assert.equal(targets.length, 1);
  assert.deepEqual(targets[0].selectors, ['good', 'bad', 'inl']);
  const { http: h } = http({
    'api.github.com/repos/o/sk': { full_name: 'o/sk', default_branch: 'main' },
    'api.github.com/repos/o/sk/git/trees/main': { tree: [{ type: 'blob', path: 'skills/good/SKILL.md' }] },
  });
  const res = await runChecks({ targets, http: h, nodeDist: false });
  assert.deepEqual(res.findings.map((f) => [f.kind, f.ids]), [['skill-selector-missing', ['s2']], ['skill-selector-missing', ['s3']]]);
});

test('selectors named like Object.prototype keys do not crash target collection', () => {
  const [t] = collectTargets({ registry: registry({ skills: [{ id: 's1', skillRepo: 'o/sk', skillSelector: 'constructor' }] }), harnesses: [] });
  assert.deepEqual(t.selectorIds.constructor, ['s1']);
});

test('malformed inline skillRepo and conflicting or blank selectors are rejected without network calls', async () => {
  const targets = collectTargets({
    registry: registry({
      skills: [
        { id: 's-ok', skillRepo: 'o/sk@good', skillSelector: 'good' },
        { id: 's-multi', skillRepo: 'o/sk@a@extra' },
        { id: 's-trail', skillRepo: 'o/sk@' },
        { id: 's-conflict', skillRepo: 'o/sk@a', skillSelector: 'b' },
        { id: 's-blank', skillRepo: 'o/sk', skillSelector: '   ' },
      ],
    }),
    harnesses: [],
  });
  const { http: h, calls } = http({
    'api.github.com/repos/o/sk': { full_name: 'o/sk', default_branch: 'main' },
    'api.github.com/repos/o/sk/git/trees/main': { tree: [{ type: 'blob', path: 'skills/good/SKILL.md' }] },
  });
  const res = await runChecks({ targets, http: h, nodeDist: false });
  assert.deepEqual(
    res.findings.map((f) => [f.kind, f.subject, f.ids]).sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1])),
    [
      ['repo-invalid-name', 'o/sk@', ['s-trail']],
      ['repo-invalid-name', 'o/sk@a@extra', ['s-multi']],
      ['skill-selector-conflict', 'o/sk', ['s-conflict']],
      ['skill-selector-invalid', 'o/sk', ['s-blank']],
    ],
  );
  assert.equal(calls.length, 2, 'only the valid sibling target hits GitHub');
});

test('invalid slugs are reported without any network call', async () => {
  const { http: h, calls } = http({});
  const res = await runChecks({
    targets: [
      { kind: 'npm', subject: '../etc', ids: ['a'], expectVersion: true, selectors: [] },
      { kind: 'github-repo', subject: 'a/b/../c', ids: ['b'], expectVersion: false, selectors: [] },
    ],
    http: h, nodeDist: false,
  });
  assert.deepEqual(res.findings.map((f) => f.kind).sort(), ['npm-invalid-name', 'repo-invalid-name']);
  assert.equal(calls.length, 0);
});

test('rate limits and outages degrade to inconclusive, never to findings', async () => {
  let github = 0;
  const { http: h, calls } = http({
    'api.github.com/repos/o/a': () => (github++, json({ message: 'API rate limit exceeded' }, { status: 403, headers: { 'x-ratelimit-remaining': '0' } })),
    'api.github.com/repos/o/b': { full_name: 'o/b' },
    'registry.npmjs.org/flaky/latest': [503, {}],
    'registry.npmjs.org/slow/latest': () => json({}, { status: 429, headers: { 'retry-after': '30' } }),
    'registry.npmjs.org/after/latest': { version: '1.0.0' },
    'nodejs.org/dist/index.json': [502, {}],
  });
  const t = (kind, subject) => ({ kind, subject, ids: ['x'], expectVersion: true, selectors: [] });
  const res = await runChecks({ targets: [t('github-repo', 'o/a'), t('github-repo', 'o/b'), t('npm', 'flaky'), t('npm', 'slow'), t('npm', 'after')], http: h });
  assert.deepEqual(res.findings, []);
  assert.deepEqual(res.inconclusive.map((i) => i.subject), ['o/a', 'o/b', 'flaky', 'slow', 'after', 'https://nodejs.org/dist/index.json']);
  assert.equal(github, 1, 'GitHub is not hit again after a rate limit');
  assert.equal(calls.filter((c) => c.url.includes('flaky')).length, 2, '5xx is retried once');
  assert.ok(!calls.some((c) => c.url.includes('/o/b')), 'blocked host is skipped');
});

test('a plain 403 without rate-limit markers is not treated as a rate limit', async () => {
  const { http: h } = http({ 'api.github.com/repos/o/a': [403, { message: 'Resource not accessible' }] });
  const res = await runChecks({ targets: [{ kind: 'github-repo', subject: 'o/a', ids: ['a'], expectVersion: false, selectors: [] }], http: h, nodeDist: false });
  assert.equal(res.findings.length, 0);
  assert.equal(res.inconclusive.length, 1);
  assert.equal(h._blocked.size, 0);
});

test('network errors and truncated trees are inconclusive', async () => {
  const fetchImpl = async (input) => {
    const u = new URL(input);
    if (u.hostname === 'registry.npmjs.org') throw Object.assign(new Error('boom'), { code: 'ECONNRESET' });
    if (u.pathname.endsWith('/o/sk')) return json({ full_name: 'o/sk', default_branch: 'main' });
    return json({ truncated: true, tree: [] });
  };
  const h = createHttp({ fetchImpl, delayMs: 0, sleepFn: noSleep });
  const res = await runChecks({
    targets: [{ kind: 'npm', subject: 'p', ids: ['a'], expectVersion: true, selectors: [] }, { kind: 'skill-repo', subject: 'o/sk', ids: ['b'], expectVersion: false, selectors: ['one'] }],
    http: h, nodeDist: false,
  });
  assert.deepEqual(res.findings, []);
  assert.match(res.inconclusive[0].reason, /ECONNRESET/);
  assert.match(res.inconclusive[1].reason, /truncated/);
});

test('requests are spaced per host and the GitHub token never leaves api.github.com', async () => {
  const waits = [];
  const f = fakeUpstream({ 'registry.npmjs.org/a/latest': { version: '1.0.0' }, 'registry.npmjs.org/b/latest': { version: '1.0.0' }, 'api.github.com/repos/o/r': { full_name: 'o/r' } });
  const h = createHttp({ fetchImpl: f.fetchImpl, delayMs: 50, githubToken: 'tok', sleepFn: async (ms) => { waits.push(ms); } });
  await h.getJson('https://registry.npmjs.org/a/latest');
  await h.getJson('https://registry.npmjs.org/b/latest');
  await h.getJson('https://api.github.com/repos/o/r');
  assert.equal(waits.length, 1, 'only the second npm call waits');
  assert.ok(waits[0] > 0 && waits[0] <= 50);
  assert.deepEqual(f.calls.map((c) => c.auth), [undefined, undefined, 'Bearer tok']);
  await assert.rejects(() => h.getJson('http://api.github.com/repos/o/r'), /non-https/);
  await assert.rejects(() => h.getJson('https://user:pw@api.github.com/repos/o/r'), /credentialed/);
});

test('hasSkill matches nested selector dirs and a root SKILL.md for a same-named repo only', () => {
  assert.ok(hasSkill(['plugins/x/skills/One/SKILL.md'], 'one', 'o/r'));
  assert.ok(hasSkill(['SKILL.md'], 'humanizer', 'blader/humanizer'));
  assert.ok(!hasSkill(['SKILL.md'], 'other', 'blader/humanizer'));
  assert.ok(!hasSkill(['skills/one/README.md', 'skills/one/SKILL.md.bak'], 'one', 'o/r'));
});

test('issue body is deduplicated state plus an escaped table', () => {
  const findings = [{ kind: 'github-moved', subject: 'o/a', ids: ['x', 'y'], detail: 'Moved to `n/m` | <b>' }];
  const body = formatIssueBody({ findings, carried: ['npm-missing|p'], inconclusive: [{ subject: 'q', reason: 'ECONNRESET-detail' }], checked: 12 });
  assert.ok(body.startsWith(ISSUE_MARKER));
  assert.deepEqual(readState(body), ['github-moved|o/a', 'npm-missing|p']);
  assert.match(body, /\| `github-moved` \| o\/a \| x, y \| Moved to \\`n\/m\\` \\\| \\<b\\> \|/);
  assert.match(body, /Checked 12 upstream sources/);
  assert.doesNotMatch(body, /ECONNRESET/, 'raw error text stays out of the public issue');
});

test('mergeWithPrevious scopes carried findings to the inconclusive check kind', async () => {
  // Shorthand subject-only inconclusive entries still carry matching subjects.
  const { carried } = mergeWithPrevious([], [{ subject: 'p', reason: 'x' }], ['npm-missing|p', 'npm-missing|q']);
  assert.deepEqual(carried, ['npm-missing|p']);
  assert.deepEqual(readState('garbage <!-- upstream-drift-state: [not json] -->'), []);

  // Repo check succeeds (not archived/moved) while releases/latest hits 503: carry release findings only.
  const relFlaky = http({
    'api.github.com/repos/o/r': { full_name: 'o/r', archived: false },
    'api.github.com/repos/o/r/releases/latest': [503, {}],
  });
  const relRes = await runChecks({ targets: [{ kind: 'github-release', subject: 'o/r', ids: ['u'], expectVersion: true, selectors: [] }], http: relFlaky.http, nodeDist: false });
  assert.deepEqual(
    mergeWithPrevious(relRes.findings, relRes.inconclusive, ['github-archived|o/r', 'github-moved|o/r', 'github-no-release|o/r', 'version-unparseable|o/r']).carried,
    ['github-no-release|o/r', 'version-unparseable|o/r'],
  );

  // Repo check itself hits 503: carry both repo and release findings.
  const repoFlaky = http({ 'api.github.com/repos/o/r': [503, {}] });
  const repoRes = await runChecks({ targets: [{ kind: 'github-release', subject: 'o/r', ids: ['u'], expectVersion: true, selectors: [] }], http: repoFlaky.http, nodeDist: false });
  assert.deepEqual(
    mergeWithPrevious(repoRes.findings, repoRes.inconclusive, ['github-archived|o/r', 'github-no-release|o/r']).carried,
    ['github-archived|o/r', 'github-no-release|o/r'],
  );

  // Skill repo check succeeds while tree is truncated: carry selector finding only, not repo findings.
  const treeFlaky = http({
    'api.github.com/repos/o/sk': { full_name: 'o/sk', default_branch: 'main' },
    'api.github.com/repos/o/sk/git/trees/main': { truncated: true, tree: [] },
  });
  const treeRes = await runChecks({ targets: [{ kind: 'skill-repo', subject: 'o/sk', ids: ['s'], expectVersion: false, selectors: ['one'] }], http: treeFlaky.http, nodeDist: false });
  assert.deepEqual(
    mergeWithPrevious(treeRes.findings, treeRes.inconclusive, ['github-moved|o/sk', 'skill-selector-missing|o/sk']).carried,
    ['skill-selector-missing|o/sk'],
  );

  // Shared package name across npm and PyPI: a PyPI outage does not carry an npm finding.
  const pypiFlaky = http({
    'registry.npmjs.org/tool/latest': { version: '1.0.0' },
    'pypi.org/pypi/tool/json': [503, {}],
  });
  const sharedRes = await runChecks({
    targets: [
      { kind: 'npm', subject: 'tool', ids: ['a'], expectVersion: true, selectors: [] },
      { kind: 'pypi', subject: 'tool', ids: ['b'], expectVersion: true, selectors: [] },
    ],
    http: pypiFlaky.http,
    nodeDist: false,
  });
  assert.deepEqual(
    mergeWithPrevious(sharedRes.findings, sharedRes.inconclusive, ['npm-missing|tool', 'pypi-missing|tool']).carried,
    ['pypi-missing|tool'],
  );
});

function fakeIssues({ open = [] } = {}) {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const u = new URL(input);
    const method = init.method || 'GET';
    calls.push({ method, path: u.pathname, body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers.authorization });
    if (method === 'GET') return json(open);
    if (method === 'POST' && u.pathname.endsWith('/issues')) return json({ number: 99 });
    return json({});
  };
  return { fetchImpl, calls };
}
const ENV = { GITHUB_TOKEN: 'tok', GITHUB_REPOSITORY: 'octo/repo', GITHUB_API_URL: 'https://api.github.test' };
const bot = (number, body, extra = {}) => ({ number, body, user: { login: 'github-actions[bot]' }, ...extra });
const drift = { findings: [{ kind: 'npm-missing', subject: 'p', ids: ['a'], detail: 'gone' }], inconclusive: [], checked: 3 };

test('syncIssue creates one labeled issue when none is open', async () => {
  const f = fakeIssues();
  const r = await syncIssue({ result: drift, env: ENV, fetchImpl: f.fetchImpl });
  assert.deepEqual(r, { action: 'created', number: 99 });
  const post = f.calls.find((c) => c.method === 'POST');
  assert.deepEqual(post.body.labels, ['type: chore', 'priority: P2', 'area: ecosystem']);
  assert.ok(post.body.body.includes(ISSUE_MARKER));
  assert.equal(post.auth, 'Bearer tok');
});

test('syncIssue updates the lowest-numbered bot issue and ignores forged markers', async () => {
  const stale = formatIssueBody({ findings: [{ kind: 'npm-missing', subject: 'old', ids: ['a'], detail: 'd' }], carried: [], inconclusive: [], checked: 1 });
  const f = fakeIssues({ open: [bot(7, stale), bot(5, stale), { number: 3, body: ISSUE_MARKER, user: { login: 'mallory' } }, bot(2, ISSUE_MARKER, { pull_request: {} })] });
  const r = await syncIssue({ result: drift, env: ENV, fetchImpl: f.fetchImpl });
  assert.deepEqual(r, { action: 'updated', number: 5 });
  assert.equal(f.calls.filter((c) => c.method === 'POST').length, 0);
  assert.equal(f.calls.find((c) => c.method === 'PATCH').path, '/repos/octo/repo/issues/5');
});

test('syncIssue follows pagination to find the tracking issue', async () => {
  const body = formatIssueBody({ findings: drift.findings, carried: [], inconclusive: [], checked: 3 });
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const u = new URL(input);
    calls.push(`${init.method || 'GET'} ${u.pathname}${u.search}`);
    if ((init.method || 'GET') !== 'GET') return json({});
    if (u.searchParams.get('page') === '2') return json([bot(40, body)]);
    return json([bot(41, 'other')], { headers: { link: '<https://api.github.test/repos/octo/repo/issues?page=2>; rel="next"' } });
  };
  const r = await syncIssue({ result: { ...drift, checked: 3 }, env: ENV, fetchImpl });
  assert.deepEqual(r, { action: 'updated', number: 40 });
  assert.ok(!calls.some((c) => c.startsWith('POST /repos/octo/repo/issues ')));
});

test('syncIssue skips the PATCH when the body is unchanged', async () => {
  const body = formatIssueBody({ findings: drift.findings, carried: [], inconclusive: [], checked: 3 });
  const f = fakeIssues({ open: [bot(5, body)] });
  await syncIssue({ result: drift, env: ENV, fetchImpl: f.fetchImpl });
  assert.equal(f.calls.filter((c) => c.method === 'PATCH').length, 0);
});

test('syncIssue closes when drift is gone, but not while a carried finding is unconfirmed', async () => {
  const body = formatIssueBody({ findings: drift.findings, carried: [], inconclusive: [], checked: 3 });
  const clean = { findings: [], inconclusive: [], checked: 3 };
  const closed = fakeIssues({ open: [bot(5, body)] });
  assert.deepEqual(await syncIssue({ result: clean, env: ENV, fetchImpl: closed.fetchImpl }), { action: 'closed', number: 5 });
  assert.ok(closed.calls.some((c) => c.method === 'PATCH' && c.body.state === 'closed'));

  const kept = fakeIssues({ open: [bot(5, body)] });
  const flaky = { findings: [], inconclusive: [{ subject: 'p', reason: 'HTTP 503' }], checked: 3 };
  assert.deepEqual(await syncIssue({ result: flaky, env: ENV, fetchImpl: kept.fetchImpl }), { action: 'updated', number: 5 });
  assert.ok(!kept.calls.some((c) => c.body?.state === 'closed'));

  const none = fakeIssues();
  assert.deepEqual(await syncIssue({ result: clean, env: ENV, fetchImpl: none.fetchImpl }), { action: 'none' });
});

test('syncIssue needs credentials', async () => {
  await assert.rejects(() => syncIssue({ result: drift, env: {}, fetchImpl: fakeIssues().fetchImpl }), /required/);
});

test('parseArgs validates flags', () => {
  assert.deepEqual(parseArgs(['--json', '--delay-ms', '5', '--no-node-dist']), { json: true, issue: false, delayMs: 5, nodeDist: false });
  for (const bad of [['--issue', '--no-node-dist'], ['--nope'], ['--delay-ms'], ['--delay-ms', '-1'], ['--delay-ms', 'x']]) assert.throws(() => parseArgs(bad));
});

test('main exits 0 when clean, 1 on drift, 2 on bad usage', async () => {
  const quiet = { out: () => {}, err: () => {} };
  const reg = registry({ mcps: [{ id: 'm', npmPkg: 'only-pkg' }] });
  const run = (routes) => {
    const f = fakeUpstream(routes);
    return main(['--no-node-dist', '--delay-ms', '0'], { ...quiet, registry: reg, harnesses: [], env: {}, fetchImpl: f.fetchImpl });
  };
  assert.equal(await run({ 'registry.npmjs.org/only-pkg/latest': { version: '1.0.0' } }), 0);
  assert.equal(await run({}), 1);
  assert.equal(await main(['--bogus'], quiet), 2);
});

test('the catalog yields targets for every latestSource, npmPkg and skill selector', () => {
  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'registry.json'), 'utf8'));
  const targets = collectTargets({ registry: reg, harnesses: [] });
  const subjects = new Set(targets.map((t) => `${t.kind}:${t.subject.toLowerCase()}`));
  for (const cat of ['utilities', 'mcps', 'lsps']) for (const e of reg[cat]) if (e.npmPkg) assert.ok(subjects.has(`npm:${e.npmPkg.toLowerCase()}`), e.id);
  for (const e of reg.skills) if (e.skillRepo) assert.ok(subjects.has(`skill-repo:${e.skillRepo.toLowerCase()}`), e.id);
  for (const e of reg.skills.filter((s) => s.skillSelector)) {
    assert.ok(targets.find((t) => t.kind === 'skill-repo' && t.subject.toLowerCase() === e.skillRepo.toLowerCase()).selectors.includes(e.skillSelector), e.id);
  }
});

test('the workflow is scheduled, non-gating, least-privilege and main-only', () => {
  const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'upstream-drift.yml'), 'utf8').replaceAll('\r\n', '\n');
  assert.match(wf, /schedule:\n\s+- cron: '/);
  assert.match(wf, /workflow_dispatch:/);
  assert.match(wf, /continue-on-error: true/);
  assert.match(wf, /permissions:\n  contents: read\n  issues: write/);
  assert.match(wf, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(wf, /persist-credentials: false/);
  assert.match(wf, /run: node scripts\/qa-upstream-drift\.mjs --issue/);
  assert.doesNotMatch(wf, /pull_request/);
});

test('package.json keeps zero runtime dependencies and exposes the script', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies, {});
  assert.equal(pkg.scripts['qa:upstream-drift'], 'node ./scripts/qa-upstream-drift.mjs');
});

test('#1080: collectTargets avoids duplicate github-repo targets when harness latestSource uses the same GitHub repo', () => {
  const targets = collectTargets({
    registry: registry(),
    harnesses: [
      { id: 'same', latestSource: { type: 'github', repo: 'Org/Repo' }, githubRepo: 'org/repo' },
      { id: 'diff', latestSource: { type: 'github', repo: 'org/releases' }, githubRepo: 'org/source' },
    ],
  });
  const sameTargets = targets.filter((t) => t.ids.includes('same'));
  assert.deepEqual(sameTargets.map((t) => [t.kind, t.subject]), [['github-release', 'Org/Repo']]);
  const diffTargets = targets.filter((t) => t.ids.includes('diff'));
  assert.deepEqual(
    diffTargets.map((t) => [t.kind, t.subject]).sort((a, b) => a[0].localeCompare(b[0])),
    [['github-release', 'org/releases'], ['github-repo', 'org/source']],
  );
});

test('#1080: catalog and registry use current canonical upstream repos after upstream moves', () => {
  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'registry.json'), 'utf8'));
  const pi = getHarnessById('pi');
  assert.equal(pi?.githubRepo, 'earendil-works/pi');
  assert.equal(pi?.homepage, 'https://github.com/earendil-works/pi');

  const goose = getHarnessById('goose');
  assert.equal(goose?.githubRepo, 'aaif-goose/goose');
  assert.deepEqual(goose?.latestSource, { type: 'github', repo: 'aaif-goose/goose' });
  assert.equal(goose?.homepage, 'https://goose-docs.ai/');
  assert.equal(
    goose?.defaultInstall?.label,
    'irm https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1 | iex',
  );
  assert.deepEqual(goose?.defaultInstall?.args, [
    '-NoProfile',
    '-Command',
    'irm https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1 | iex',
  ]);
  assert.equal(
    goose?.wslInstall,
    'curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | CONFIGURE=false bash',
  );

  const gooseDesktop = DESKTOP_CATALOG.find((a) => a.id === 'goose-desktop');
  assert.equal(gooseDesktop?.homepage, 'https://goose-docs.ai/');
  const regGooseDesktop = reg.apps.find((a) => a.id === 'app-goose-desktop');
  assert.equal(regGooseDesktop?.homepage, 'https://goose-docs.ai/');

  const expectedMcps = [
    ['mcp-supabase', 'supabase/mcp'],
    ['mcp-sentry', 'getsentry/toolkit'],
    ['mcp-firecrawl', 'firecrawl/firecrawl-mcp-server'],
  ];
  for (const [id, repo] of expectedMcps) {
    const entry = reg.mcps.find((m) => m.id === id);
    assert.ok(entry, `missing ${id}`);
    assert.equal(entry.githubRepo, repo);
    assert.equal(entry.homepage, `https://github.com/${repo}`);
  }

  const targets = collectTargets({ registry: reg, harnesses: HARNESS_CATALOG });
  const staleRepos = new Set([
    'badlogic/pi-mono',
    'block/goose',
    'supabase-community/supabase-mcp',
    'getsentry/sentry-mcp',
    'mendableai/firecrawl-mcp-server',
  ]);
  for (const t of targets) {
    assert.ok(!staleRepos.has(t.subject.toLowerCase()), `stale moved repo still targeted: ${t.subject}`);
  }
  const gooseTargets = targets.filter((t) => t.subject.toLowerCase() === 'aaif-goose/goose');
  assert.deepEqual(gooseTargets.map((t) => t.kind), ['github-release']);
});

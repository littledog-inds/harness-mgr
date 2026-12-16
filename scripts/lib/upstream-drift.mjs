// Live upstream drift checks for the catalog (#724). Pure Node built-ins, no runtime deps.
// Classification: a *finding* is definitive drift (404, moved repo, unparseable version, missing
// SKILL.md). An *inconclusive* subject hit a rate limit, timeout, or 5xx and is never reported as drift.
import { setTimeout as sleep } from 'node:timers/promises';

export const REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_DELAY_MS = 300;
const SEMVER_RE = /^v?(\d+(?:\.\d+){0,3})(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;
const SELECTOR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REGISTRY_CATEGORIES = ['apps', 'utilities', 'mcps', 'skills', 'lsps', 'harnesses'];
export const NODE_DIST_URL = 'https://nodejs.org/dist/index.json';

/**
 * Entries whose version is intentionally not resolved. Key: `<id>`, value: documented reason.
 * Entries with `latestSource.type === 'none'` are exempt without being listed here.
 * @type {Record<string, string>}
 */
export const VERSION_EXEMPTIONS = Object.freeze({});

/** @param {unknown} v */
export function isParseableVersion(v) {
  return typeof v === 'string' && SEMVER_RE.test(v.trim());
}

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const isValidRepo = (s) => REPO_RE.test(s) && !s.includes('..') && !s.endsWith('.');
const isValidSelector = (s) => SELECTOR_RE.test(s) && s.length <= 64 && !s.endsWith('.') && !s.includes('..');

/**
 * Build the deduplicated list of upstream checks for catalog entries.
 * @param {{ registry: any, harnesses: any[], exemptions?: Record<string,string> }} input
 * @returns {{ kind: string, subject: string, ids: string[], expectVersion: boolean, selectors?: string[], selectorIds?: Record<string, string[]> }[]}
 */
export function collectTargets({ registry, harnesses, exemptions = VERSION_EXEMPTIONS }) {
  /** @type {Map<string, any>} */
  const map = new Map();
  const add = (kind, subject, id, expectVersion = false, selector = null) => {
    if (!subject) return;
    const key = `${kind}:${subject.toLowerCase()}`;
    const t = map.get(key) || { kind, subject, ids: [], expectVersion: false, selectors: [], selectorIds: Object.create(null) };
    if (!t.ids.includes(id)) t.ids.push(id);
    if (expectVersion && !exemptions[id]) t.expectVersion = true;
    if (selector) {
      if (!t.selectors.includes(selector)) t.selectors.push(selector);
      const prev = Object.hasOwn(t.selectorIds, selector) ? t.selectorIds[selector] : [];
      t.selectorIds[selector] = [...new Set([...prev, id])];
    }
    map.set(key, t);
  };
  for (const h of harnesses || []) {
    const src = h?.latestSource;
    const type = src?.type;
    const ghReleaseRepo = type === 'github' ? str(src.repo) : null;
    if (type === 'npm') add('npm', str(src.pkg), h.id, true);
    else if (type === 'pypi') add('pypi', str(src.pkg), h.id, true);
    else if (ghReleaseRepo) add('github-release', ghReleaseRepo, h.id, true);
    for (const p of h?.npmPackages || []) add('npm', str(p), h.id);
    const ghRepo = str(h?.githubRepo);
    if (ghRepo && (!ghReleaseRepo || ghRepo.toLowerCase() !== ghReleaseRepo.toLowerCase())) {
      add('github-repo', ghRepo, h.id);
    }
  }
  for (const cat of REGISTRY_CATEGORIES) {
    for (const e of registry?.[cat] || []) {
      if (!e?.id) continue;
      const npm = str(e.npmPkg);
      add('npm', npm, e.id, cat === 'utilities' || cat === 'mcps' || cat === 'lsps');
      for (const p of e.npmPackages || []) add('npm', str(p), e.id);
      const repo = str(e.githubRepo);
      // Utilities with no npm package resolve their version from GitHub releases (src/utilities.js).
      if (repo && cat === 'utilities' && !npm) add('github-release', repo, e.id, true);
      else add('github-repo', repo, e.id);
      // Match the installer's skillRepo/skillSelector rules: reject extra `@`, trailing `@`, invalid explicit
      // selectors, and conflicting inline vs explicit selectors without tainting sibling entries on the repo.
      const rawSkillRepo = str(e.skillRepo);
      if (rawSkillRepo) {
        const atIdx = rawSkillRepo.indexOf('@');
        const hasExplicit = e.skillSelector !== undefined && e.skillSelector !== null;
        const explicit = str(e.skillSelector);
        if (atIdx !== -1 && (rawSkillRepo.indexOf('@', atIdx + 1) !== -1 || !str(rawSkillRepo.slice(atIdx + 1)))) {
          add('skill-repo', rawSkillRepo, e.id);
        } else {
          const skillRepo = atIdx === -1 ? rawSkillRepo : str(rawSkillRepo.slice(0, atIdx));
          const inline = atIdx === -1 ? null : str(rawSkillRepo.slice(atIdx + 1));
          if (!skillRepo) add('skill-repo', rawSkillRepo, e.id);
          else if (hasExplicit && !explicit) add('skill-selector-invalid', skillRepo, e.id);
          else if (inline && explicit && inline !== explicit) add('skill-selector-conflict', skillRepo, e.id);
          else add('skill-repo', skillRepo, e.id, false, explicit || inline);
        }
      }
    }
  }
  return [...map.values()];
}

/**
 * Rate-limited, timeout-bound HTTP client. Credentials go to api.github.com only.
 * @param {{ fetchImpl?: typeof fetch, delayMs?: number, githubToken?: string|null, sleepFn?: (ms:number)=>Promise<unknown> }} [opts]
 */
export function createHttp({ fetchImpl = fetch, delayMs = DEFAULT_DELAY_MS, githubToken = null, sleepFn = (ms) => sleep(ms) } = {}) {
  const lastByHost = new Map();
  /** @type {Map<string, number>} hosts blocked by a rate limit until this ms timestamp (Infinity = rest of run) */
  const blocked = new Map();

  /** @param {string} url @returns {Promise<{status:number, data:any, headers?:Headers, error?:string, rateLimited?:boolean}>} */
  async function getJson(url) {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password) throw new Error(`Refusing non-https or credentialed URL: ${u.origin}`);
    if (blocked.has(u.host)) return { status: 0, data: null, error: 'host rate-limited earlier in this run', rateLimited: true };
    const headers = { accept: 'application/json', 'user-agent': 'hm-upstream-drift-monitor' };
    if (u.host === 'api.github.com') {
      headers.accept = 'application/vnd.github+json';
      headers['x-github-api-version'] = '2022-11-28';
      if (githubToken) headers.authorization = `Bearer ${githubToken}`;
    }
    let lastError = 'request failed';
    for (let attempt = 0; attempt < 2; attempt++) {
      const wait = (lastByHost.get(u.host) ?? 0) + delayMs - Date.now();
      if (wait > 0) await sleepFn(wait);
      lastByHost.set(u.host, Date.now());
      try {
        const res = await fetchImpl(u.href, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: 'follow' });
        if (res.status === 429 || (res.status === 403 && (await limited(res)))) {
          blocked.set(u.host, Number.POSITIVE_INFINITY);
          return { status: res.status, data: null, headers: res.headers, error: `HTTP ${res.status} rate limit`, rateLimited: true };
        }
        if (res.status >= 500) { lastError = `HTTP ${res.status}`; continue; }
        let data = null;
        if (res.ok) data = await res.json(); // a body failure throws and is retried as a network error
        return { status: res.status, data, headers: res.headers };
      } catch (err) {
        lastError = err?.name === 'TimeoutError' ? 'timeout' : `network error: ${err?.code || err?.name || 'unknown'}`;
      }
    }
    return { status: 0, data: null, error: lastError };
  }

  async function limited(res) {
    if (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after')) return true;
    return /rate limit|abuse/i.test(await res.clone().text().catch(() => ''));
  }
  return { getJson, _blocked: blocked };
}

/** @typedef {{ kind:string, subject:string, ids:string[], detail:string }} Finding */
/** @typedef {{ subject:string, reason:string, kinds:string[] }} Inconclusive */

/**
 * Run one target. Resolves to `{ findings, inconclusive }` for that subject.
 * @returns {Promise<{ findings: Finding[], inconclusive: { reason: string, kinds: string[] }|null }>}
 */
async function checkTarget(t, http, tree) {
  const out = { findings: [], inconclusive: null };
  const fail = (kind, detail) => out.findings.push({ kind, subject: t.subject, ids: t.ids, detail });
  const unsure = (r, kinds) => { out.inconclusive = { reason: r.error || `HTTP ${r.status}`, kinds }; return out; };
  const encodeRepo = (repo) => repo.split('/').map(encodeURIComponent).join('/');

  if (t.kind === 'skill-selector-conflict') { fail('skill-selector-conflict', 'Inline and explicit skill selectors conflict'); return out; }
  if (t.kind === 'skill-selector-invalid') { fail('skill-selector-invalid', 'Explicit skill selector is empty or invalid'); return out; }
  if (t.kind === 'npm') {
    if (!NPM_NAME_RE.test(t.subject)) { fail('npm-invalid-name', 'Package name is not a valid npm name'); return out; }
    const r = await http.getJson(`https://registry.npmjs.org/${encodeURIComponent(t.subject).replaceAll('%40', '@')}/latest`);
    if (r.status === 404) fail('npm-missing', 'Package not found on the npm registry');
    else if (r.status !== 200) return unsure(r, t.expectVersion ? ['npm-missing', 'version-unparseable'] : ['npm-missing']);
    else if (t.expectVersion && !isParseableVersion(r.data?.version)) fail('version-unparseable', 'npm `latest` has no parseable version');
    return out;
  }
  if (t.kind === 'pypi') {
    const r = await http.getJson(`https://pypi.org/pypi/${encodeURIComponent(t.subject)}/json`);
    if (r.status === 404) fail('pypi-missing', 'Package not found on PyPI');
    else if (r.status !== 200) return unsure(r, t.expectVersion ? ['pypi-missing', 'version-unparseable'] : ['pypi-missing']);
    else if (t.expectVersion && !isParseableVersion(r.data?.info?.version)) fail('version-unparseable', 'PyPI has no parseable version');
    return out;
  }
  if (!isValidRepo(t.subject)) { fail('repo-invalid-name', 'Repository is not an `owner/name` slug'); return out; }
  const repoPath = encodeRepo(t.subject);
  const repoRes = await http.getJson(`https://api.github.com/repos/${repoPath}`);
  if (repoRes.status === 404) { fail('github-missing', 'Repository not found (deleted, private, or renamed without redirect)'); return out; }
  if (repoRes.status !== 200) {
    const kinds = ['github-missing', 'github-moved', 'github-archived'];
    if (t.kind === 'github-release' && t.expectVersion) kinds.push('github-no-release', 'version-unparseable');
    if (t.kind === 'skill-repo' && t.selectors.length) kinds.push('skill-selector-missing');
    return unsure(repoRes, kinds);
  }
  const fullName = repoRes.data?.full_name;
  if (typeof fullName === 'string' && fullName.toLowerCase() !== t.subject.toLowerCase()) {
    fail('github-moved', `Repository moved to \`${isValidRepo(fullName) ? fullName : 'another repository'}\``);
  }
  if (repoRes.data?.archived === true) fail('github-archived', 'Repository is archived');
  if (t.kind === 'github-release' && t.expectVersion) {
    const rel = await http.getJson(`https://api.github.com/repos/${repoPath}/releases/latest`);
    if (rel.status === 404) fail('github-no-release', 'No latest GitHub release to read a version from');
    else if (rel.status !== 200) return unsure(rel, ['github-no-release', 'version-unparseable']);
    else if (!isParseableVersion(String(rel.data?.tag_name ?? '').replace(/^[^\d]*(?=\d)/, ''))) fail('version-unparseable', 'Latest release tag has no parseable version');
  }
  if (t.kind === 'skill-repo' && t.selectors.length) {
    const names = await tree(t.subject, repoRes.data?.default_branch, repoPath);
    if (names.error) { out.inconclusive = { reason: names.error, kinds: ['skill-selector-missing'] }; return out; }
    for (const sel of t.selectors) {
      const ids = (t.selectorIds && Object.hasOwn(t.selectorIds, sel) ? t.selectorIds[sel] : null) || t.ids;
      const miss = (detail) => out.findings.push({ kind: 'skill-selector-missing', subject: t.subject, ids, detail });
      if (!isValidSelector(sel)) miss(`Selector \`${sel}\` is not a valid skill name`);
      else if (!hasSkill(names.paths, sel, t.subject)) miss(`No \`SKILL.md\` found for selector \`${sel}\``);
    }
  }
  return out;
}

/**
 * Does a repo tree contain `<anything>/<selector>/SKILL.md`, or a root `SKILL.md` for a repo named like the selector?
 * @param {string[]} paths @param {string} selector @param {string} repo
 */
export function hasSkill(paths, selector, repo) {
  const sel = selector.toLowerCase();
  const rootOk = repo.split('/')[1]?.toLowerCase() === sel;
  return paths.some((p) => {
    const lower = p.toLowerCase();
    return lower.endsWith(`/${sel}/skill.md`) || lower === `${sel}/skill.md` || (rootOk && lower === 'skill.md');
  });
}

/**
 * Run every check. Never throws for network trouble: that becomes `inconclusive`.
 * @param {{ targets: any[], http: ReturnType<typeof createHttp>, nodeDist?: boolean, log?: (m:string)=>void }} p
 */
export async function runChecks({ targets, http, nodeDist = true, log = () => {} }) {
  /** @type {Finding[]} */ const findings = [];
  /** @type {Inconclusive[]} */ const inconclusive = [];
  const trees = new Map();
  const tree = async (repo, branch, repoPath) => {
    const key = repo.toLowerCase();
    if (!trees.has(key)) {
      const r = await http.getJson(`https://api.github.com/repos/${repoPath}/git/trees/${encodeURIComponent(branch || 'HEAD')}?recursive=1`);
      if (r.status !== 200) trees.set(key, { error: r.error || `HTTP ${r.status}` });
      else if (r.data?.truncated) trees.set(key, { error: 'repository tree truncated' });
      else trees.set(key, { paths: (r.data?.tree || []).filter((n) => n.type === 'blob').map((n) => String(n.path)) });
    }
    return trees.get(key);
  };
  for (const t of targets) {
    const res = await checkTarget(t, http, tree);
    findings.push(...res.findings);
    if (res.inconclusive) inconclusive.push({ subject: t.subject, reason: res.inconclusive.reason, kinds: res.inconclusive.kinds });
    log(`[upstream-drift] ${t.kind} ${t.subject}: ${res.findings.length ? `${res.findings.length} finding(s)` : res.inconclusive ? `inconclusive (${res.inconclusive.reason})` : 'ok'}`);
  }
  if (nodeDist) {
    const r = await http.getJson(NODE_DIST_URL);
    if (r.status === 200 && Array.isArray(r.data) && r.data.some((e) => e?.lts && isParseableVersion(e.version))) {
      log('[upstream-drift] nodejs.org dist index: ok');
    } else if (r.status === 200 || r.status === 404) {
      findings.push({ kind: 'endpoint-broken', subject: NODE_DIST_URL, ids: ['node-runtime'], detail: 'Index has no LTS release with a parseable version' });
    } else inconclusive.push({ subject: NODE_DIST_URL, reason: r.error || `HTTP ${r.status}`, kinds: ['endpoint-broken'] });
  }
  return { findings, inconclusive, checked: targets.length + (nodeDist ? 1 : 0) };
}

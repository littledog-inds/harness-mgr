import fs from 'node:fs';
import path from 'node:path';
import { getCacheDir } from './platform.js';

const CACHE_DIR = getCacheDir();
const CACHE_FILE = path.join(CACHE_DIR, 'version-cache.json');
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Parse semver "major.minor.patch[-prerelease]" for comparison.
 */
function parseSemver(ver) {
  if (!ver || typeof ver !== 'string') return null;
  const clean = ver.trim().replace(/^v/i, '');
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] || null,
  };
}

/**
 * Compare two semver strings: returns -1 if a < b, 0 if equal, 1 if a > b, null if uncomparable.
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1; // release > prerelease
  if (!pb.pre) return -1;
  // SemVer 2.0 prerelease comparison: compare dot-separated identifiers numerically when both are digits
  const aParts = pa.pre.split('.');
  const bParts = pb.pre.split('.');
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    if (i >= aParts.length) return -1;
    if (i >= bParts.length) return 1;
    const ai = aParts[i];
    const bi = bParts[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) < Number(bi) ? -1 : 1;
    if (aNum !== bNum) return aNum ? -1 : 1; // numeric identifiers have lower precedence than non-numeric
    return ai < bi ? -1 : 1;
  }
  return 0;
}

function readCache() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return {};
    return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) || {};
  } catch {
    return {};
  }
}

function writeCache(cache) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2), 'utf8');
  } catch {}
}

async function fetchJson(url, timeoutMs = 4500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'harness-manager/1.0',
        Accept: 'application/json',
      },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLatestFromSource(source, cache, force) {
  if (!source || source.type === 'none') return null;

  const key = `${source.type}:${source.pkg || source.repo}`;
  const now = Date.now();
  if (!force && cache[key] && now - cache[key].ts < CACHE_TTL_MS) {
    return cache[key].version;
  }

  let version = null;
  if (source.type === 'npm') {
    const encoded = encodeURIComponent(source.pkg).replaceAll('%40', '@');
    const data = await fetchJson(`https://registry.npmjs.org/${encoded}/latest`);
    version = data?.version || null;
  } else if (source.type === 'pypi') {
    const data = await fetchJson(`https://pypi.org/pypi/${encodeURIComponent(source.pkg)}/json`);
    version = data?.info?.version || null;
  } else if (source.type === 'github') {
    const data = await fetchJson(`https://api.github.com/repos/${source.repo}/releases/latest`);
    const tag = data?.tag_name || data?.name || null;
    if (tag) {
      const m = tag.match(/v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
      version = m ? m[1] : tag.replace(/^v/i, '');
    }
  }

  if (version) {
    cache[key] = { version, ts: now };
  }
  return version;
}

async function fetchGithubStars(repo, cache, force) {
  if (!repo) return null;
  const key = `stars:${repo}`;
  const now = Date.now();
  // Cache GitHub star counts for 6 hours to stay well below unauthenticated rate limits
  if (!force && cache[key] && now - cache[key].ts < 6 * 60 * 60 * 1000) {
    return cache[key].stars;
  }
  const data = await fetchJson(`https://api.github.com/repos/${repo}`, 4000);
  if (typeof data?.stargazers_count === 'number') {
    cache[key] = { stars: data.stargazers_count, ts: now };
    return data.stargazers_count;
  }
  return cache[key]?.stars ?? null;
}

export function formatStars(n) {
  if (typeof n !== 'number') return '—';
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

/**
 * Enrich scanned harnesses with latest online versions, update status, and GitHub stars.
 */
export async function checkLatestVersions(harnesses, opts = {}) {
  const force = Boolean(opts.force);
  const includeStars = opts.includeStars ?? true;
  const cache = readCache();

  await Promise.all(
    harnesses.map(async (item) => {
      const [latest, stars] = await Promise.all([
        fetchLatestFromSource(item.latestSource, cache, force),
        includeStars ? fetchGithubStars(item.githubRepo, cache, force) : Promise.resolve(null),
      ]);

      item.latestVersion = latest;
      if (stars !== null) item.stars = stars;

      if (!item.installed) {
        item.updateStatus = item.shimOnly ? 'shim-only' : 'not-installed';
        return;
      }

      if (item.health === 'needs-repair') {
        item.updateStatus = 'needs-repair';
        return;
      }

      if (item.pinnedVersion) {
        item.updateStatus = 'pinned';
        return;
      }

      if (!latest) {
        item.updateStatus = item.latestSource?.type === 'none' ? 'managed' : 'unknown';
        return;
      }

      const cmp = compareSemver(item.installedVersion, latest);
      if (cmp === null) {
        item.updateStatus = 'unknown';
      } else if (cmp < 0) {
        item.updateStatus = 'outdated';
      } else if (cmp === 0) {
        item.updateStatus = 'up-to-date';
      } else {
        item.updateStatus = 'ahead';
      }
    })
  );

  writeCache(cache);
  return harnesses;
}

/**
 * Fetch changelog / release notes preview for a harness (GitHub Releases, npm metadata, or PyPI summary).
 * Cached for 1 hour in version-cache.json.
 */
export async function fetchReleaseNotes(harness, opts = {}) {
  const force = Boolean(opts.force);
  const cache = readCache();
  const key = `notes:${harness.id}`;
  const now = Date.now();
  if (!force && cache[key] && now - cache[key].ts < 60 * 60 * 1000) {
    return cache[key].data;
  }

  let data = null;

  if (harness.githubRepo) {
    const rel = await fetchJson(`https://api.github.com/repos/${harness.githubRepo}/releases/latest`, 5000);
    if (rel && (rel.tag_name || rel.body)) {
      data = {
        source: `GitHub (${harness.githubRepo})`,
        version: rel.tag_name || rel.name || harness.latestVersion || 'latest',
        publishedAt: rel.published_at ? String(rel.published_at).slice(0, 10) : null,
        url: rel.html_url || `https://github.com/${harness.githubRepo}/releases`,
        body: (rel.body || 'No release notes text provided.').trim(),
      };
    }
  }

  if (!data && harness.latestSource?.type === 'npm' && harness.latestSource.pkg) {
    const encoded = encodeURIComponent(harness.latestSource.pkg).replaceAll('%40', '@');
    const pkg = await fetchJson(`https://registry.npmjs.org/${encoded}`, 5000);
    if (pkg) {
      const latestTag = pkg['dist-tags']?.latest || harness.latestVersion || 'latest';
      const pubTime = pkg.time?.[latestTag] ? String(pkg.time[latestTag]).slice(0, 10) : null;
      const recent = Object.entries(pkg.time || {})
        .filter(([k]) => k !== 'created' && k !== 'modified')
        .slice(-8)
        .reverse()
        .map(([ver, ts]) => `  • v${ver}  (${String(ts).slice(0, 10)})`);
      data = {
        source: `npm (${harness.latestSource.pkg})`,
        version: latestTag,
        publishedAt: pubTime,
        url: pkg.homepage || `https://www.npmjs.com/package/${harness.latestSource.pkg}`,
        body: [
          pkg.description || harness.description || '',
          '',
          recent.length ? 'Recent npm releases:' : '',
          ...recent,
        ]
          .filter((l, i, arr) => l !== '' || (i > 0 && arr[i - 1] !== ''))
          .join('\n'),
      };
    }
  }

  if (!data && harness.latestSource?.type === 'pypi' && harness.latestSource.pkg) {
    const pypi = await fetchJson(`https://pypi.org/pypi/${encodeURIComponent(harness.latestSource.pkg)}/json`, 5000);
    if (pypi?.info) {
      data = {
        source: `PyPI (${harness.latestSource.pkg})`,
        version: pypi.info.version || harness.latestVersion || 'latest',
        publishedAt: null,
        url: pypi.info.release_url || pypi.info.home_page || harness.homepage,
        body: [pypi.info.summary || '', '', (pypi.info.description || '').slice(0, 1800)].filter(Boolean).join('\n'),
      };
    }
  }

  if (!data) {
    data = {
      source: harness.vendor || 'Local catalog',
      version: harness.latestVersion || harness.installedVersion || 'managed',
      publishedAt: null,
      url: harness.homepage || null,
      body: harness.latestSource?.type === 'none'
        ? `${harness.name} auto-updates through its companion app and does not publish a public CLI release feed.`
        : `Could not fetch release notes right now (check network or visit ${harness.homepage || 'project homepage'}).`,
    };
  }

  cache[key] = { data, ts: now };
  writeCache(cache);
  return data;
}

// #626: anti-sprawl guard for README.md and the docs/ guides. README.md stays a short front door,
// every guide is reachable from its Documentation table and links back, and no local link or
// anchor is broken.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const README_MAX_LINES = 130;
// CHANGELOG.md is release history: its links describe the past and are not rewritten.
const LINK_CHECK_EXCLUDED = new Set(['CHANGELOG.md']);

function trackedMarkdown() {
  const res = spawnSync('git', ['ls-files', '-z', '--', '*.md'], { cwd: REPO_ROOT, encoding: 'utf8', shell: false, windowsHide: true });
  if (res.status === 0 && !res.error) {
    return res.stdout.split('\0').filter(Boolean).filter((f) => fs.existsSync(path.join(REPO_ROOT, f)));
  }
  // No git (for example an exported tarball): fall back to the root and docs/ Markdown files.
  const list = (dir) => fs.readdirSync(path.join(REPO_ROOT, dir)).filter((f) => f.endsWith('.md')).map((f) => path.posix.join(dir, f));
  return [...list('.'), ...list('docs')];
}

const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

/** Lines outside fenced code blocks, with inline code spans blanked. */
function proseLines(text) {
  const out = [];
  let fence = null;
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (m) {
      if (!fence) fence = m[1][0];
      else if (m[1][0] === fence) fence = null;
      continue;
    }
    if (!fence) out.push({ line: i + 1, text: line.replace(/(`+)[^`]*?\1/g, '') });
  }
  return out;
}

/** Local Markdown link and image targets: `[text](target)` minus URLs and pure schemes. */
function localLinks(text) {
  const links = [];
  for (const { line, text: prose } of proseLines(text)) {
    for (const m of prose.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      const target = m[1];
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      links.push({ line, target });
    }
  }
  return links;
}

/** GitHub heading anchors, including `-1`, `-2` suffixes for repeats and explicit `<a id>` / `<a name>`. */
function anchorsOf(text) {
  const anchors = new Set();
  const seen = new Map();
  for (const m of text.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) anchors.add(m[1]);
  let fence = null;
  for (const line of text.split(/\r?\n/)) {
    const f = line.match(/^\s*(`{3,}|~{3,})/);
    if (f) {
      if (!fence) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    const h = line.match(/^#{1,6}\s+(.*?)\s*#*\s*$/);
    if (!h) continue;
    let title = h[1].replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
    for (let prev = ''; prev !== title; ) {
      prev = title;
      title = title.replace(/<[^<>]*>/g, '');
    }
    const base = title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/\s/g, '-');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    anchors.add(n === 0 ? base : `${base}-${n}`);
  }
  return anchors;
}

test('#626 README.md stays within its line budget', () => {
  const lines = read('README.md').replace(/\n$/, '').split('\n').length;
  assert.ok(lines <= README_MAX_LINES, `README.md has ${lines} lines; the budget is ${README_MAX_LINES}. Move detail into docs/.`);
});

test('#626 every tracked docs/*.md is in the README Documentation table and links back to README.md', () => {
  const readme = read('README.md');
  const section = readme.match(/^## Documentation\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
  assert.ok(section, 'README.md needs a "## Documentation" section');
  const tableTargets = new Set(
    section[1]
      .split('\n')
      .filter((l) => l.startsWith('|'))
      .flatMap((l) => [...l.matchAll(/\]\(\.\/([^)#\s]+)/g)].map((m) => m[1]))
  );
  const docs = trackedMarkdown().filter((f) => /^docs\/[^/]+\.md$/.test(f));
  assert.ok(docs.length >= 5, `expected the docs/ guides, found ${docs.length}`);
  const orphans = docs.filter((f) => !tableTargets.has(f));
  assert.deepEqual(orphans, [], `docs missing from the README Documentation table: ${orphans.join(', ')}`);
  const stale = [...tableTargets].filter((f) => !fs.existsSync(path.join(REPO_ROOT, f)));
  assert.deepEqual(stale, [], `README Documentation table links missing files: ${stale.join(', ')}`);
  const noBreadcrumb = docs.filter((f) => !localLinks(read(f)).some((l) => l.target === '../README.md'));
  assert.deepEqual(noBreadcrumb, [], `docs without a link back to ../README.md: ${noBreadcrumb.join(', ')}`);
});

test('#626 local Markdown links and anchors resolve', () => {
  const files = trackedMarkdown().filter((f) => !LINK_CHECK_EXCLUDED.has(f));
  assert.ok(files.includes('README.md') && files.includes('docs/install.md'));
  const anchorCache = new Map();
  const anchors = (rel) => {
    if (!anchorCache.has(rel)) anchorCache.set(rel, anchorsOf(read(rel)));
    return anchorCache.get(rel);
  };
  const broken = [];
  for (const file of files) {
    for (const { line, target } of localLinks(read(file))) {
      const [rawPath, frag] = target.split('#');
      const rel = rawPath ? path.posix.normalize(path.posix.join(path.posix.dirname(file), decodeURIComponent(rawPath))) : file;
      if (rel.startsWith('..')) {
        broken.push(`${file}:${line}: ${target} escapes the repository`);
        continue;
      }
      if (!fs.existsSync(path.join(REPO_ROOT, rel))) {
        broken.push(`${file}:${line}: ${target} (no such file)`);
        continue;
      }
      if (frag && rel.endsWith('.md') && !anchors(rel).has(decodeURIComponent(frag).toLowerCase())) {
        broken.push(`${file}:${line}: ${target} (no such anchor)`);
      }
    }
  }
  assert.deepEqual(broken, [], `broken local links:\n${broken.join('\n')}`);
});

test('#626 README.md and docs/ name only the current repository', () => {
  // Assembled from parts so this file never matches the slug guard (#597) itself.
  const oldOwner = ['ookla', 'ariel', 'ride'].join('-');
  const legacyName = ['harness', 'manager'].join('-');
  const stale = new RegExp(`${oldOwner}/(?:harness-|tap\\b|homebrew-tap)|github\\.com/[\\w.-]+/${legacyName}(?![\\w-])`, 'i');
  const hits = [];
  for (const file of trackedMarkdown().filter((f) => f === 'README.md' || f.startsWith('docs/'))) {
    read(file)
      .split('\n')
      .forEach((l, i) => stale.test(l) && hits.push(`${file}:${i + 1}`));
  }
  assert.deepEqual(hits, [], `stale repository slugs: ${hits.join(', ')}`);
  assert.match(read('README.md'), /littledog-inds\/harness-mgr/);
});

test('#626 anchor and link helpers follow GitHub rules', () => {
  const a = anchorsOf('# Title\n## Project manifest (`hm.json`)\n## Uninstall\n## Uninstall\n```\n## not a heading\n```\n');
  assert.ok(a.has('project-manifest-hmjson'));
  assert.ok(a.has('uninstall') && a.has('uninstall-1'));
  assert.ok(!a.has('not-a-heading'));
  const links = localLinks('[a](./x.md#y) `[b](./z.md)` [c](https://e.test) ![i](./img.png "t")\n```\n[d](./q.md)\n```\n');
  assert.deepEqual(links.map((l) => l.target), ['./x.md#y', './img.png']);
});

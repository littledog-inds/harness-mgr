// #626: anti-sprawl guard for README.md and the docs/ guides. README.md stays a short front door,
// every guide is reachable from its Documentation table and links back, and no local link or
// anchor is broken.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const README_MAX_LINES = 130;
// CHANGELOG.md is release history: its links describe the past and are not rewritten.
const LINK_CHECK_EXCLUDED = new Set(['CHANGELOG.md']);
const ASCII_PROSE_ROOT_DOCS = ['README.md', 'CONTRIBUTING.md', 'SECURITY.md'];
// Cover root guides plus every active tracked docs/*.md guide (excluding historical CHANGELOG.md).
const ASCII_PROSE_DOCS = [
  ...new Set([
    ...ASCII_PROSE_ROOT_DOCS,
    ...trackedMarkdown().filter((f) => /^docs\/.+\.md$/.test(f) && !LINK_CHECK_EXCLUDED.has(f)),
  ]),
].sort();
// Stray prose typography outside fenced/inline code: en/em dashes, curly quotes/apostrophes, and Unicode arrows.
const STRAY_PROSE_TYPOGRAPHY_RE =
  /[\u2013\u2014\u2018\u2019\u201c\u201d\u2190-\u21ff\u2794\u2798-\u27af\u27b1-\u27be\u27f0-\u27ff\u2900-\u297f\u2b00-\u2b11]/gu;

function isEscaped(text, index) {
  let slashes = 0;
  for (let j = index - 1; j >= 0 && text[j] === '\\'; j--) slashes++;
  return (slashes & 1) === 1;
}

/** Blank CommonMark inline code spans across a paragraph while preserving line breaks. */
function stripInlineCode(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`' || isEscaped(text, i)) {
      out += text[i++];
      continue;
    }
    let ticks = 0;
    while (i + ticks < text.length && text[i + ticks] === '`') ticks++;
    const delimiter = '`'.repeat(ticks);
    let end = text.indexOf(delimiter, i + ticks);
    while (end !== -1) {
      const beforeOk = end === i + ticks || text[end - 1] !== '`';
      const afterOk = end + ticks >= text.length || text[end + ticks] !== '`';
      if (beforeOk && afterOk) break;
      end = text.indexOf(delimiter, end + 1);
    }
    if (end !== -1) {
      for (let k = i + ticks; k < end; k++) {
        if (text[k] === '\n') out += '\n';
      }
      i = end + ticks;
    } else {
      out += delimiter;
      i += ticks;
    }
  }
  return out;
}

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

/** Lines outside fenced code blocks, with inline code spans (including multi-line spans) blanked. */
function proseLines(text) {
  const out = [];
  let fence = null;
  let para = [];
  const flushPara = () => {
    if (para.length === 0) return;
    const stripped = stripInlineCode(para.map((p) => p.raw).join('\n')).split('\n');
    for (let j = 0; j < para.length; j++) {
      out.push({ line: para[j].line, text: stripped[j] });
    }
    para = [];
  };
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (m) {
      const ch = m[1][0];
      const len = m[1].length;
      if (!fence && (ch === '~' || !line.slice(m[0].length).includes('`'))) {
        flushPara();
        fence = { ch, len };
        continue;
      }
      if (fence && ch === fence.ch && len >= fence.len && /^\s*$/.test(line.slice(m[0].length))) {
        fence = null;
        continue;
      }
    }
    if (fence) continue;
    if (/^\s*$/.test(line)) {
      flushPara();
      out.push({ line: i + 1, text: '' });
      continue;
    }
    para.push({ line: i + 1, raw: line });
  }
  flushPara();
  return out;
}

function findStrayProseTypography(text) {
  const hits = [];
  for (const { line, text: prose } of proseLines(text)) {
    const chars = [...prose.matchAll(STRAY_PROSE_TYPOGRAPHY_RE)].map((m) => m[0]);
    if (chars.length > 0) {
      const formatted = [...new Set(chars)]
        .map((c) => `${JSON.stringify(c)} (U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')})`)
        .join(', ');
      hits.push({ line, chars, formatted });
    }
  }
  return hits;
}

/** Markdown links outside code, optionally including image targets. */
function markdownLinks(text, includeImages = false) {
  const links = [];
  for (const { line, text: prose } of proseLines(text)) {
    for (const m of prose.matchAll(/!?\[[^[\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      if (!includeImages && m[0].startsWith('!')) continue;
      links.push({ line, target: m[1] });
    }
  }
  return links;
}

function localLinks(text) {
  return markdownLinks(text, true).filter(({ target }) => !/^[a-z][a-z0-9+.-]*:/i.test(target));
}

const enrollmentUrl = 'https://github.com/littledog-inds/harness-mgr/issues/1414';

function hasEnrollmentLink(text) {
  return markdownLinks(text).some(({ target }) => target === enrollmentUrl);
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

test('#1444: only an exact enrollment link counts', () => {
  assert.ok(hasEnrollmentLink(`[#1414](${enrollmentUrl})`));
  assert.ok(!hasEnrollmentLink(`[redirect](https://example.org/?next=${enrollmentUrl})`));
  assert.ok(!hasEnrollmentLink(`[other issue](${enrollmentUrl}0)`));
  assert.ok(!hasEnrollmentLink(`![image](${enrollmentUrl})`));
  assert.ok(!hasEnrollmentLink(`[![badge](${enrollmentUrl})](https://example.org/)`));
  assert.ok(!hasEnrollmentLink(`\`[#1414](${enrollmentUrl})\``));
});

test('#1444: the README links to the Windows signing policy and both credit SignPath', () => {
  const readme = read('README.md');
  const policy = read('SECURITY.md').split(/^## Code Signing Policy\r?$/m)[1]?.split(/^## /m)[0];
  assert.ok(policy, 'Missing Code Signing Policy section');
  assert.ok(localLinks(readme).some(({ target }) => target === './SECURITY.md#code-signing-policy'));
  const credit = 'Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/)';
  for (const doc of [readme, policy]) {
    assert.ok(doc.includes(credit), 'Missing SignPath attribution');
    assert.ok(hasEnrollmentLink(doc), 'Missing link to SignPath enrollment issue #1414');
    assert.match(doc, /SignPath enrollment is in progress/);
    assert.match(doc, /remain unsigned/);
  }
  for (const term of [
    'hm.exe', 'x64', 'arm64', 'refs/tags/v*', '.github/workflows/release.yml',
    'public source', 'GitHub-hosted runners', 'CI checks', 'CodeQL', 'Merge Queue', 'HSM',
  ]) {
    assert.ok(policy.includes(term), `Signing policy must cover ${term}`);
  }
  assert.match(policy, /maintainer reviews and merges changes to the protected `main` branch/);
  assert.match(policy, /maintainer approves each release signing request/);
  assert.match(policy, /enforce multi-factor authentication \(MFA\) on both GitHub and SignPath/);
  assert.match(policy, /never sign local builds or re-sign third-party binaries/i);
});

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

test('#1065/#1188: README.md, CONTRIBUTING.md, SECURITY.md, and all active tracked docs/*.md have no stray prose em/en dashes, arrows, or curly quotes', () => {
  const docsInScope = ASCII_PROSE_DOCS.filter((f) => f.startsWith('docs/'));
  assert.ok(docsInScope.length >= 5, `expected all tracked docs/*.md guides in ASCII_PROSE_DOCS, found ${docsInScope.length}`);
  assert.ok(!ASCII_PROSE_DOCS.includes('CHANGELOG.md'), 'historical CHANGELOG.md stays excluded');
  const violations = [];
  for (const file of ASCII_PROSE_DOCS) {
    for (const hit of findStrayProseTypography(read(file))) {
      violations.push(`${file}:${hit.line}: ${hit.formatted}`);
    }
  }
  assert.deepEqual(violations, [], `stray non-ASCII prose punctuation:\n${violations.join('\n')}`);
});

test('#1065: findStrayProseTypography ignores fenced/inline code and flags stray prose typography across LF/CRLF', () => {
  const clean = [
    'Plain ASCII: Actions > Nightly QA > Run workflow, package\'s, "quoted", a - b, and non-arrow symbol \u2795.',
    'Inline code allows literal CLI output like `Skipped \u2014 invalid` and ``nested `a \u2192 b` span``.',
    'Multi-line inline code `starts here',
    'with \u2014 em dash and \u2192 arrow` and ends cleanly.',
    '```sh',
    '# Fenced backtick block: \u2014 \u2013 \u2192 \u2019 \u201c \u201d',
    '```',
    '~~~~md',
    '```',
    'Still inside 4-tilde fence: \u2014 \u2192 \u2019',
    '~~~~',
  ].join('\r\n');
  assert.deepEqual(findStrayProseTypography(clean), []);

  const dirty = [
    'Line 1 clean',
    'Line 2 arrows: Actions \u2192 Run \u2b05 Back',
    'Line 3 curly apostrophe: package\u2019s',
    'Line 4 dashes and quotes: \u201cquoted\u201d \u2014 range 1\u20132',
    'Line 5 unclosed backtick is still prose: `release\u2019s',
    '',
    'Line 7 escaped backticks are prose: \\`em \u2014 dash\\`',
  ].join('\r\n');
  const hits = findStrayProseTypography(dirty);
  assert.deepEqual(hits.map((h) => h.line), [2, 3, 4, 5, 7]);
  assert.deepEqual(hits[0].chars, ['\u2192', '\u2b05']);
  assert.deepEqual(hits[1].chars, ['\u2019']);
  assert.deepEqual(hits[2].chars, ['\u201c', '\u201d', '\u2014', '\u2013']);
  assert.deepEqual(hits[3].chars, ['\u2019']);
  assert.deepEqual(hits[4].chars, ['\u2014']);
});

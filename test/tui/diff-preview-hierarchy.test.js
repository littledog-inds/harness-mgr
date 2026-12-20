// #258: color hierarchy, inline diff highlights, and preview readability in [v] diff/text modals.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  c,
  theme,
  setColorEnabled,
  setIconMode,
  getIconMode,
  isColorEnabled,
  stripAnsi,
  visibleLength,
  truncateVisible,
} from '../../src/ansi.js';
import {
  computeLineDiff,
  computeInlineSpan,
  renderIdenticalCallout,
  renderSideBySideDiff,
  renderUnifiedDiff,
} from '../../src/diff.js';
import { renderDiffModal, renderTextModal, styleTextModalLines } from '../../src/tui/modals.js';

const initialColor = isColorEnabled();
const initialIconMode = getIconMode();
afterEach(() => {
  setColorEnabled(initialColor);
  setIconMode(initialIconMode);
});

const ESC = '\x1b';
const hasAnsi = (s) => s.includes(ESC);
const identicalDiff = () => computeLineDiff('alpha\nbeta\n', 'alpha\nbeta\n');
const modifiedDiff = () =>
  computeLineDiff('one\nhello world foo\nthree\n', 'one\nhello there foo\nthree\nfour\n');

test('#258 zero diff counters render muted; non-zero counters are bold + semantic', () => {
  setColorEnabled(true);
  const zero = renderDiffModal({ diffResult: identicalDiff() }, 120, 16).join('\n');
  assert.ok(zero.includes(theme.muted('+0')));
  assert.ok(zero.includes(theme.muted('-0')));
  assert.ok(zero.includes(theme.muted('~0')));
  assert.ok(!zero.includes(theme.ok('+0')));
  assert.ok(!zero.includes(theme.err('-0')));
  assert.ok(!zero.includes(theme.warn('~0')));

  const diff = modifiedDiff();
  const { added, removed, modified } = diff.stats;
  assert.ok(added > 0 && modified > 0, 'fixture has added and modified lines');
  assert.equal(removed, 0);
  const nonZero = renderDiffModal({ diffResult: diff }, 120, 16).join('\n');
  assert.ok(nonZero.includes(c.bold(theme.ok(`+${added}`))));
  assert.ok(nonZero.includes(c.bold(theme.warn(`~${modified}`))));
  assert.ok(nonZero.includes(theme.muted('-0')), 'a zero counter stays muted next to non-zero ones');
});

test('#258 identical files show a bold ok callout, [f] hint, and symlink target', () => {
  setColorEnabled(true);
  setIconMode('unicode');
  const dm = {
    diffResult: identicalDiff(),
    pairs: [
      { leftPath: '/a/SKILL.md', rightPath: '/b/SKILL.md', leftReadPath: '/private/a/SKILL.md', rightSymlinkTarget: '/real/SKILL.md', leftLabel: 'L', rightLabel: 'R' },
    ],
  };
  for (const width of [120, 70]) {
    const out = renderDiffModal(dm, width, 16).join('\n');
    assert.ok(out.includes(c.bold(theme.ok('✓ Files are identical'))), `callout at width ${width}`);
    const indent = width >= 104 ? ' ' : ''; // side-by-side indents the callout one cell
    assert.ok(out.includes(theme.info(`${indent}  R -> /real/SKILL.md`)), `symlink target at width ${width}`);
    const plain = stripAnsi(out);
    assert.match(plain, /Press\s+(?:\[f\]|f)\s+for full file/);
    assert.doesNotMatch(plain, /\(files are identical\)|\(no differences\)/);
    assert.doesNotMatch(plain, /L -> /, 'a differing read path alone (e.g. /tmp -> /private/tmp) is not a symlink');
  }

  setIconMode('ascii');
  const ascii = stripAnsi(renderDiffModal(dm, 120, 16).join('\n'));
  assert.match(ascii, /OK Files are identical/);
  assert.ok(!ascii.includes('✓'));

  // Callout is opt-in: other callers keep the legacy placeholders.
  assert.match(stripAnsi(renderUnifiedDiff(identicalDiff(), { changesOnly: true }).join('\n')), /\(no differences\)/);
  assert.match(
    stripAnsi(renderSideBySideDiff(identicalDiff(), { changesOnly: true, width: 120 }).join('\n')),
    /\(files are identical\)/
  );
  for (const l of renderIdenticalCallout({ width: 12, symlinkTargets: [{ label: 'R', target: '/very/long/target/path' }] })) {
    assert.ok(visibleLength(l) <= 12);
  }
});

test('#258 identical callout never appears when the files are not known to be identical', () => {
  setColorEnabled(false);
  setIconMode('unicode');
  const base = identicalDiff();
  const cases = {
    'read error': { ...base, identical: false, ok: false, leftOk: false, leftError: 'ENOENT', ops: [], hunks: [] },
    'redaction-only': { ...base, identical: false, differsOnlyInRedacted: true },
    truncated: { ...base, truncated: true },
  };
  for (const [name, diffResult] of Object.entries(cases)) {
    for (const width of [120, 70]) {
      const out = renderDiffModal({ diffResult }, width, 16).join('\n');
      assert.doesNotMatch(out, /Files are identical|files are identical/, `${name} at width ${width}`);
      assert.match(out, /\(no differences(?: shown)?\)/, `${name} keeps a neutral placeholder at width ${width}`);
    }
  }
});

test('#258 computeInlineSpan isolates the exact changed span', () => {
  assert.deepEqual(computeInlineSpan('hello world foo', 'hello there foo'), {
    left: { prefix: 'hello ', changed: 'world', suffix: ' foo' },
    right: { prefix: 'hello ', changed: 'there', suffix: ' foo' },
  });
  assert.deepEqual(computeInlineSpan('abc', 'abcd').right, { prefix: 'abc', changed: 'd', suffix: '' });
  assert.equal(computeInlineSpan('abc', 'xyz'), null);
  // Overlapping prefix/suffix never double-counts, and surrogate pairs stay whole.
  assert.deepEqual(computeInlineSpan('aa', 'aaa').right, { prefix: 'aa', changed: 'a', suffix: '' });
  assert.deepEqual(computeInlineSpan('x😀y', 'x😁y').left, { prefix: 'x', changed: '😀', suffix: 'y' });
});

test('#258 modify rows highlight the changed span and keep the rest readable', () => {
  setColorEnabled(true);
  const diff = modifiedDiff();
  const sbs = renderSideBySideDiff(diff, { changesOnly: true, width: 120 });
  const row = sbs.find((l) => stripAnsi(l).includes('hello world foo'));
  assert.ok(row, 'modify row rendered');
  assert.ok(row.includes(theme.text('hello ') + c.bold(theme.err('world')) + theme.text(' foo')));
  assert.ok(row.includes(theme.text('hello ') + c.bold(theme.ok('there')) + theme.text(' foo')));
  assert.ok(row.includes(c.bold(theme.warn('~'))), 'bold ~ gutter');
  assert.ok(!row.includes(theme.err('hello world foo')), 'whole line is no longer flat red');
  assert.match(stripAnsi(row), /2 ~ hello world foo\s+│\s+2 ~ hello there foo/);

  // Opt-in: non-modal callers (backup, doctor) keep contiguous whole-line text.
  const flat = renderUnifiedDiff(diff, { changesOnly: true });
  assert.ok(flat.includes(c.bold(theme.err('-')) + theme.err('hello world foo')));
  const modal = renderDiffModal({ diffResult: diff }, 80, 16).join('\n');
  assert.ok(modal.includes(c.bold(theme.ok('there'))), 'narrow (unified) modal highlights the span');

  const uni = renderUnifiedDiff(diff, { changesOnly: true, inlineHighlight: true });
  assert.ok(uni.includes(c.bold(theme.err('-')) + theme.text('hello ') + c.bold(theme.err('world')) + theme.text(' foo')));
  assert.ok(uni.includes(c.bold(theme.ok('+')) + theme.text('hello ') + c.bold(theme.ok('there')) + theme.text(' foo')));
  assert.ok(uni.includes(c.bold(theme.ok('+')) + theme.ok('four')), 'pure insert keeps whole-line color');
  assert.deepEqual(
    uni.map(stripAnsi).slice(2),
    ['@@ -1,3 +1,4 @@', ' one', '-hello world foo', '+hello there foo', ' three', '+four']
  );
});

test('#258 gutter, line numbers, and context hierarchy', () => {
  setColorEnabled(true);
  const diff = modifiedDiff();
  const hunks = renderSideBySideDiff(diff, { changesOnly: true, width: 120 });
  const ctx = hunks.find((l) => stripAnsi(l).includes('one'));
  assert.ok(ctx.includes(theme.muted('  1')), 'muted line number');
  assert.ok(ctx.includes(theme.subtle('one')), 'context around hunks is subtle');
  const ins = hunks.find((l) => stripAnsi(l).includes('four'));
  assert.ok(ins.includes(c.bold(theme.ok('+'))), 'bold + gutter');

  const full = renderSideBySideDiff(diff, { changesOnly: false, width: 120 });
  const fullCtx = full.find((l) => stripAnsi(l).includes('one'));
  assert.ok(fullCtx.includes(theme.text('one')), 'full-file view keeps unchanged lines readable');
  assert.ok(!fullCtx.includes(theme.subtle('one')));
  assert.ok(renderUnifiedDiff(diff, { changesOnly: false }).includes(theme.text(' one')));
  assert.ok(renderUnifiedDiff(diff, { changesOnly: true }).includes(theme.subtle(' one')));
});

test('#258 highlighted rows respect width via visibleLength/truncateVisible', () => {
  setColorEnabled(true);
  const long = 'prefix '.repeat(30);
  const diff = computeLineDiff(`${long}OLD tail\n`, `${long}NEW tail\n`);
  for (const width of [100, 137]) {
    for (const l of renderSideBySideDiff(diff, { changesOnly: true, width })) {
      assert.ok(visibleLength(l) <= width, `side-by-side line fits ${width}`);
    }
  }
  for (const width of [20, 61]) {
    for (const l of renderUnifiedDiff(diff, { changesOnly: true, inlineHighlight: true, width })) {
      assert.ok(visibleLength(l) <= width, `unified line fits ${width}`);
      assert.equal(truncateVisible(l, width), l);
    }
  }
  const narrow = computeLineDiff('aaa bbb ccc\n', 'aaa xxx ccc\n');
  const cut = renderUnifiedDiff(narrow, { changesOnly: true, inlineHighlight: true, width: 6 }).map(stripAnsi);
  assert.ok(cut.some((l) => l.startsWith('-aaa')) && cut.every((l) => visibleLength(l) <= 6));
});

const TEXT_LINES = [
  '---',
  'name: demo-skill',
  'description: A demo',
  '---',
  '',
  '# Demo Heading',
  'Path: /tmp/demo',
  'Warning: handle with care',
  '✓ all good',
  'Error: it broke',
  'Note: remember this',
  'plain body text',
  'see https://example.com/x for more',
  '-----',
];

test('#258 renderTextModal styles headings, frontmatter keys, metadata, and callouts', () => {
  setColorEnabled(true);
  const styled = styleTextModalLines(TEXT_LINES, 60);
  assert.deepEqual(styled.map(stripAnsi), TEXT_LINES, 'styling never changes the text');
  assert.equal(styled[0], theme.muted('---'));
  assert.equal(styled[1], theme.accent2('name') + theme.muted(':') + theme.text(' demo-skill'));
  assert.equal(styled[3], theme.muted('---'));
  assert.equal(styled[5], c.bold(theme.accent('# Demo Heading')));
  assert.equal(styled[6], theme.info('Path') + theme.muted(':') + theme.text(' /tmp/demo'));
  assert.equal(styled[7], theme.warn('Warning: handle with care'));
  assert.equal(styled[8], theme.ok('✓ all good'));
  assert.equal(styled[9], theme.err('Error: it broke'));
  assert.equal(styled[10], theme.info('Note: remember this'));
  assert.equal(styled[11], theme.text('plain body text'));
  assert.equal(styled[12], theme.text('see https://example.com/x for more'), 'URLs are not metadata keys');
  assert.equal(styled[13], theme.border('-----'));

  const out = renderTextModal({ title: 'Preview', lines: TEXT_LINES }, 70, 22).join('\n');
  assert.ok(out.includes(c.bold(theme.accent('# Demo Heading'))));
  assert.ok(out.includes(theme.accent2('description') + theme.muted(':')));
  assert.ok(out.includes(theme.warn('Warning: handle with care')));
});

test('#258 renderTextModal structure edge cases', () => {
  setColorEnabled(true);
  // Wrapped metadata: only the first piece carries the key; a wrapped heading stays a heading.
  const wrapped = styleTextModalLines(['Description: ' + 'word '.repeat(12).trim(), '## ' + 'Head '.repeat(8).trim()], 24);
  assert.equal(wrapped[0].startsWith(theme.info('Description') + theme.muted(':')), true);
  assert.ok(wrapped.length > 3 && wrapped.every((l) => visibleLength(l) <= 24));
  assert.equal(wrapped[1], theme.text(stripAnsi(wrapped[1])));
  assert.equal(wrapped.at(-1), c.bold(theme.accent(stripAnsi(wrapped.at(-1)))));

  // Code fences are not restyled; a lone --- without a closing fence is a rule, not frontmatter.
  const fenced = styleTextModalLines(['```', '# not a heading', 'key: value', '```', '', '---', 'tail text'], 40);
  assert.equal(fenced[1], theme.text('# not a heading'));
  assert.equal(fenced[2], theme.text('key: value'));
  assert.equal(fenced[5], theme.border('---'));
  assert.equal(fenced[6], theme.text('tail text'));

  // A mid-document rule followed by a callout is not frontmatter, even with a later ---.
  const mid = styleTextModalLines(['intro text', '', '---', 'Note: keep this', 'Error: bad', '---'], 40);
  assert.equal(mid[2], theme.border('---'));
  assert.equal(mid[3], theme.info('Note: keep this'));
  assert.equal(mid[4], theme.err('Error: bad'));
  // Frontmatter closed with ... is recognised at the top of the document.
  const dots = styleTextModalLines(['---', 'name: x', '...', 'body'], 40);
  assert.equal(dots[1], theme.accent2('name') + theme.muted(':') + theme.text(' x'));
  assert.equal(dots[3], theme.text('body'));

  // Frontmatter after a banner + rule (identical-copies preview) is still recognised.
  const banner = styleTextModalLines(['Matching content across 2 locations', '─'.repeat(10), '', '---', 'name: x', '---'], 60);
  assert.equal(banner[4], theme.accent2('name') + theme.muted(':') + theme.text(' x'));
});

test('#258 NO_COLOR output is plain text with intact content and widths', () => {
  setColorEnabled(false);
  setIconMode('unicode');
  const diff = modifiedDiff();
  const sbs = renderSideBySideDiff(diff, { changesOnly: true, width: 120 });
  const uni = renderUnifiedDiff(diff, { changesOnly: true, inlineHighlight: true, width: 60 });
  const identical = renderDiffModal({ diffResult: identicalDiff() }, 120, 16);
  const changed = renderDiffModal({ diffResult: diff }, 120, 16);
  const text = renderTextModal({ title: 'Preview', lines: TEXT_LINES }, 70, 22);
  for (const l of [...sbs, ...uni, ...identical, ...changed, ...text]) {
    assert.ok(!hasAnsi(l), `no ANSI under NO_COLOR: ${JSON.stringify(l)}`);
  }
  assert.ok(uni.includes('-hello world foo') && uni.includes('+hello there foo'));
  assert.ok(sbs.some((l) => /2 ~ hello world foo\s+│\s+2 ~ hello there foo/.test(l)));
  assert.ok(identical.some((l) => l.includes('✓ Files are identical')));
  assert.ok(identical.some((l) => l.includes('Press [f] for full file')));
  assert.ok(identical.some((l) => l.includes('+0 · -0 · ~0')));
  assert.ok(changed.some((l) => l.includes(`+${diff.stats.added} · -0 · ~${diff.stats.modified}`)));
  assert.deepEqual(styleTextModalLines(TEXT_LINES, 60), TEXT_LINES);
  for (const l of [...identical, ...changed]) assert.equal(visibleLength(l), 120);
  for (const l of text) assert.equal(visibleLength(l), 70);
});

test('#258 --ascii mode keeps diff chrome and callouts ASCII-only', () => {
  setIconMode('ascii');
  for (const color of [true, false]) {
    setColorEnabled(color);
    const identical = stripAnsi(renderDiffModal({ diffResult: identicalDiff() }, 120, 16).slice(1, -1).join('\n'));
    assert.match(identical, /OK Files are identical/);
    assert.match(identical, /Press\s+(?:\[f\]|f)\s+for full file/);
    const sbs = renderSideBySideDiff(modifiedDiff(), { changesOnly: true, width: 120, ascii: true }).map(stripAnsi);
    assert.ok(sbs.some((l) => /2 ~ hello world foo\s+\|\s+2 ~ hello there foo/.test(l)));
    const callout = renderIdenticalCallout({ ascii: true, symlinkTargets: [{ label: 'R', target: '/t' }] }).map(stripAnsi);
    for (const l of [...sbs, ...callout]) {
      assert.ok(/^[\x20-\x7e]*$/.test(l), `ASCII only: ${JSON.stringify(l)}`);
    }
  }
});

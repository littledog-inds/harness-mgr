import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { stripAnsi, visibleLength, setColorEnabled, getIconMode, setIconMode } from '../../src/ansi.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { parseFullChangelog, buildOverviewDigest, CHANGELOG_URL } from '../../src/tui/changelog.js';
import {
  parseChangelogForVersion,
  loadBundledWhatsNew,
  createWelcomeModalState,
  buildWelcomeModal,
  handleWelcomeModalKey,
} from '../../src/tui/welcome.js';
import { createSettingsActions } from '../../src/tui/actions/settings.js';

const bundledText = fs.readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8');

const SAMPLE = [
  '# Changelog',
  '## [Unreleased]',
  '## [3.0.0] - 2027-01-03',
  'Summary sentence.',
  '',
  '> [!IMPORTANT]',
  '> **Config moved:** run `hm config migrate` once',
  '> before the next launch.',
  '',
  '### Highlights',
  '- **Big thing:** A headline.',
  '### Added',
  '- First added thing, with a very long trailing explanation that goes on and on past any sensible width (#1).',
  '- Second added.',
  '- Third added.',
  '- Fourth added.',
  '### Changed',
  '- A change.',
  '### Fixed',
  '- A fix that wraps',
  '  onto a second source line (#2).',
  '### Security',
  '- A security hardening.',
  '### Internal',
  '- SECRET_INTERNAL refactor.',
  '## [2.9.0] - 2026-12-08',
  '### Fixed',
  '- Older fix.',
  '## [2.8.0] - 2026-12-01',
  '### Added',
  '- Oldest thing.',
  '[Unreleased]: https://example.com/compare',
].join('\n');

function withDisplay({ icons = 'unicode', color = false }, fn) {
  const prev = getIconMode();
  setIconMode(icons);
  setColorEnabled(color);
  try {
    return fn();
  } finally {
    setColorEnabled(null);
    setIconMode(prev);
  }
}

function sampleState(mode = 'whats-new', extra = {}) {
  return createWelcomeModalState({
    mode,
    config: { ...DEFAULT_CONFIG, lastSeenVersion: '2.8.0', ...extra },
    whatsNew: { ...parseChangelogForVersion(SAMPLE, '3.0.0'), releases: parseFullChangelog(SAMPLE) },
  });
}

function render(wm, w = 110, h = 29) {
  const meta = {};
  const lines = buildWelcomeModal(wm, w, h, meta);
  return { lines, meta, text: lines.map((l) => stripAnsi(l)).join('\n') };
}

/** Body text with box borders removed and wrapping undone. */
function flat(text) {
  return text.split('\n').map((l) => l.slice(1, -1).trim()).join(' ').replace(/\s+/g, ' ');
}

const press = (wm, str, name, callbacks = {}, opts = {}) =>
  handleWelcomeModalKey(wm, str, { name }, callbacks, opts);

test('#513 parseFullChangelog returns every release with sections and the IMPORTANT callout', () => {
  const releases = parseFullChangelog(SAMPLE);
  assert.deepEqual(releases.map((r) => r.version), ['3.0.0', '2.9.0', '2.8.0']);
  assert.equal(releases[0].date, '2027-01-03');
  assert.equal(releases[0].important, 'Config moved: run hm config migrate once before the next launch.');
  assert.equal(releases[1].important, null);
  assert.ok(releases[0].items.some((i) => i.category === 'Fixed' && i.text === 'A fix that wraps onto a second source line (#2).'));
});

test('#513 parser has no per-release item cap', () => {
  const md = ['## [1.0.0]', '### Fixed', ...Array.from({ length: 60 }, (_, i) => `- fix ${i}`)].join('\n');
  assert.equal(parseChangelogForVersion(md, '1.0.0').items.length, 60);
});

test('#513 overview digest groups concise bullets, caps each group at 3, and drops Internal and Highlights', () => {
  const digest = buildOverviewDigest(parseFullChangelog(SAMPLE)[0].items);
  assert.deepEqual(digest.map((g) => g.title), ['NEW', 'FIXED', 'SECURITY & CRITICAL', 'CHANGED']);
  assert.equal(digest[0].items.length, 3);
  assert.equal(digest[0].items[0], 'First added thing');
  assert.ok(!JSON.stringify(digest).includes('SECRET_INTERNAL'));
  assert.ok(!JSON.stringify(digest).includes('Big thing'));
});

test('#513 overview digest falls back to Highlights when no standard section exists', () => {
  const digest = buildOverviewDigest([{ category: 'Highlights', text: 'Only highlight.' }]);
  assert.deepEqual(digest, [{ title: 'HIGHLIGHTS', items: ['Only highlight.'] }]);
});

test('#513 Overview is the landing tab with a tab bar, callout, headers, and no [Tag] prefixes', () => {
  withDisplay({}, () => {
    const wm = sampleState();
    assert.equal(wm.tab, 0);
    const { text } = render(wm, 110, 40);
    for (const label of ['Overview', 'This Release', 'Full Changelog', 'IMPORTANT', 'NEW', 'FIXED', 'SECURITY & CRITICAL', 'CHANGED']) {
      assert.ok(text.includes(label), `missing ${label}\n${text}`);
    }
    assert.ok(!text.includes('SECRET_INTERNAL'));
    assert.doesNotMatch(text, /\[(Added|Fixed|Highlights)\]/);
  });
});

test('#513 tab keys: Tab, Shift+Tab, 1-3, and arrows in whats-new mode', () => {
  const wm = sampleState();
  press(wm, '\t', 'tab');
  assert.equal(wm.tab, 1);
  press(wm, '', 'right');
  assert.equal(wm.tab, 2);
  press(wm, '\t', 'tab');
  assert.equal(wm.tab, 0);
  press(wm, '', 'left');
  assert.equal(wm.tab, 2);
  handleWelcomeModalKey(wm, undefined, { name: 'tab', shift: true });
  assert.equal(wm.tab, 1);
  wm.scroll = 5;
  press(wm, '1', '1');
  assert.deepEqual([wm.tab, wm.scroll], [0, 0]);
  press(wm, '3', '3');
  assert.equal(wm.tab, 2);
});

for (const mode of ['first-run', 'manual']) {
  test(`#513 ${mode}: Tab and 1-3 switch tabs while left/right keep editing Quick Setup`, () => {
    const wm = sampleState(mode);
    press(wm, '', 'right');
    assert.deepEqual([wm.tab, wm.draftViewMode], [0, 'full']);
    press(wm, '\t', 'tab');
    assert.deepEqual([wm.tab, wm.selectedRow], [1, 0]);
    press(wm, '', 'left');
    assert.deepEqual([wm.tab, wm.draftViewMode], [1, 'simple']);
    press(wm, '3', '3');
    assert.equal(wm.tab, 2);
  });

  test(`#513 ${mode}: down walks the setup rows then scrolls, up reverses`, () => {
    const wm = sampleState(mode);
    for (let i = 0; i < 4; i++) press(wm, '', 'down', {}, { maxScroll: 10 });
    assert.deepEqual([wm.selectedRow, wm.scroll], [2, 2]);
    for (let i = 0; i < 3; i++) press(wm, '', 'up', {}, { maxScroll: 10 });
    assert.deepEqual([wm.selectedRow, wm.scroll], [1, 0]);
  });

  test(`#513 ${mode}: footer shows scroll only when content overflows`, () => {
    withDisplay({}, () => {
      const wm = sampleState(mode);
      assert.match(render(wm, 60, 15).text, /\[↑↓\] scroll/);
      assert.doesNotMatch(render(wm, 110, 60).text, /scroll/);
    });
  });
}

test('#513 This Release shows every user-facing v2.11.0 item, including all Fixed and Security', () => {
  withDisplay({}, () => {
    const wm = createWelcomeModalState({ mode: 'whats-new', whatsNew: loadBundledWhatsNew('2.11.0') });
    wm.tab = 1;
    const body = flat(render(wm, 140, 600).text);
    const release = parseFullChangelog(bundledText).find((r) => r.version === '2.11.0');
    const userFacing = release.items.filter((i) => i.category !== 'Internal');
    assert.ok(userFacing.length > 24);
    for (const cat of ['Fixed', 'Security']) assert.ok(userFacing.some((i) => i.category === cat));
    for (const item of userFacing) assert.ok(body.includes(item.text.slice(0, 40)), `missing: ${item.text}`);
    for (const item of release.items.filter((i) => i.category === 'Internal')) {
      assert.ok(!body.includes(item.text.slice(0, 40)));
    }
  });
});

test('#513 Full Changelog renders every bundled release', () => {
  withDisplay({}, () => {
    const wm = createWelcomeModalState({ mode: 'whats-new', whatsNew: loadBundledWhatsNew('2.11.0') });
    wm.tab = 2;
    const { text, meta } = render(wm, 140, 2000);
    const versions = [...bundledText.matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)].map((m) => m[1]);
    for (const v of versions) assert.ok(text.includes(`v${v}`), `missing v${v}`);
    assert.ok(meta.releaseOffsets.length >= versions.length);
  });
});

test('#513 Full Changelog hides Internal notes like the other tabs', () => {
  withDisplay({}, () => {
    const wm = sampleState();
    wm.tab = 2;
    const { text } = render(wm, 110, 80);
    assert.ok(text.includes('A security hardening.'));
    assert.doesNotMatch(text, /SECRET_INTERNAL/);
    assert.doesNotMatch(text, /^│\s*Internal\s*│/m, 'no Internal section header');
  });
});

test('#513 Full Changelog says so when a release has only Internal notes', () => {
  withDisplay({}, () => {
    const md = '## [1.0.0]\n### Internal\n- SECRET_INTERNAL only.';
    const wm = createWelcomeModalState({ mode: 'whats-new', whatsNew: { version: '1.0.0', releases: parseFullChangelog(md) } });
    wm.whatsNew.items = parseFullChangelog(md)[0].items;
    for (const tab of [1, 2]) {
      wm.tab = tab;
      assert.ok(render(wm, 110, 29).text.includes('No user-facing changes.'), `tab ${tab}`);
    }
  });
});

test('#513 [ and ] jump between release headers on Full Changelog', () => {
  withDisplay({}, () => {
    const wm = sampleState();
    wm.tab = 2;
    const { meta } = render(wm, 60, 15);
    assert.equal(meta.releaseOffsets.length, 3);
    const opts = { maxScroll: meta.maxScroll, releaseOffsets: meta.releaseOffsets };
    press(wm, ']', undefined, {}, opts);
    assert.equal(wm.scroll, meta.releaseOffsets[1]);
    assert.match(render(wm, 60, 15).text, /v2\.9\.0/);
    press(wm, ']', undefined, {}, opts);
    assert.equal(wm.scroll, meta.releaseOffsets[2]);
    press(wm, ']', undefined, {}, opts);
    assert.equal(wm.scroll, meta.releaseOffsets[2], 'stays on the oldest release');
    press(wm, '[', undefined, {}, opts);
    assert.equal(wm.scroll, meta.releaseOffsets[1]);
  });
});

test('#513 Full Changelog marks releases newer than lastSeenVersion', () => {
  withDisplay({}, () => {
    const wm = sampleState();
    wm.tab = 2;
    const rows = render(wm, 110, 80).text.split('\n');
    const header = (v) => rows.find((l) => l.includes(`v${v} `) && !l.includes('Harness Manager'));
    assert.match(header('3.0.0'), /new since your last version/);
    assert.match(header('2.9.0'), /new since your last version/);
    assert.doesNotMatch(header('2.8.0'), /new since/);
  });
});

test('#513 bottom bar shows the GitHub changelog link and o / g opens it (uppercase O does not)', () => {
  withDisplay({}, () => {
    const wm = sampleState();
    assert.equal(CHANGELOG_URL, 'https://github.com/littledog-inds/harness-mgr/blob/main/CHANGELOG.md');
    assert.ok(render(wm, 110, 29).text.includes(`Full changelog: ${CHANGELOG_URL.slice('https://'.length)}`));
    assert.ok(render(wm, 60, 15).text.includes('[o] github.com/littledog-inds/harness-mgr'));
    let opened = 0;
    press(wm, 'O', 'o', { onOpenChangelog: () => opened++ });
    assert.equal(opened, 0, 'uppercase O must not trigger lowercase [o]');
    for (const key of ['o', 'g']) press(wm, key, key, { onOpenChangelog: () => opened++ });
    assert.equal(opened, 2);
  });
});

test('#513 opening the changelog reports success, and failure or a throwing opener degrades to a warning', () => {
  for (const [opener, level] of [
    [() => true, 'info'],
    [() => false, 'warn'],
    [() => { throw new Error('no browser'); }, 'warn'],
  ]) {
    const notices = [];
    const urls = [];
    const { getWelcomeCallbacks } = createSettingsActions({
      state: { welcomeModal: sampleState() },
      runtime: {},
      services: { openExternalTarget: (u) => { urls.push(u); return opener(); } },
      core: { setNotice: (lvl, msg) => notices.push([lvl, msg]), render: () => {} },
      actions: {},
    });
    getWelcomeCallbacks().onOpenChangelog();
    assert.deepEqual(urls, [CHANGELOG_URL]);
    assert.equal(notices[0][0], level);
    assert.ok(notices[0][1].includes(CHANGELOG_URL));
  }
});

test('#513 card widens to 96 columns from 104 and stays 82 below', () => {
  withDisplay({}, () => {
    assert.equal(visibleLength(render(sampleState(), 104, 29).lines[0]), 96);
    assert.equal(visibleLength(render(sampleState(), 140, 37).lines[0]), 96);
    assert.equal(visibleLength(render(sampleState(), 103, 29).lines[0]), 82);
  });
});

for (const icons of ['unicode', 'ascii']) {
  for (const color of [false, true]) {
    test(`#513 every tab and mode fits the bodies of 60x18, 110x32, 140x40 terminals (${icons}, color ${color ? 'on' : 'off'})`, () => {
      withDisplay({ icons, color }, () => {
        const whatsNew = loadBundledWhatsNew('2.11.0');
        for (const mode of ['first-run', 'whats-new', 'manual']) {
          for (const [w, h] of [[60, 15], [110, 29], [140, 37]]) {
            for (const tab of [0, 1, 2]) {
              const wm = createWelcomeModalState({ mode, whatsNew });
              wm.tab = tab;
              const { maxScroll } = render(wm, w, h).meta;
              for (let scroll = 0; scroll <= maxScroll; scroll += 7) {
                wm.scroll = scroll;
                const { lines, text } = render(wm, w, h);
                const where = `${mode} ${w}x${h} tab ${tab} scroll ${scroll}`;
                assert.ok(lines.length <= h, `${where}: ${lines.length} rows`);
                for (const l of lines) assert.ok(visibleLength(l) <= w, `${where}: ${stripAnsi(l)}`);
                if (icons === 'ascii') assert.doesNotMatch(text, /[^\x20-\x7e\n]/, where);
              }
            }
          }
        }
      });
    });
  }
}

const BULLETED_IMPORTANT = [
  '## [3.0.0]',
  '> [!IMPORTANT]',
  '> Before you upgrade:',
  '>',
  '> - **Config moved:** run `hm config migrate` once',
  '>   before the next launch.',
  '> * Read the [upgrade',
  '> notes](https://example.com/notes) and **restart',
  '> every** open session.',
  '> - Remove the old cache.',
  '',
  '### Fixed',
  '- A fix.',
].join('\n');

test('#590 parser starts each IMPORTANT bullet on its own line and joins wrapped source lines', () => {
  assert.equal(
    parseFullChangelog(BULLETED_IMPORTANT)[0].important,
    [
      'Before you upgrade:',
      '- Config moved: run hm config migrate once before the next launch.',
      '- Read the upgrade notes and restart every open session.',
      '- Remove the old cache.',
    ].join('\n'),
  );
});

test('#590 a blank quoted line ends the logical line in the IMPORTANT block', () => {
  const md = '## [1.0.0]\n> [!IMPORTANT]\n>\n> First paragraph\n> wraps here.\n>\n>\n> Second paragraph.\n>';
  assert.equal(parseFullChangelog(md)[0].important, 'First paragraph wraps here.\nSecond paragraph.');
});

for (const icons of ['unicode', 'ascii']) {
  test(`#590 each IMPORTANT bullet starts its own callout row (${icons})`, () => {
    withDisplay({ icons }, () => {
      const releases = parseFullChangelog(BULLETED_IMPORTANT);
      const wm = createWelcomeModalState({ mode: 'whats-new', whatsNew: { ...releases[0], releases } });
      const { text } = render(wm, 110, 40);
      const bar = icons === 'ascii' ? '|' : '│';
      // Drop the box border, then keep what follows the callout bar.
      const rows = text
        .split('\n')
        .map((l) => l.slice(1, -1).trim())
        .filter((l) => l.startsWith(`${bar} `))
        .map((l) => l.slice(2).trim());
      assert.deepEqual(rows, [
        'Before you upgrade:',
        '- Config moved: run hm config migrate once before the next launch.',
        '- Read the upgrade notes and restart every open session.',
        '- Remove the old cache.',
      ], text);
    });
  });
}

test('#590 numbered and + items in the IMPORTANT block keep their own lines', () => {
  const md = '## [1.0.0]\n> [!IMPORTANT]\n> Steps:\n> 1. Back up.\n> 2) Upgrade.\n> + Restart.';
  assert.equal(parseFullChangelog(md)[0].important, 'Steps:\n1. Back up.\n2) Upgrade.\n- Restart.');
});

test('#590 a wrapped source line starting with a number stays in its sentence', () => {
  const md = '## [1.0.0]\n> [!IMPORTANT]\n> Removed in version\n> 3. Upgrade now.';
  assert.equal(parseFullChangelog(md)[0].important, 'Removed in version 3. Upgrade now.');
});

for (const marker of ['- ', '12. ']) test(`#590 a wrapped IMPORTANT "${marker.trim()}" item hangs under its text`, () => {
  withDisplay({ icons: 'unicode' }, () => {
    const releases = parseFullChangelog(`## [1.0.0]\n> [!IMPORTANT]\n> ${marker}${'word '.repeat(30).trim()}`);
    const wm = createWelcomeModalState({ mode: 'whats-new', whatsNew: { ...releases[0], releases } });
    const { text } = render(wm, 60, 30);
    const rows = text.split('\n').filter((l) => l.includes('│ ') && l.includes('word'))
      .map((l) => l.slice(l.indexOf('│ ', 1) + 2));
    assert.ok(rows.length > 1, text);
    assert.ok(rows[0].startsWith(`${marker}word`), text);
    for (const row of rows.slice(1)) assert.ok(row.startsWith(`${' '.repeat(marker.length)}word`), text);
  });
});

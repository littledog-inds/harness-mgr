import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  fetchReleaseNotes,
  isTransientNotesFallback,
  parseLatestChangelogSection,
  readVersionCache,
  selectRecentNpmReleases,
  writeVersionCache,
} from '../../src/versions.js';
import { isolateWindowsCoordProfile } from '../helpers/coord-ancestors.js';
import { rmTemp } from '../helpers/rm-temp.js';

// Windows cache locks use the account profile even with a private cacheDir.
test.beforeEach(isolateWindowsCoordProfile);

test('#524: transient release-note failures are never written to version-cache.json and poisoned entries are ignored on read', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-notes-524-'));
  try {
    const cacheOpts = { cacheDir: tempRoot };
    const harness = {
      id: 'codex',
      name: 'Codex CLI',
      vendor: 'OpenAI',
      githubRepo: 'openai/codex',
      homepage: 'https://github.com/openai/codex',
      latestSource: { type: 'npm', pkg: '@openai/codex' },
    };

    // 1. All network fetches fail -> transient fallback returned, NEVER written to version-cache.json
    const failed = await fetchReleaseNotes(harness, {
      ...cacheOpts,
      fetchJson: async () => null,
      fetchText: async () => null,
    });
    assert.equal(isTransientNotesFallback(failed), true);
    assert.match(failed.body, /Could not fetch release notes right now/);
    const cacheAfterFail = readVersionCache(cacheOpts);
    assert.equal(Object.hasOwn(cacheAfterFail, 'notes:codex'), false, 'transient failure must never be cached');

    // 2. Pre-existing poisoned cache entry is ignored on read and refreshed live
    writeVersionCache(
      {
        ...cacheAfterFail,
        'notes:codex': {
          ts: Date.now(),
          data: {
            source: 'OpenAI',
            version: '0.175.0',
            publishedAt: null,
            url: 'https://github.com/openai/codex',
            body: 'Could not fetch release notes right now (check network or visit https://github.com/openai/codex).',
          },
        },
      },
      cacheOpts
    );

    assert.equal(readVersionCache(cacheOpts)['notes:codex']?.data?.version, '0.175.0');
    const recovered = await fetchReleaseNotes(harness, {
      ...cacheOpts,
      fetchJson: async (url) => {
        if (new URL(url).hostname === 'api.github.com') {
          return {
            tag_name: 'v0.176.0',
            published_at: '2026-12-10T10:00:00Z',
            html_url: 'https://github.com/openai/codex/releases/tag/v0.176.0',
            body: 'Fresh release notes',
          };
        }
        return null;
      },
      fetchText: async () => null,
    });
    assert.equal(recovered.version, 'v0.176.0');
    assert.equal(recovered.body, 'Fresh release notes');
    assert.equal(readVersionCache(cacheOpts)['notes:codex']?.data?.version, 'v0.176.0');
  } finally {
    rmTemp(tempRoot);
  }
});

test('#524: Claude Code release notes fall back cleanly to raw GitHub CHANGELOG.md when GitHub Releases API fails', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-claude-notes-524-'));
  try {
    const claude = {
      id: 'claude',
      name: 'Claude Code',
      vendor: 'Anthropic',
      githubRepo: 'anthropics/claude-code',
      homepage: 'https://code.claude.com',
      latestSource: { type: 'npm', pkg: '@anthropic-ai/claude-code' },
    };

    const sampleChangelog = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '- Work in progress',
      '',
      '## 2.1.341 - 2026-12-09',
      '- Added native `--effort` flag support',
      '- Improved sandbox reliability',
      '',
      '## 2.1.340',
      '- Older entry that must not be included',
    ].join('\n');

    const parsed = parseLatestChangelogSection(sampleChangelog);
    assert.equal(parsed?.version, '2.1.341');
    assert.equal(parsed?.publishedAt, '2026-12-09');
    assert.match(parsed?.body || '', /Added native `--effort`/);
    assert.doesNotMatch(parsed?.body || '', /Older entry/);

    const seenUrls = [];
    const notes = await fetchReleaseNotes(claude, {
      cacheDir: tempRoot,
      fetchJson: async (url) => {
        seenUrls.push(url);
        return null; // Simulate GitHub API 403 / rate-limit
      },
      fetchText: async (url) => {
        seenUrls.push(url);
        assert.equal(url, 'https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md');
        return sampleChangelog;
      },
    });

    assert.equal(notes.source, 'GitHub CHANGELOG (anthropics/claude-code)');
    assert.equal(notes.version, '2.1.341');
    assert.equal(notes.publishedAt, '2026-12-09');
    assert.equal(notes.url, 'https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md');
    assert.match(notes.body, /Improved sandbox reliability/);
    assert.equal(seenUrls.some((u) => new URL(u).hostname === 'registry.npmjs.org'), false, 'should not need slow npm packument once CHANGELOG.md succeeds');
  } finally {
    rmTemp(tempRoot);
  }
});

test('#524: npm release listing filters prerelease/platform tags and respects --ascii (including cached reads)', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-npm-notes-524-'));
  try {
    const timeMap = {
      created: '2025-01-01T00:00:00Z',
      modified: '2026-12-10T00:00:00Z',
      '0.173.0': '2026-12-01T00:00:00Z',
      '0.174.0': '2026-12-05T00:00:00Z',
      '0.175.0': '2026-12-08T00:00:00Z',
      '0.176.0-alpha.1': '2026-12-09T01:00:00Z',
      '0.176.0-alpha.1-win32-arm64': '2026-12-09T01:01:00Z',
      '0.176.0-alpha.1-darwin-arm64': '2026-12-09T01:02:00Z',
      '0.176.0-alpha.1-darwin-x64': '2026-12-09T01:03:00Z',
      '0.176.0-alpha.1-linux-x64': '2026-12-09T01:04:00Z',
      '0.176.0-alpha.1-linux-arm64': '2026-12-09T01:05:00Z',
      '0.176.0-alpha.2': '2026-12-10T01:00:00Z',
      '0.176.0-alpha.2-win32-x64': '2026-12-10T01:01:00Z',
    };

    const recent = selectRecentNpmReleases(timeMap, { limit: 8 });
    assert.deepEqual(recent, [
      ['0.175.0', '2026-12-08'],
      ['0.174.0', '2026-12-05'],
      ['0.173.0', '2026-12-01'],
    ]);

    // When a package only has prereleases, platform builds are still excluded
    const prereleaseOnly = selectRecentNpmReleases({
      '0.1.0-beta.1': '2026-12-01T00:00:00Z',
      '0.1.0-beta.1-darwin-arm64': '2026-12-01T00:01:00Z',
      '0.1.0-beta.2': '2026-12-02T00:00:00Z',
    });
    assert.deepEqual(prereleaseOnly, [
      ['0.1.0-beta.2', '2026-12-02'],
      ['0.1.0-beta.1', '2026-12-01'],
    ]);

    const codex = {
      id: 'codex',
      name: 'Codex CLI',
      vendor: 'OpenAI',
      githubRepo: 'openai/codex',
      homepage: 'https://github.com/openai/codex',
      latestSource: { type: 'npm', pkg: '@openai/codex' },
    };

    const unicodeNotes = await fetchReleaseNotes(codex, {
      cacheDir: tempRoot,
      ascii: false,
      fetchJson: async (url) => {
        if (url.includes('registry.npmjs.org/@openai%2Fcodex')) {
          return {
            description: 'OpenAI Codex CLI',
            homepage: 'https://github.com/openai/codex',
            'dist-tags': { latest: '0.175.0' },
            time: timeMap,
          };
        }
        return null;
      },
      fetchText: async () => null,
    });
    assert.match(unicodeNotes.body, /• v0\.175\.0/);
    assert.doesNotMatch(unicodeNotes.body, /alpha|win32|darwin|linux/);

    const stored = readVersionCache({ cacheDir: tempRoot })['notes:codex'];
    assert.equal(stored?.data?.body, unicodeNotes.body, 'persist the Unicode notes before the ASCII cache hit');

    // Cached read with ascii: true must convert bullets cleanly to ASCII `-`
    const asciiCached = await fetchReleaseNotes(codex, {
      cacheDir: tempRoot,
      ascii: true,
      fetchJson: async () => {
        throw new Error('should serve from cache');
      },
      fetchText: async () => {
        throw new Error('should serve from cache');
      },
    });
    assert.match(asciiCached.body, / {2}- v0\.175\.0/);
    assert.equal(asciiCached.body.includes('•'), false, 'ASCII mode must not leak Unicode bullets');
  } finally {
    rmTemp(tempRoot);
  }
});

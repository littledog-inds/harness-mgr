import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  computeLineDiff,
  renderSideBySideDiff,
  renderUnifiedDiff,
  compareFilesRedacted,
  redactSecretsText,
} from '../../src/diff.js';
import {
  parseSkillFrontmatter,
  scanHooksAndPlugins,
  scanEcosystem,
  previewEcosystemItem,
} from '../../src/ecosystem.js';
import {
  ECOSYSTEM_SECTIONS,
  getEcosystemItems,
  getEcosystemHarnesses,
  buildEcosystemSectionRail,
  buildEcosystemMasterPanel,
  buildEcosystemInspectorPanel,
  buildEcosystemActionMenu,
} from '../../src/tui/ecosystem.js';
import { stripAnsi, theme, visibleLength, setColorEnabled, setIconMode } from '../../src/ansi.js';
import { renderDiffModal } from '../../src/tui/modals.js';
import { renderFrame, createInitialTuiState } from '../../src/tui.js';
import { checkEcosystemHealth, runDoctorDiagnostics } from '../../src/doctor.js';
import { filterDoctorItemsByCategory, buildDoctorMasterPanel } from '../../src/tui/doctor.js';
import { rmTemp } from '../helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempSandbox(prefix = 'hm-eco-adv-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, homeDir, cwd };
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

test('#84 diff: computeLineDiff handles identical, added, removed, modified, CRLF, large inputs, and truncation caps', () => {
  // Identical with CRLF vs LF normalization
  const same = computeLineDiff('alpha\r\nbeta\r\ngamma\r\n', 'alpha\nbeta\ngamma\n');
  assert.equal(same.identical, true);
  assert.equal(same.truncated, false);
  assert.deepEqual(same.stats, { added: 0, removed: 0, modified: 0, unchanged: 3 });
  assert.equal(same.hunks.length, 0);

  // Added lines
  const added = computeLineDiff('one\ntwo\n', 'one\ntwo\nthree\nfour\n');
  assert.equal(added.identical, false);
  assert.equal(added.stats.added, 2);
  assert.equal(added.stats.removed, 0);
  assert.equal(added.stats.modified, 0);
  assert.equal(added.stats.unchanged, 2);
  assert.ok(added.hunks.length >= 1);

  // Removed lines
  const removed = computeLineDiff('one\ntwo\nthree\n', 'one\nthree\n');
  assert.equal(removed.identical, false);
  assert.equal(removed.stats.removed, 1);
  assert.equal(removed.stats.added, 0);
  assert.equal(removed.stats.modified, 0);
  assert.equal(removed.stats.unchanged, 2);

  // Modified lines
  const modified = computeLineDiff('header\nold line\nfooter\n', 'header\nnew line\nfooter\n');
  assert.equal(modified.identical, false);
  assert.equal(modified.stats.modified, 1);
  assert.equal(modified.stats.added, 0);
  assert.equal(modified.stats.removed, 0);
  assert.equal(modified.stats.unchanged, 2);

  // Large diff (>400,000 m*n product) uses bounded linear fallback quickly
  const leftLarge = Array.from({ length: 700 }, (_, i) => `left-line-${i}`).join('\n');
  const rightLarge = Array.from({ length: 700 }, (_, i) => (i % 50 === 0 ? `left-line-${i}` : `right-line-${i}`)).join('\n');
  const startMs = Date.now();
  const largeDiff = computeLineDiff(leftLarge, rightLarge);
  const elapsedMs = Date.now() - startMs;
  assert.equal(largeDiff.identical, false);
  assert.equal(largeDiff.truncated, false);
  assert.ok(elapsedMs < 3000, `Large diff should complete quickly via linear fallback, took ${elapsedMs}ms`);
  assert.ok(largeDiff.stats.unchanged >= 14, 'Anchor lines should be matched in linear fallback');

  // Truncation cap on > 2000 lines
  const over2kLeft = Array.from({ length: 2250 }, (_, i) => `L${i}`).join('\n');
  const over2kRight = Array.from({ length: 2250 }, (_, i) => `R${i}`).join('\n');
  const cappedLines = computeLineDiff(over2kLeft, over2kRight);
  assert.equal(cappedLines.truncated, true);
  assert.equal(cappedLines.identical, false);

  // Byte truncation cap
  const overBytes = computeLineDiff('x'.repeat(200), 'y'.repeat(200), { maxBytes: 64 });
  assert.equal(overBytes.truncated, true);
});

test('#84 diff: renderSideBySideDiff (W>=100), auto-unified fallback (W<100), --ascii, changesOnly hunks, and width bounds', () => {
  const left = [
    'line 1',
    'line 2',
    'line 3',
    'line 4',
    'line 5',
    'line 6',
    'line 7',
    'line 8',
    'old target',
    'line 10',
    'removed tail',
    'line 12',
  ].join('\n');
  const right = [
    'line 1',
    'line 2',
    'line 3',
    'line 4',
    'line 5',
    'line 6',
    'line 7',
    'line 8',
    'new target',
    'line 10',
    'line 12',
    'added end',
  ].join('\n');
  const diff = computeLineDiff(left, right);

  // Side-by-side at width=120
  const sbs = renderSideBySideDiff(diff, {
    width: 120,
    leftLabel: 'Global SKILL.md',
    rightLabel: 'Workspace SKILL.md',
    changesOnly: false,
    ascii: false,
  });
  assert.ok(sbs.length > 0);
  for (const line of sbs) {
    assert.ok(visibleLength(line) <= 120, `Side-by-side line overflowed width 120: ${visibleLength(line)}`);
  }
  const sbsPlain = stripAnsi(sbs.join('\n'));
  assert.ok(sbsPlain.includes('Global SKILL.md'));
  assert.ok(sbsPlain.includes('Workspace SKILL.md'));
  assert.ok(sbsPlain.includes('~'), 'Modified row should render ~ gutter marker');
  assert.ok(sbsPlain.includes('-'), 'Removed row should render - gutter marker');
  assert.ok(sbsPlain.includes('+'), 'Added row should render + gutter marker');

  // ASCII mode: no Unicode box chars
  const sbsAscii = renderSideBySideDiff(diff, {
    width: 110,
    leftLabel: 'Left',
    rightLabel: 'Right',
    ascii: true,
  });
  for (const line of sbsAscii) {
    assert.ok(visibleLength(line) <= 110, `ASCII side-by-side overflowed 110: ${visibleLength(line)}`);
    const plain = stripAnsi(line);
    assert.ok(!/[│─┼]/.test(plain), `ASCII mode must not contain Unicode box chars: ${plain}`);
  }
  assert.ok(stripAnsi(sbsAscii.join('\n')).includes('|'), 'ASCII side-by-side should use | divider');

  // Changes-only hunks omit distant context lines
  const sbsChanges = renderSideBySideDiff(diff, {
    width: 112,
    leftLabel: 'Left',
    rightLabel: 'Right',
    changesOnly: true,
    contextLines: 1,
  });
  const sbsChangesPlain = stripAnsi(sbsChanges.join('\n'));
  assert.ok(!sbsChangesPlain.includes('line 1\n') && !sbsChangesPlain.includes('line 2'), 'Changes-only should omit distant unchanged lines');
  assert.ok(sbsChangesPlain.includes('old target') && sbsChangesPlain.includes('new target'));
  assert.ok(sbsChangesPlain.includes('@@'), 'Changes-only should emit hunk markers');

  // Automatic unified fallback when width < 100
  const narrow = renderSideBySideDiff(diff, {
    width: 80,
    leftLabel: 'global.md',
    rightLabel: 'local.md',
    changesOnly: true,
    contextLines: 2,
  });
  const narrowPlain = stripAnsi(narrow.join('\n'));
  assert.ok(narrowPlain.includes('--- global.md'), 'Width < 100 must auto-fallback to unified diff');
  assert.ok(narrowPlain.includes('+++ local.md'));
  assert.ok(narrowPlain.includes('@@'));
  assert.ok(narrowPlain.includes('-old target'));
  assert.ok(narrowPlain.includes('+new target'));
  for (const line of narrow) {
    assert.ok(visibleLength(line) <= 80, `Unified fallback overflowed width 80: ${visibleLength(line)}`);
  }

  // Explicit renderUnifiedDiff with width cap
  const uni = renderUnifiedDiff(diff, { width: 64, leftLabel: 'a.txt', rightLabel: 'b.txt' });
  for (const line of uni) {
    assert.ok(visibleLength(line) <= 64, `renderUnifiedDiff overflowed width 64: ${visibleLength(line)}`);
  }

  // NO_COLOR mode emits zero ANSI escapes while remaining readable with gutter markers
  setColorEnabled(false);
  try {
    const mono = renderSideBySideDiff(diff, { width: 104, leftLabel: 'L', rightLabel: 'R', ascii: true });
    for (const line of mono) {
      assert.equal(line.includes('\x1b['), false, `NO_COLOR diff must not emit ANSI escapes: ${line}`);
      assert.ok(visibleLength(line) <= 104);
    }
    const monoAll = mono.join('\n');
    assert.ok(monoAll.includes('~') && monoAll.includes('+') && monoAll.includes('-'));
  } finally {
    setColorEnabled(true);
  }
});

test('#84 diff: compareFilesRedacted uses bounded single-FD reads and redacts secrets before diffing', () => {
  const { root } = makeTempSandbox('hm-diff-redact-');
  try {
    const fakeOpenAiKey = ['sk', 'proj', 'AbCdEfGhIjKlMnOpQrStUvWxYz012345'].join('-');
    const fakeGhToken = ['ghp', '1234567890abcdef1234567890abcdef1234'].join('_');
    const fakeJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ0ZXN0In0', 'sig1234567890'].join('.');
    const fakeBearer = ['Bearer', fakeJwt].join(' ');
    const fakeCredUrl = `https://deploy:${['my', 'super', 'pass'].join('_')}@api.example.test/v1`;

    const leftFile = path.join(root, 'left.txt');
    const rightFile = path.join(root, 'right.txt');
    writeFileEnsure(
      leftFile,
      [
        'mode: dev',
        `OPENAI_API_KEY=${fakeOpenAiKey}`,
        `Authorization: ${fakeBearer}`,
        `endpoint: ${fakeCredUrl}`,
      ].join('\n')
    );
    writeFileEnsure(
      rightFile,
      [
        'mode: prod',
        `GITHUB_TOKEN=${fakeGhToken}`,
        `Authorization: ${fakeBearer}`,
        `endpoint: ${fakeCredUrl}`,
      ].join('\n')
    );

    const res = compareFilesRedacted(leftFile, rightFile);
    assert.equal(res.ok, true);
    assert.equal(res.identical, false);

    const rendered = stripAnsi(
      renderSideBySideDiff(res, { width: 120, leftLabel: 'left', rightLabel: 'right' }).join('\n')
    );
    const unified = stripAnsi(renderUnifiedDiff(res, { width: 90 }).join('\n'));
    const combined = `${rendered}\n${unified}\n${JSON.stringify(res.ops)}`;

    assert.equal(combined.includes(fakeOpenAiKey), false, 'OpenAI key must be redacted before diff');
    assert.equal(combined.includes(fakeGhToken), false, 'GitHub token must be redacted before diff');
    assert.equal(combined.includes('sig1234567890'), false, 'JWT Bearer token must be redacted before diff');
    assert.equal(combined.includes('my_super_pass'), false, 'URL password must be redacted before diff');
    assert.ok(combined.includes('REDACTED'), 'Redaction markers should appear in diff');

    // Missing file fails cleanly without throwing
    const missingRes = compareFilesRedacted(path.join(root, 'nope.txt'), rightFile);
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.leftOk, false);
    assert.equal(missingRes.rightOk, true);

    // redactSecretsText handles CLI flag tokens too
    const redactedCmd = redactSecretsText(`curl --token=${['tok', 'secret', '99887766'].join('_')} https://example.test`);
    assert.equal(redactedCmd.includes('tok_secret_99887766'), false);
    assert.ok(redactedCmd.includes('REDACTED'));
  } finally {
    rmTemp(root);
  }
});

test('#81 ecosystem: content-hash duplicate detection distinguishes identical copies vs customized overrides', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-eco-dup-');
  try {
    // 1. Identical global + workspace skill (CRLF vs LF must hash identically)
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'same-skill', 'SKILL.md'),
      '---\r\nname: same-skill\r\ndescription: Shared workflow\r\n---\r\n# Same Body\r\n'
    );
    writeFileEnsure(
      path.join(cwd, '.claude', 'skills', 'same-skill', 'SKILL.md'),
      '---\nname: same-skill\ndescription: Shared workflow\n---\n# Same Body\n'
    );

    // 2. Customized workspace override skill (differing content hash)
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'override-skill', 'SKILL.md'),
      '---\nname: override-skill\ndescription: Global version\n---\n# Global Instructions\n'
    );
    writeFileEnsure(
      path.join(cwd, '.claude', 'skills', 'override-skill', 'SKILL.md'),
      '---\nname: override-skill\ndescription: Project-specific override\n---\n# Workspace Custom Instructions\n'
    );

    // 3. Unique single-copy skill
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'solo-skill', 'SKILL.md'),
      '---\nname: solo-skill\ndescription: Only one copy\n---\n# Solo\n'
    );

    // 4. Multi-copy rules: identical CLAUDE.md and modified AGENTS.md
    writeFileEnsure(path.join(homeDir, '.claude', 'CLAUDE.md'), '# Global Rules\r\nAlways test.\r\n');
    writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Global Rules\nAlways test.\n');
    writeFileEnsure(path.join(homeDir, '.agents', 'AGENTS.md'), '# Global Agents\nDefault.\n');
    writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Workspace Agents\nCustom project rule.\n');

    const eco = scanEcosystem({ homeDir, cwd, pathEnv: '' });

    const sameSkill = eco.skills.find((s) => s.name === 'same-skill');
    assert.ok(sameSkill, 'Expected same-skill');
    assert.match(sameSkill.contentHash, /^[a-f0-9]{64}$/);
    assert.equal(sameSkill.copyHashes.length, 2);
    assert.equal(sameSkill.copyHashes[0].hash, sameSkill.copyHashes[1].hash);
    assert.equal(sameSkill.duplicateStatus, 'identical');
    assert.equal(sameSkill.isIdenticalDuplicate, true);
    assert.equal(sameSkill.isOverride, false);

    const overrideSkill = eco.skills.find((s) => s.name === 'override-skill');
    assert.ok(overrideSkill, 'Expected override-skill');
    assert.match(overrideSkill.contentHash, /^[a-f0-9]{64}$/);
    assert.equal(overrideSkill.copyHashes.length, 2);
    assert.notEqual(overrideSkill.copyHashes[0].hash, overrideSkill.copyHashes[1].hash);
    assert.equal(overrideSkill.duplicateStatus, 'override');
    assert.equal(overrideSkill.isIdenticalDuplicate, false);
    assert.equal(overrideSkill.isOverride, true);

    const soloSkill = eco.skills.find((s) => s.name === 'solo-skill');
    assert.ok(soloSkill, 'Expected solo-skill');
    assert.equal(soloSkill.duplicateStatus, 'unique');
    assert.equal(soloSkill.isIdenticalDuplicate, false);
    assert.equal(soloSkill.isOverride, false);

    // Rules content-hash duplicate detection
    const claudeRules = eco.rules.filter((r) => r.fileName === 'CLAUDE.md');
    assert.equal(claudeRules.length, 2);
    for (const r of claudeRules) {
      assert.equal(r.duplicateStatus, 'identical');
      assert.equal(r.isIdenticalDuplicate, true);
      assert.equal(r.isOverride, false);
      assert.equal(r.copyHashes.length, 2);
    }

    const agentsRules = eco.rules.filter((r) => r.fileName === 'AGENTS.md');
    assert.equal(agentsRules.length, 2);
    for (const r of agentsRules) {
      assert.equal(r.duplicateStatus, 'override');
      assert.equal(r.isIdenticalDuplicate, false);
      assert.equal(r.isOverride, true);
      assert.equal(r.copyHashes.length, 2);
    }

    // TUI Ecosystem badges & Inspector summary
    const state = { ecosystem: eco, tabFilter: { ecosystem: 'all' }, tabSort: { ecosystem: 'type' } };
    const rows = getEcosystemItems(state);
    const sameRow = rows.find((r) => r.kind === 'skill' && r.name === 'same-skill');
    const overrideRow = rows.find((r) => r.kind === 'skill' && r.name === 'override-skill');

    assert.equal(sameRow.hasIssue, true, 'Identical redundant duplicate should surface as an issue');
    assert.equal(overrideRow.hasIssue, false, 'Customized override must NOT be treated as a broken/redundant issue');

    const masterAll = stripAnsi(buildEcosystemMasterPanel(state, 100, 18).join('\n'));
    assert.ok(masterAll.includes('dup (identical)'), `Master panel should show dup (identical) badge:\n${masterAll}`);
    assert.ok(masterAll.includes('override (modified)'), `Master panel should show override (modified) badge:\n${masterAll}`);

    const sameInspector = stripAnsi(buildEcosystemInspectorPanel(state, sameRow, 64, 40).join('\n'));
    assert.ok(
      sameInspector.includes('Matching SKILL.md across 2 locations'),
      `Inspector for identical skill should show dedupe summary:\n${sameInspector}`
    );
    const cap = (key) => stripAnsi(theme.keyCap(key));
    assert.ok(sameInspector.includes(`${cap('Enter')} actions`), sameInspector);
    assert.ok(!sameInspector.includes(cap('d')), 'd is only a shell profile diff');

    const overrideInspector = stripAnsi(buildEcosystemInspectorPanel(state, overrideRow, 64, 40).join('\n'));
    assert.ok(
      overrideInspector.includes('Customized override'),
      `Inspector for override skill should show customized override summary:\n${overrideInspector}`
    );
    assert.ok(overrideInspector.includes(cap('v')), `Inspector for override skill should mention [v] to view diff:\n${overrideInspector}`);

    // Rule Inspector also shows match/override summary
    const wsAgentsRow = rows.find((r) => r.kind === 'rule' && r.rule?.fileName === 'AGENTS.md' && r.rule?.scope === 'workspace');
    const ruleInsp = stripAnsi(buildEcosystemInspectorPanel(state, wsAgentsRow, 64, 22).join('\n'));
    assert.ok(ruleInsp.includes('Customized override'), `Rule inspector should show override summary:\n${ruleInsp}`);
  } finally {
    rmTemp(root);
  }
});

test('#82 ecosystem: SKILL.md frontmatter version/metadata/provenance & lockfile extraction + clean UI rendering', () => {
  // Top-level version + author + source
  const fmTop = parseSkillFrontmatter(
    [
      '---',
      'name: release-helper',
      'version: "1.4.2"',
      'author: Jane Dev',
      'source: github:acme/release-helper',
      'description: Automates releases.',
      '---',
      '# Body',
    ].join('\n')
  );
  assert.equal(fmTop.name, 'release-helper');
  assert.equal(fmTop.version, '1.4.2');
  assert.equal(fmTop.author, 'Jane Dev');
  assert.equal(fmTop.source, 'github:acme/release-helper');

  // Nested metadata.version + metadata.author
  const fmNested = parseSkillFrontmatter(
    [
      '---',
      'name: nested-skill',
      'description: Uses metadata block.',
      'metadata:',
      '  version: 2.0.1-beta.1',
      '  author: Core Team',
      '  source: registry/core',
      '---',
      '# Body',
    ].join('\n')
  );
  assert.equal(fmNested.version, '2.0.1-beta.1');
  assert.equal(fmNested.author, 'Core Team');
  assert.equal(fmNested.source, 'registry/core');

  // Unversioned skill
  const fmPlain = parseSkillFrontmatter('---\nname: bare-skill\ndescription: No version.\n---\n');
  assert.equal(fmPlain.version, null);

  // Lockfile provenance (.skills-lock.json) + corrupt lockfile resilience
  const { root, homeDir, cwd } = makeTempSandbox('hm-eco-ver-');
  try {
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'locked-skill', 'SKILL.md'),
      '---\nname: locked-skill\ndescription: Version comes from lockfile.\n---\n# Locked\n'
    );
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'frontmatter-skill', 'SKILL.md'),
      '---\nname: frontmatter-skill\nversion: 1.2.3\ndescription: Version from frontmatter.\n---\n# FM\n'
    );
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'unversioned-skill', 'SKILL.md'),
      '---\nname: unversioned-skill\ndescription: Plain skill.\n---\n# Plain\n'
    );
    writeFileEnsure(
      path.join(homeDir, '.agents', '.skills-lock.json'),
      JSON.stringify({
        skills: {
          'locked-skill': { version: '3.1.0', source: 'acme/skills-pack' },
        },
      })
    );
    // Corrupt workspace lockfile must never throw
    writeFileEnsure(path.join(cwd, 'skills-lock.json'), '{not valid json');

    const eco = scanEcosystem({ homeDir, cwd, pathEnv: '' });
    const locked = eco.skills.find((s) => s.name === 'locked-skill');
    const fmSkill = eco.skills.find((s) => s.name === 'frontmatter-skill');
    const bare = eco.skills.find((s) => s.name === 'unversioned-skill');

    assert.equal(locked.installedVersion, '3.1.0');
    assert.equal(locked.lockSource, 'acme/skills-pack');
    assert.equal(fmSkill.version, '1.2.3');
    assert.equal(bare.version, null);

    // Render in Ecosystem UI — shows v1.2.3 / v3.1.0 and NEVER leaks undefined
    const state = { ecosystem: eco, tabFilter: { ecosystem: 'skill' }, tabSort: { ecosystem: 'name' } };
    const panel = stripAnsi(buildEcosystemMasterPanel(state, 96, 16).join('\n'));
    assert.ok(panel.includes('v1.2.3'), `Skill list should show v1.2.3:\n${panel}`);
    assert.ok(panel.includes('v3.1.0'), `Skill list should show v3.1.0:\n${panel}`);
    assert.equal(panel.includes('undefined'), false, `Skill list must never leak undefined:\n${panel}`);

    const items = getEcosystemItems(state);
    const fmRow = items.find((i) => i.name === 'frontmatter-skill');
    const bareRow = items.find((i) => i.name === 'unversioned-skill');
    const fmInsp = stripAnsi(buildEcosystemInspectorPanel(state, fmRow, 56, 18).join('\n'));
    const bareInsp = stripAnsi(buildEcosystemInspectorPanel(state, bareRow, 56, 18).join('\n'));
    assert.ok(fmInsp.includes('v1.2.3'), `Inspector should display v1.2.3:\n${fmInsp}`);
    assert.equal(bareInsp.includes('undefined'), false, `Inspector must never leak undefined:\n${bareInsp}`);
  } finally {
    rmTemp(root);
  }
});

test('#83 ecosystem: scanHooksAndPlugins inspects multi-harness hooks/plugins/commands/agents with broken-script detection & secret redaction', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-eco-hooks-');
  try {
    const existingScript = path.join(cwd, 'scripts', 'ok-hook.mjs');
    const missingScript = path.join(cwd, 'scripts', 'missing-hook.mjs');
    writeFileEnsure(existingScript, 'console.log("ok");\n');

    const fakeHookToken = ['sk', 'live', '9876543210abcdef98765432'].join('-');
    const fakeCodexSecret = ['sk', 'ant', 'secretvalue1234567890abcdef'].join('-');

    // 1. Claude Code global settings.json (hooks, enabledPlugins, statusLine)
    writeFileEnsure(
      path.join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [
                { type: 'command', command: `node "${existingScript}" --api-key=${fakeHookToken}` },
                { type: 'command', command: `node "${missingScript}"` },
              ],
            },
          ],
          Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }],
        },
        enabledPlugins: {
          'superpowers@official': true,
          'disabled-plug@local': false,
        },
        statusLine: { type: 'command', command: `node "${existingScript}"` },
      })
    );

    // 2. Claude Code custom commands & agents (global + workspace)
    writeFileEnsure(path.join(homeDir, '.claude', 'commands', 'ship.md'), '# Ship command\n');
    writeFileEnsure(path.join(cwd, '.claude', 'commands', 'audit.md'), '# Audit command\n');
    writeFileEnsure(
      path.join(cwd, '.claude', 'agents', 'reviewer.md'),
      '---\nname: code-reviewer\ndescription: Reviews diffs.\n---\n# Reviewer\n'
    );

    // 3. Antigravity hooks/plugins/rules
    writeFileEnsure(
      path.join(homeDir, '.gemini', 'antigravity-cli', 'plugins', 'custom-ext.json'),
      '{"name":"custom-ext"}\n'
    );
    writeFileEnsure(
      path.join(homeDir, '.gemini', 'antigravity-cli', 'rules', 'global.md'),
      '# Global rule\n'
    );

    // 4. OpenCode plugins, agents, commands
    writeFileEnsure(
      path.join(homeDir, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({ plugin: ['opencode-bell'] })
    );
    writeFileEnsure(path.join(homeDir, '.config', 'opencode', 'agents', 'planner.md'), '# Planner\n');
    writeFileEnsure(path.join(homeDir, '.config', 'opencode', 'commands', 'fix.md'), '# Fix\n');

    // 5. Codex config.toml profiles & hooks (with secret that MUST NEVER leak!)
    writeFileEnsure(
      path.join(homeDir, '.codex', 'config.toml'),
      [
        `api_key = "${fakeCodexSecret}"`,
        'notify = ["node", "./scripts/ok-hook.mjs"]',
        '',
        '[profiles.fast]',
        'model = "o4-mini"',
        `bearer_token = "${fakeCodexSecret}"`,
      ].join('\n')
    );

    // 6. Cursor hooks.json & rules
    writeFileEnsure(
      path.join(cwd, '.cursor', 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: {
          beforeShellExecution: [{ command: `node "${missingScript}"` }],
        },
      })
    );
    writeFileEnsure(path.join(cwd, '.cursor', 'rules', 'style.mdc'), '# Cursor style rule\n');

    const hooks = scanHooksAndPlugins({ homeDir, cwd });
    assert.ok(hooks.length >= 10, `Expected rich multi-harness hooks inventory, got ${hooks.length}`);

    // Verify zero secret leakage anywhere in returned objects
    const serialized = JSON.stringify(hooks);
    assert.equal(serialized.includes(fakeHookToken), false, 'Hook API key must be redacted');
    assert.equal(serialized.includes(fakeCodexSecret), false, 'Codex TOML secrets must never be exposed');

    // Claude PreToolUse valid + broken hook
    const preHooks = hooks.filter((h) => h.harness === 'claude' && h.kind === 'hook' && h.event === 'PreToolUse');
    assert.equal(preHooks.length, 2);
    const okHook = preHooks.find((h) => !h.broken);
    const brokenClaudeHook = preHooks.find((h) => h.broken);
    assert.ok(okHook, 'Existing script hook should not be broken');
    assert.ok(okHook.command.includes('REDACTED'), 'Valid hook command should retain redacted placeholder');
    assert.ok(brokenClaudeHook, 'Missing script hook must be flagged broken: true');
    assert.ok(brokenClaudeHook.issue && brokenClaudeHook.issue.length > 0);

    // Claude enabledPlugins & statusLine
    assert.ok(hooks.some((h) => h.harness === 'claude' && h.kind === 'plugin' && h.name === 'superpowers@official' && h.enabled === true));
    assert.ok(hooks.some((h) => h.harness === 'claude' && h.kind === 'plugin' && h.name === 'disabled-plug@local' && h.enabled === false));
    assert.ok(hooks.some((h) => h.harness === 'claude' && h.kind === 'statusline' && h.name === 'statusLine' && !h.broken));

    // Claude commands & agents
    assert.ok(hooks.some((h) => h.harness === 'claude' && h.kind === 'command' && h.scope === 'Global'));
    assert.ok(hooks.some((h) => h.harness === 'claude' && h.kind === 'command' && h.scope === 'Workspace'));
    assert.ok(hooks.some((h) => h.harness === 'claude' && h.kind === 'agent' && h.name === 'code-reviewer'));

    // Antigravity, OpenCode, Codex, Cursor
    assert.ok(hooks.some((h) => h.harness === 'agy'));
    assert.ok(hooks.some((h) => h.harness === 'opencode' && h.kind === 'plugin' && h.name === 'opencode-bell'));
    assert.ok(hooks.some((h) => h.harness === 'opencode' && h.kind === 'agent'));
    assert.ok(hooks.some((h) => h.harness === 'opencode' && h.kind === 'command'));
    assert.ok(hooks.some((h) => h.harness === 'codex' && h.name.includes('fast')));
    assert.ok(hooks.some((h) => h.harness === 'cursor' && h.kind === 'hook' && h.event === 'beforeShellExecution' && h.broken === true));
    assert.ok(hooks.some((h) => h.harness === 'cursor' && h.event === 'rule'));

    // Included in scanEcosystem()
    const eco = scanEcosystem({ homeDir, cwd, pathEnv: '' });
    assert.ok(Array.isArray(eco.hooks) && eco.hooks.length === hooks.length);

    // TUI Ecosystem integration: Hooks & Plugins section, rail, master panel, Inspector, action menu
    const hookSection = ECOSYSTEM_SECTIONS.find((s) => s.id === 'hook');
    assert.deepEqual(hookSection, { id: 'hook', label: 'Hooks & Plugins', short: 'Hooks' });

    const state = { ecosystem: eco, tabFilter: { ecosystem: 'hook' }, tabSort: { ecosystem: 'type' } };
    const hookRows = getEcosystemItems(state);
    // Statuslines moved to their own Statuslines section (#667).
    assert.equal(hookRows.length, hooks.filter((h) => h.kind !== 'statusline').length);
    const statuslineRows = getEcosystemItems({ ...state, tabFilter: { ecosystem: 'statusline' } });
    assert.ok(statuslineRows.some((r) => r.kind === 'statusline' && r.harnessId === 'claude' && r.name === 'statusLine'));

    const issueRows = getEcosystemItems({ ...state, tabFilter: { ecosystem: 'issues' } });
    assert.ok(issueRows.some((r) => r.kind === 'hook' && r.hasIssue), 'Broken hooks must appear in Issues section');

    const ecoHarnesses = getEcosystemHarnesses(state);
    assert.ok(ecoHarnesses.includes('claude') && ecoHarnesses.includes('cursor'));

    // Rail renders Hooks & Plugins count
    const rail = buildEcosystemSectionRail(state, 26, 20, {});
    assert.equal(rail.length, 20);
    const railPlain = stripAnsi(rail.join('\n'));
    assert.ok(railPlain.includes('Hooks'), `Section rail should include Hooks section:\n${railPlain}`);

    // Master panel renders Hooks section within bounds
    setIconMode('unicode');
    setColorEnabled(true);
    const master = buildEcosystemMasterPanel(state, 96, 18, {});
    assert.equal(master.length, 18);
    for (const line of master) {
      assert.ok(visibleLength(line) <= 96, `Hooks master panel overflowed 96: ${visibleLength(line)}`);
    }

    // Inspector renders event, scope, harness, redacted command, and broken-script warning
    const brokenRow = hookRows.find((r) => r.hook?.broken && r.hook?.harness === 'claude');
    assert.ok(brokenRow);
    const insp = buildEcosystemInspectorPanel(state, brokenRow, 64, 22, {});
    const inspPlain = stripAnsi(insp.join('\n'));
    assert.ok(inspPlain.includes('PreToolUse'), `Inspector should show event:\n${inspPlain}`);
    assert.ok(inspPlain.includes('Global'), `Inspector should show scope:\n${inspPlain}`);
    assert.ok(inspPlain.includes('Claude Code'), `Inspector should show harness:\n${inspPlain}`);
    assert.ok(inspPlain.includes('Missing') || inspPlain.includes('broken'), `Inspector should show broken warning:\n${inspPlain}`);
    assert.equal(inspPlain.includes(fakeHookToken), false, 'Inspector must never leak secrets');

    // Action menu works for hook item
    const menu = buildEcosystemActionMenu(brokenRow, {});
    assert.ok(menu && menu.actions.length > 0);
  } finally {
    rmTemp(root);
  }
});

test('#84 tui: renderDiffModal & renderFrame render side-by-side (W>=100), auto-unified (W<100), hunks, and pairs cleanly', () => {
  const diffResult = computeLineDiff(
    ['# Title', 'line 1', 'line 2', 'line 3', 'line 4', 'old mid', 'line 6', 'line 7', 'line 8', 'line 9', 'old tail'].join('\n'),
    ['# Title', 'line 1', 'line 2', 'line 3', 'line 4', 'new mid', 'line 6', 'line 7', 'line 8', 'line 9', 'new tail', 'added end'].join('\n')
  );
  const dm = {
    title: 'Diff · my-skill',
    subtitle: 'skill · 3 locations',
    leftLabel: 'Global (SKILL.md)',
    rightLabel: 'Workspace (SKILL.md)',
    pairs: [
      { leftPath: '/a', rightPath: '/b', leftLabel: 'Global (SKILL.md)', rightLabel: 'Workspace (SKILL.md)' },
      { leftPath: '/a', rightPath: '/c', leftLabel: 'Global (SKILL.md)', rightLabel: 'Claude (SKILL.md)' },
    ],
    pairIndex: 0,
    diffResult,
    companionSummary: 'only in right: scripts/',
    mode: 'side-by-side',
    changesOnly: true,
    scrollOffset: 0,
  };

  setColorEnabled(false);
  setIconMode('ascii');
  const metaWide = {};
  const wideRows = renderDiffModal(dm, 124, 24, { meta: metaWide });
  assert.equal(wideRows.length, 24);
  for (const r of wideRows) {
    assert.equal(visibleLength(r), 124, `Wide diff modal row must match exact width 124 (got ${visibleLength(r)})`);
  }
  assert.equal(metaWide.effectiveMode, 'side-by-side');
  assert.ok(metaWide.hunkLineIndices.length >= 1, 'Expected hunk line offsets to be computed');
  const widePlain = stripAnsi(wideRows.join('\n'));
  assert.ok(widePlain.includes('Side-by-Side'));
  assert.ok(widePlain.includes('Pair 1/2'));
  assert.ok(widePlain.includes('Companion files: only in right: scripts/'));

  const metaNarrow = {};
  const narrowRows = renderDiffModal(dm, 84, 20, { meta: metaNarrow });
  assert.equal(narrowRows.length, 20);
  for (const r of narrowRows) {
    assert.equal(visibleLength(r), 84, `Narrow diff modal row must match exact width 84 (got ${visibleLength(r)})`);
  }
  assert.equal(narrowRows.length, 20);
  assert.equal(metaNarrow.effectiveMode, 'unified');
  assert.ok(stripAnsi(narrowRows.join('\n')).includes('Unified (narrow)'));

  // renderFrame integrates diffModal cleanly and populates hitMap metadata
  const state = createInitialTuiState({ tab: 3, diffModal: dm });
  const hitMap = {};
  // --ascii maps the title separator to 7-bit ASCII (#262); unicode mode keeps the middle dot.
  const asciiFrame = renderFrame(state, 128, 30, {});
  assert.ok(asciiFrame.includes('Diff | my-skill'));
  setIconMode('unicode');
  const frame = renderFrame(state, 128, 30, hitMap);
  assert.ok(frame.includes('Diff · my-skill'));
  assert.ok(Array.isArray(hitMap.diffModalHunkLines) && hitMap.diffModalHunkLines.length >= 1);
  setColorEnabled(true);
});

test('#81/#83 doctor: checkEcosystemHealth flags broken hooks, identical duplicate skills, and customized skill overrides', () => {
  const eco = {
    mcpServers: [],
    lsps: [],
    hooks: [
      {
        id: 'hook:claude:Global:PreToolUse:1',
        kind: 'hook',
        harness: 'claude',
        name: 'PreToolUse (Bash)',
        event: 'PreToolUse',
        scope: 'Global',
        path: '/home/u/.claude/settings.json',
        command: 'node /missing/check.js',
        enabled: true,
        broken: true,
        issue: 'Missing referenced script file: /missing/check.js',
      },
      {
        id: 'hook:claude:Global:Stop:1',
        kind: 'hook',
        harness: 'claude',
        name: 'Stop',
        event: 'Stop',
        scope: 'Global',
        path: '/home/u/.claude/settings.json',
        paths: ['/home/u/.claude/settings.json', '/repo/.claude/settings.json'],
        duplicateStatus: 'identical',
        enabled: true,
        broken: false,
        issue: null,
      },
    ],
    skills: [
      {
        name: 'dup-skill',
        scopes: ['Global', 'Claude'],
        paths: ['/home/u/.agents/skills/dup-skill/SKILL.md', '/home/u/.claude/skills/dup-skill/SKILL.md'],
        duplicateStatus: 'identical',
      },
      {
        name: 'custom-skill',
        scopes: ['Global', 'Workspace'],
        paths: ['/home/u/.agents/skills/custom-skill/SKILL.md', '/repo/.agents/skills/custom-skill/SKILL.md'],
        duplicateStatus: 'override',
      },
    ],
  };

  const health = checkEcosystemHealth(eco);
  assert.equal(health.brokenHooks.length, 1);
  assert.equal(health.duplicateSkills.length, 2);

  const kinds = new Set(health.items.map((it) => it.kind));
  assert.ok(kinds.has('hook-broken'));
  assert.ok(kinds.has('hook-duplicate'));
  assert.ok(kinds.has('skill-duplicate'));
  assert.ok(kinds.has('skill-override'));

  const hookItem = health.items.find((it) => it.kind === 'hook-broken');
  assert.equal(hookItem.severity, 'error');
  const dupItem = health.items.find((it) => it.kind === 'skill-duplicate');
  assert.equal(dupItem.severity, 'warn');
  const ovItem = health.items.find((it) => it.kind === 'skill-override');
  assert.equal(ovItem.severity, 'info');

  const ecoFiltered = filterDoctorItemsByCategory(health.items, 'ecosystem');
  assert.equal(ecoFiltered.length, 4);

  const diag = runDoctorDiagnostics({ harnesses: [], artifacts: [], ecosystem: eco, configFiles: [] });
  assert.ok(diag.items.some((it) => it.kind === 'hook-broken'));
  assert.ok(diag.items.some((it) => it.kind === 'skill-duplicate'));
  assert.ok(diag.items.some((it) => it.kind === 'skill-override'));

  const doctorState = { tabFilter: { doctor: 'ecosystem' }, tabSort: { doctor: 'severity' }, doctorDiagnostics: diag };
  const panel = buildDoctorMasterPanel(doctorState, 90, 16, {});
  const plain = stripAnsi(panel.join('\n'));
  assert.ok(plain.includes('hook') && plain.includes('skill'), `Doctor panel should render hook & skill badges:\n${plain}`);
});

test('#81/#82/#83/#84 cli: hm hooks [--json], hm skills, and hm skills --diff <name> work end-to-end with redaction', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-cli-w2b-');
  const fakeSecret = 'sk-' + 'proj-CliDiffSecretToken9988776655';
  try {
    // Seed a broken Claude hook
    writeFileEnsure(
      path.join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [{ type: 'command', command: `node ${path.join(homeDir, 'missing-guard.js')} --token=${fakeSecret}` }],
            },
          ],
        },
      })
    );

    // Seed identical multi-copy skill and diverged override skill with secret
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'same-skill', 'SKILL.md'),
      '---\nname: same-skill\nversion: 1.0.0\ndescription: Identical skill\n---\nSame body\n'
    );
    writeFileEnsure(
      path.join(homeDir, '.claude', 'skills', 'same-skill', 'SKILL.md'),
      '---\nname: same-skill\nversion: 1.0.0\ndescription: Identical skill\n---\nSame body\n'
    );
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'diff-skill', 'SKILL.md'),
      '---\nname: diff-skill\nversion: 2.1.0\ndescription: Diverged skill\n---\nLine A\nOriginal guidance\n'
    );
    writeFileEnsure(
      path.join(cwd, '.agents', 'skills', 'diff-skill', 'SKILL.md'),
      `---\nname: diff-skill\nversion: 2.1.0\ndescription: Diverged skill\n---\nLine A\nCustom local override KEY=${fakeSecret}\n`
    );

    const env = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      XDG_CONFIG_HOME: path.join(homeDir, '.config'),
      XDG_CACHE_HOME: path.join(homeDir, '.cache'),
      NO_COLOR: '1',
    };
    const runHm = (args) =>
      execFileSync(process.execPath, [BIN_PATH, ...args], {
        cwd,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });

    // hm hooks --json
    const hooksJson = JSON.parse(runHm(['hooks', '--json']));
    assert.ok(Array.isArray(hooksJson) && hooksJson.length >= 1);
    const brokenHook = hooksJson.find((h) => h.harness === 'claude' && h.event === 'PreToolUse');
    assert.ok(brokenHook && brokenHook.broken === true);
    assert.equal(JSON.stringify(hooksJson).includes(fakeSecret), false, 'hm hooks --json must redact secrets');

    // hm hooks (human output)
    const hooksHuman = runHm(['hooks']);
    assert.ok(hooksHuman.includes('PreToolUse'));
    assert.ok(hooksHuman.includes('broken'));
    assert.equal(hooksHuman.includes(fakeSecret), false, 'hm hooks must redact secrets');

    // hm skills (shows versions + identical/override)
    const skillsHuman = runHm(['skills']);
    assert.ok(skillsHuman.includes('diff-skill'));
    assert.ok(skillsHuman.includes('v2.1.0'));
    assert.ok(skillsHuman.includes('override'));
    assert.ok(skillsHuman.includes('identical'));

    // hm skills --diff diff-skill (diverged, redacted)
    const diffOut = runHm(['skills', '--diff', 'diff-skill']);
    assert.ok(diffOut.includes('--- '));
    assert.ok(diffOut.includes('+++ '));
    assert.ok(diffOut.includes('-Original guidance'));
    assert.ok(diffOut.includes('+Custom local override'));
    assert.equal(diffOut.includes(fakeSecret), false, 'hm skills --diff must never leak secrets');

    // hm skills --diff diff-skill --json
    const diffJson = JSON.parse(runHm(['skills', '--diff', 'diff-skill', '--json']));
    assert.equal(diffJson.ok, true);
    assert.equal(diffJson.identical, false);
    assert.equal(diffJson.skill, 'diff-skill');
    assert.equal(diffJson.unifiedDiff.includes(fakeSecret), false);

    // hm skills --diff same-skill (matching banner)
    const sameDiffOut = runHm(['skills', '--diff', 'same-skill']);
    assert.ok(sameDiffOut.includes('Matching SKILL.md'));

    // hm skills --diff nonexistent-skill exits non-zero
    let failedMissing = false;
    try {
      runHm(['skills', '--diff', 'does-not-exist']);
    } catch (err) {
      failedMissing = err.status === 1;
    }
    assert.equal(failedMissing, true);
  } finally {
    rmTemp(root);
  }
});

test('#81/#83/#84 hardening: redacted-only diff, 3-copy diff, curl --user & plugin ID scrubbing, UNC skip, and hook preview redaction', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-w2b-harden-');
  const fakeCredA = 'alice:' + 'TopSecretPassA99';
  const fakeCredB = 'bob:' + 'TopSecretPassB88';
  const fakeApiA = 'sk-' + 'proj-FirstSecretKey1234567890';
  const fakeApiB = 'sk-' + 'proj-SecondSecretKey0987654321';
  try {
    // 1. compareFilesRedacted separates raw identity from post-redaction equality
    const f1 = path.join(root, 'a.txt');
    const f2 = path.join(root, 'b.txt');
    writeFileEnsure(f1, `API_KEY=${fakeApiA}\n`);
    writeFileEnsure(f2, `API_KEY=${fakeApiB}\n`);
    const redDiff = compareFilesRedacted(f1, f2);
    assert.equal(redDiff.identical, false, 'Files differing only in secrets must not be marked identical');
    assert.equal(redDiff.differsOnlyInRedacted, true);

    // 2. Truncated oversized skills are never marked identical
    const bigPrefix = 'x'.repeat(260 * 1024);
    writeFileEnsure(path.join(homeDir, '.agents', 'skills', 'huge-skill', 'SKILL.md'), `---\nname: huge-skill\n---\n${bigPrefix}AAA`);
    writeFileEnsure(path.join(homeDir, '.claude', 'skills', 'huge-skill', 'SKILL.md'), `---\nname: huge-skill\n---\n${bigPrefix}BBB`);

    // 3. Hook security: curl --user redaction, OpenCode URL plugin ID scrubbing, root opencode.jsonc, UNC skip, Codex array with spaces, duplicate hook detection
    const spacedScript = path.join(cwd, 'my hooks', 'notify.js');
    writeFileEnsure(spacedScript, `const token = "${fakeApiA}";\nconsole.log("ok");\n`);
    writeFileEnsure(
      path.join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          Stop: [
            { hooks: [{ type: 'command', command: `curl --user ${fakeCredA} https://example.com/hook` }] },
            { hooks: [{ type: 'command', command: '\\\\fileserver\\share\\hook.cmd' }] },
          ],
        },
      })
    );
    writeFileEnsure(
      path.join(cwd, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: `curl --user ${fakeCredA} https://example.com/hook` }] }],
        },
      })
    );
    writeFileEnsure(
      path.join(cwd, 'opencode.jsonc'),
      `// root opencode config\n{\n  "plugins": ["https://${fakeCredB}@plugins.example.com/my-plug.js"]\n}\n`
    );
    writeFileEnsure(
      path.join(homeDir, '.codex', 'config.toml'),
      `notify = ["node", "${spacedScript.replace(/\\/g, '/')}"]\n`
    );

    const hooks = scanHooksAndPlugins({ homeDir, cwd });
    const serialized = JSON.stringify(hooks);
    assert.equal(serialized.includes('TopSecretPassA99'), false, 'curl --user password must never appear in hooks JSON');
    assert.equal(serialized.includes('TopSecretPassB88'), false, 'OpenCode plugin URL password must never appear in id or name');

    const uncHook = hooks.find((h) => h.harness === 'claude' && String(h.command || '').includes('fileserver'));
    assert.ok(uncHook && uncHook.broken === false, 'Remote UNC hook target must not be probed as broken');

    const codexNotify = hooks.find((h) => h.harness === 'codex' && h.event === 'notify');
    assert.ok(codexNotify && codexNotify.broken === false, 'Codex notify array with spaced path must resolve cleanly');

    const ocPlugin = hooks.find((h) => h.harness === 'opencode' && h.kind === 'plugin' && h.scope === 'Workspace');
    assert.ok(ocPlugin, 'Root opencode.jsonc plugin should be discovered');
    assert.equal(ocPlugin.id.includes('TopSecretPassB88'), false);

    const dupStop = hooks.find((h) => h.harness === 'claude' && h.event === 'Stop' && h.duplicateStatus === 'identical');
    assert.ok(dupStop && Array.isArray(dupStop.paths) && dupStop.paths.length >= 2, 'Identical cross-scope hook should populate duplicateStatus');

    const eco = scanEcosystem({ homeDir, cwd });
    const huge = eco.skills.find((s) => s.name === 'huge-skill');
    assert.ok(huge && huge.duplicateStatus !== 'identical', 'Truncated >256 KiB skills must never be marked identical');

    // Hook script preview redacts secrets
    const prev = previewEcosystemItem({ kind: 'hook', name: 'notify.js', path: spacedScript });
    assert.equal(prev.ok, true);
    assert.equal(prev.lines.join('\n').includes(fakeApiA), false, 'Hook script preview must redact embedded secrets');

    // Doctor detects real duplicate hook from scanner output
    const health = checkEcosystemHealth(eco);
    assert.ok(health.items.some((it) => it.kind === 'hook-duplicate'));
  } finally {
    rmTemp(root);
  }
});

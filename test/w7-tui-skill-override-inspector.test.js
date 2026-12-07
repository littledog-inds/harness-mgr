import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

// Isolate home/config/cache BEFORE importing app modules so tests never read or write real user files.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-w7-skill-override-env-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_HOME, 'AppData', 'Local');
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });

const SAVED_ENV = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
  HM_CONFIG_DIR: process.env.HM_CONFIG_DIR,
};

process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.env.LOCALAPPDATA = ISOLATED_LOCAL;
process.env.XDG_CONFIG_HOME = ISOLATED_LOCAL;
process.env.XDG_CACHE_HOME = ISOLATED_LOCAL;
process.env.HM_CONFIG_DIR = path.join(ISOLATED_LOCAL, 'harness-manager');

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(ISOLATED_ROOT, { recursive: true, force: true });
});

const [
  {
    createInitialTuiState,
    getInstalledUnifiedList,
    readSkillFrontmatterVersionSafe,
    resolveSkillDuplicateStatus,
    resolveSkillCopyVersionInfo,
    renderFrame,
    runTui,
  },
  { DEFAULT_CONFIG, resolveEffectiveUi },
  { stripAnsi, visibleLength, setIconMode, getIconMode, setColorEnabled },
] = await Promise.all([
  import('../src/tui.js'),
  import('../src/config.js'),
  import('../src/ansi.js'),
]);

function createMockTty({ cols = 120, rows = 34 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;

  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.chunks = [];
  const origWrite = stdout.write.bind(stdout);
  stdout.write = (chunk, ...rest) => {
    stdout.chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return origWrite(chunk, ...rest);
  };
  stdout.getPlain = () => stripAnsi(stdout.chunks.join(''));
  stdout.clearOutput = () => {
    stdout.chunks.length = 0;
  };

  const signalTarget = new EventEmitter();
  const exitCodes = [];
  const exitFn = (code) => {
    exitCodes.push(code);
  };
  return { stdin, stdout, signalTarget, exitCodes, exitFn };
}

function flush(ms = 25) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 1500, stepMs = 12) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await flush(stepMs);
  }
  return Boolean(predicate());
}

async function sendKey(stdin, seq, waitMs = 30) {
  stdin.write(seq);
  await flush(waitMs);
}

function assertExactFrameWidth(frame, cols, rows, label) {
  const lines = frame.split('\n');
  assert.equal(lines.length, rows, `${label}: expected ${rows} rows, got ${lines.length}`);
  for (let i = 0; i < lines.length; i++) {
    const w = visibleLength(lines[i]);
    if (i === lines.length - 1) {
      assert.ok(w <= cols, `${label}: footer row ${i} overflowed width (${w} > ${cols})`);
    } else {
      assert.ok(w <= cols, `${label}: row ${i} overflowed width (${w} > ${cols}): ${stripAnsi(lines[i])}`);
    }
  }
}

function makeFullUiConfig(extra = {}) {
  return {
    ...DEFAULT_CONFIG,
    viewMode: 'full',
    welcome: { ...(DEFAULT_CONFIG.welcome || {}), mode: 'never', seenVersion: '9.9.9' },
    ...extra,
  };
}

test('#114 unit: resolveSkillCopyVersionInfo consumes pre-populated fields and avoids false mismatch warnings', () => {
  // 1. Pre-populated copyHashes[i].version with distinct versions (no disk files required)
  const mismatchSkill = {
    name: 'deploy-helper',
    duplicateStatus: 'override',
    scopes: ['Claude', 'Agents'],
    copyHashes: [
      { scope: 'Claude', path: '/nonexistent/claude/deploy-helper/SKILL.md', hash: 'aaaa1111', version: '1.2.0' },
      { scope: 'Agents', path: '/nonexistent/agents/deploy-helper/SKILL.md', hash: 'bbbb2222', version: '1.0.0' },
    ],
  };
  const info1 = resolveSkillCopyVersionInfo(mismatchSkill);
  assert.equal(info1.versionMismatch, true);
  assert.deepEqual(info1.copyVersions, ['1.2.0', '1.0.0']);
  assert.equal(info1.versionsSummary, 'v1.2.0 vs v1.0.0');
  assert.equal(info1.scopedSummary, 'v1.2.0 (Claude) vs v1.0.0 (Agents)');

  // 2. Normalized equivalence: 'v1.2.0' vs '1.2.0' is NOT a mismatch
  const normalizedSame = {
    name: 'same-ver',
    duplicateStatus: 'override',
    copyHashes: [
      { scope: 'Claude', path: '/nonexistent/a/SKILL.md', hash: '1111', version: 'v1.2.0' },
      { scope: 'Agents', path: '/nonexistent/b/SKILL.md', hash: '2222', version: '1.2.0' },
    ],
  };
  const info2 = resolveSkillCopyVersionInfo(normalizedSame);
  assert.equal(info2.versionMismatch, false);
  assert.equal(info2.versionsSummary, '');

  // 3. Only one copy has a version -> NOT a mismatch
  const singleVersionOnly = {
    name: 'one-ver',
    duplicateStatus: 'override',
    copyHashes: [
      { scope: 'Claude', path: '/nonexistent/a/SKILL.md', hash: '1111', version: '1.2.0' },
      { scope: 'Agents', path: '/nonexistent/b/SKILL.md', hash: '2222', version: null },
    ],
  };
  assert.equal(resolveSkillCopyVersionInfo(singleVersionOnly).versionMismatch, false);

  // 4. Neither copy has a version -> NOT a mismatch
  const noVersions = {
    name: 'no-ver',
    duplicateStatus: 'override',
    copyHashes: [
      { scope: 'Claude', path: '/nonexistent/a/SKILL.md', hash: '1111', version: null },
      { scope: 'Agents', path: '/nonexistent/b/SKILL.md', hash: '2222', version: null },
    ],
  };
  assert.equal(resolveSkillCopyVersionInfo(noVersions).versionMismatch, false);

  // 5. Explicit item.versionMismatch + item.copyVersions (sibling ecosystem.js contract)
  const preComputed = {
    name: 'precomputed',
    duplicateStatus: 'override',
    versionMismatch: true,
    copyVersions: ['2.1.0', '2.0.0'],
    copyHashes: [
      { scope: 'Claude', path: '/nonexistent/a/SKILL.md', hash: '1111', version: null },
      { scope: 'Agents', path: '/nonexistent/b/SKILL.md', hash: '2222', version: null },
    ],
  };
  const info5 = resolveSkillCopyVersionInfo(preComputed);
  assert.equal(info5.versionMismatch, true);
  assert.equal(info5.versionsSummary, 'v2.1.0 vs v2.0.0');

  // 6. Duplicate status resolution
  assert.equal(resolveSkillDuplicateStatus({ duplicateStatus: 'override' }), 'override');
  assert.equal(resolveSkillDuplicateStatus({ duplicateStatus: 'identical' }), 'identical');
  assert.equal(resolveSkillDuplicateStatus({ duplicateStatus: 'unverified' }), 'unverified');
  assert.equal(resolveSkillDuplicateStatus({ isOverride: true }), 'override');
  assert.equal(resolveSkillDuplicateStatus({ isDuplicate: true }), 'identical');
  assert.equal(resolveSkillDuplicateStatus({}), 'unique');
});

test('#114 unit: bounded TOCTOU-safe fallback reads SKILL.md frontmatter version, sanitizes ANSI, and rejects auth/dirs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-w7-frontmatter-'));
  try {
    const dirA = path.join(tmpDir, 'claude-copy');
    const dirB = path.join(tmpDir, 'agents-copy');
    const dirC = path.join(tmpDir, 'large-copy');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.mkdirSync(dirC, { recursive: true });

    const fileA = path.join(dirA, 'SKILL.md');
    const fileB = path.join(dirB, 'SKILL.md');
    const fileC = path.join(dirC, 'SKILL.md');
    const authFile = path.join(tmpDir, '.env');

    // File A: UTF-8 BOM + ANSI escape injection inside version scalar
    fs.writeFileSync(
      fileA,
      '\uFEFF---\nname: test-skill\nversion: "\x1b[31m1.4.0\x1b]52;c;evil\x07"\n---\n# Body A\n',
      'utf8'
    );
    // File B: nested metadata.version
    fs.writeFileSync(
      fileB,
      '---\nname: test-skill\nmetadata:\n  version: 1.1.0\n---\n# Body B\n',
      'utf8'
    );
    // File C: > 16KB body (verifies bounded single-FD read still parses frontmatter at top)
    fs.writeFileSync(
      fileC,
      `---\nname: big-skill\nversion: 3.0.1\n---\n${'x'.repeat(20000)}\n`,
      'utf8'
    );
    // Protected auth file must never be read
    fs.writeFileSync(authFile, '---\nversion: 9.9.9\n---\nSECRET=1\n', 'utf8');

    assert.equal(readSkillFrontmatterVersionSafe(fileA), '1.4.0');
    assert.equal(readSkillFrontmatterVersionSafe(fileB), '1.1.0');
    assert.equal(readSkillFrontmatterVersionSafe(fileC, 1024), '3.0.1');
    assert.equal(readSkillFrontmatterVersionSafe(authFile), null);
    assert.equal(readSkillFrontmatterVersionSafe(dirA), null);
    assert.equal(readSkillFrontmatterVersionSafe(path.join(tmpDir, 'missing.md')), null);

    // Skill object lacking .version on copyHashes falls back to disk seamlessly
    const fallbackSkill = {
      name: 'test-skill',
      duplicateStatus: 'override',
      scopes: ['Claude', 'Agents'],
      paths: [fileA, fileB],
      copyHashes: [
        { scope: 'Claude', path: fileA, hash: 'aaa' },
        { scope: 'Agents', path: fileB, hash: 'bbb' },
      ],
    };
    const resolved = resolveSkillCopyVersionInfo(fallbackSkill);
    assert.equal(resolved.versionMismatch, true);
    assert.equal(resolved.versionsSummary, 'v1.4.0 vs v1.1.0');
    assert.equal(resolved.scopedSummary, 'v1.4.0 (Claude) vs v1.1.0 (Agents)');
    assert.equal(resolved.copies[0].version, '1.4.0');
    assert.equal(resolved.copies[1].version, '1.1.0');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#114 render: Installed Inspector & Detail Popup show override/identical/unverified status, version mismatch, copy paths, and hints at 60x18..120x34', () => {
  const prevIconMode = getIconMode();
  try {
    setColorEnabled(false);
    setIconMode('unicode');

    const cfg = makeFullUiConfig();
    const effectiveUi = resolveEffectiveUi(cfg);

    const overrideMismatchSkill = {
      id: 'deploy-flow',
      name: 'deploy-flow',
      version: '1.2.0',
      author: 'team',
      description: 'Deployment workflow skill.',
      scopes: ['Claude', 'Agents'],
      path: '/tmp/skills/claude/deploy-flow/SKILL.md',
      paths: ['/tmp/skills/claude/deploy-flow/SKILL.md', '/tmp/skills/agents/deploy-flow/SKILL.md'],
      duplicateStatus: 'override',
      copyHashes: [
        { scope: 'Claude', path: '/tmp/skills/claude/deploy-flow/SKILL.md', hash: 'aaa111', version: '1.2.0' },
        { scope: 'Agents', path: '/tmp/skills/agents/deploy-flow/SKILL.md', hash: 'bbb222', version: '1.0.0' },
      ],
    };

    const overrideNoMismatchSkill = {
      id: 'clean-override',
      name: 'clean-override',
      version: '1.0.0',
      scopes: ['Claude', 'Codex'],
      path: '/tmp/skills/claude/clean-override/SKILL.md',
      paths: ['/tmp/skills/claude/clean-override/SKILL.md', '/tmp/skills/codex/clean-override/SKILL.md'],
      duplicateStatus: 'override',
      copyHashes: [
        { scope: 'Claude', path: '/tmp/skills/claude/clean-override/SKILL.md', hash: 'ccc111', version: '1.0.0' },
        { scope: 'Codex', path: '/tmp/skills/codex/clean-override/SKILL.md', hash: 'ddd222', version: '1.0.0' },
      ],
    };

    const identicalSkill = {
      id: 'dup-skill',
      name: 'dup-skill',
      scopes: ['Claude', 'Cursor'],
      path: '/tmp/skills/claude/dup-skill/SKILL.md',
      paths: ['/tmp/skills/claude/dup-skill/SKILL.md', '/tmp/skills/cursor/dup-skill/SKILL.md'],
      duplicateStatus: 'identical',
      copyHashes: [
        { scope: 'Claude', path: '/tmp/skills/claude/dup-skill/SKILL.md', hash: 'eee111', version: null },
        { scope: 'Cursor', path: '/tmp/skills/cursor/dup-skill/SKILL.md', hash: 'eee111', version: null },
      ],
    };

    const unverifiedSkill = {
      id: 'huge-skill',
      name: 'huge-skill',
      scopes: ['Claude', 'Agents'],
      path: '/tmp/skills/claude/huge-skill/SKILL.md',
      paths: ['/tmp/skills/claude/huge-skill/SKILL.md', '/tmp/skills/agents/huge-skill/SKILL.md'],
      duplicateStatus: 'unverified',
      copyHashes: [
        { scope: 'Claude', path: '/tmp/skills/claude/huge-skill/SKILL.md', hash: null, version: null, truncated: true },
        { scope: 'Agents', path: '/tmp/skills/agents/huge-skill/SKILL.md', hash: null, version: null, truncated: true },
      ],
    };

    const baseState = createInitialTuiState({
      config: cfg,
      effectiveUi,
      tab: 0,
      tabFilter: { installed: 'skill', discover: 'all', doctor: 'all', ecosystem: 'all' },
      ecosystem: {
        mcpServers: [],
        mcpGroups: [],
        skills: [overrideMismatchSkill, overrideNoMismatchSkill, identicalSkill, unverifiedSkill],
        lsps: [],
        configs: [],
        hooks: [],
      },
    });

    // Verify getInstalledUnifiedList preserves all metadata on skill rows
    const unified = getInstalledUnifiedList(baseState);
    assert.equal(unified.length, 4);
    assert.equal(unified[0].duplicateStatus, 'override');
    assert.equal(unified[0].copyHashes.length, 2);
    assert.equal(unified[0].paths.length, 2);
    assert.deepEqual(unified[0].scopes, ['Claude', 'Agents']);
    assert.equal(unified[0].versionMismatch, true);
    assert.deepEqual(unified[0].copyVersions, ['1.2.0', '1.0.0']);
    assert.equal(unified[1].versionMismatch, false);

    // 1. Override skill WITH version mismatch
    const frameMismatch = renderFrame(baseState, 120, 34);
    assertExactFrameWidth(frameMismatch, 120, 34, 'override-mismatch-120x34');
    const plainMismatch = stripAnsi(frameMismatch);
    assert.ok(plainMismatch.includes('override (modified)'), 'Inspector must show override (modified)');
    assert.ok(plainMismatch.includes('mismatch (v1.2.0 vs v1.0.0)'), 'Inspector must show version mismatch warning');
    assert.ok(plainMismatch.includes('Claude v1.2.0'), 'Inspector must show copy 1 scope + version');
    assert.ok(plainMismatch.includes('Agents v1.0.0'), 'Inspector must show copy 2 scope + version');
    assert.ok(plainMismatch.includes('claude/deploy-flow/SKILL.md') || plainMismatch.includes('deploy-flow/SKILL.md'));
    assert.ok(plainMismatch.includes('agents/deploy-flow/SKILL.md') || plainMismatch.includes('deploy-flow/SKILL.md'));
    assert.ok(plainMismatch.includes('[v] diff'), 'Inspector footer must show [v] diff');
    assert.ok(plainMismatch.includes('[d] doctor'), 'Inspector footer must show [d] doctor');

    // Detail popup also renders override status + version mismatch cleanly at 80x24 and 60x18
    const popupState = { ...baseState, detailPopup: { tabId: 'installed' } };
    for (const [w, h] of [[80, 24], [60, 18]]) {
      const pf = renderFrame(popupState, w, h);
      assertExactFrameWidth(pf, w, h, `popup-${w}x${h}`);
      const pPlain = stripAnsi(pf);
      assert.ok(pPlain.includes('override (modified)'), `Detail popup ${w}x${h} must show override (modified)`);
      assert.ok(pPlain.includes('mismatch'), `Detail popup ${w}x${h} must show version mismatch`);
    }

    // 2. Override skill WITHOUT version mismatch must NOT show false warning
    const stateNoMismatch = { ...baseState, selected: [1, 0, 0, 0] };
    const plainNoMismatch = stripAnsi(renderFrame(stateNoMismatch, 120, 34));
    assert.ok(plainNoMismatch.includes('override (modified)'));
    assert.ok(!plainNoMismatch.includes('mismatch'), 'Matching versions must NOT trigger mismatch warning');
    assert.ok(plainNoMismatch.includes('[v] diff'));
    assert.ok(plainNoMismatch.includes('[d] doctor'));

    // 3. Identical duplicate skill
    const stateIdentical = { ...baseState, selected: [2, 0, 0, 0] };
    const plainIdentical = stripAnsi(renderFrame(stateIdentical, 120, 34));
    assert.ok(plainIdentical.includes('duplicate (identical)'));
    assert.ok(!plainIdentical.includes('mismatch'));
    assert.ok(plainIdentical.includes('[d] doctor'));

    // 4. Unverified large skill
    const stateUnverified = { ...baseState, selected: [3, 0, 0, 0] };
    const plainUnverified = stripAnsi(renderFrame(stateUnverified, 120, 34));
    assert.ok(plainUnverified.includes('unverified (large file)'));
    assert.ok(plainUnverified.includes('[d] doctor'));

    // 5. ASCII mode renders cleanly without Unicode glyphs in mismatch warning
    setIconMode('ascii');
    const asciiFrame = renderFrame(baseState, 120, 34);
    assertExactFrameWidth(asciiFrame, 120, 34, 'ascii-120x34');
    const asciiPlain = stripAnsi(asciiFrame);
    assert.ok(asciiPlain.includes('! mismatch (v1.2.0 vs v1.0.0)'));

    // 6. Wide CJK/emoji copy paths never overflow width at 60x18..120x34
    setIconMode('unicode');
    const widePathSkill = {
      id: 'cjk-skill',
      name: 'cjk-skill',
      scopes: ['Claude', 'Agents'],
      paths: [
        '/tmp/長いディレクトリ名/プロジェクト🚀/claude/cjk-skill/SKILL.md',
        '/tmp/長いディレクトリ名/プロジェクト🚀/agents/cjk-skill/SKILL.md',
      ],
      duplicateStatus: 'override',
      copyHashes: [
        { scope: 'Claude', path: '/tmp/長いディレクトリ名/プロジェクト🚀/claude/cjk-skill/SKILL.md', hash: '1', version: '2.0.0' },
        { scope: 'Agents', path: '/tmp/長いディレクトリ名/プロジェクト🚀/agents/cjk-skill/SKILL.md', hash: '2', version: '1.0.0' },
      ],
    };
    const widePathState = createInitialTuiState({
      config: cfg,
      effectiveUi,
      tab: 0,
      tabFilter: { installed: 'skill', discover: 'all', doctor: 'all', ecosystem: 'all' },
      ecosystem: { mcpServers: [], mcpGroups: [], skills: [widePathSkill], lsps: [], configs: [], hooks: [] },
    });
    for (const [w, h] of [[120, 34], [80, 24], [60, 18]]) {
      const wf = renderFrame(widePathState, w, h);
      assertExactFrameWidth(wf, w, h, `wide-cjk-${w}x${h}`);
    }
  } finally {
    setIconMode(prevIconMode);
  }
});

test('#114 interactive: Installed [v] diff modal shows version mismatch banner + [d] doctor, and [d] jumps to Doctor from both Inspector and Diff view', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-w7-interactive-'));
  let ctl = null;
  try {
    const claudeDir = path.join(tmpDir, 'claude', 'release-skill');
    const agentsDir = path.join(tmpDir, 'agents', 'release-skill');
    const sameDirA = path.join(tmpDir, 'claude', 'same-skill');
    const sameDirB = path.join(tmpDir, 'agents', 'same-skill');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.mkdirSync(sameDirA, { recursive: true });
    fs.mkdirSync(sameDirB, { recursive: true });

    const skillA = path.join(claudeDir, 'SKILL.md');
    const skillB = path.join(agentsDir, 'SKILL.md');
    const sameA = path.join(sameDirA, 'SKILL.md');
    const sameB = path.join(sameDirB, 'SKILL.md');

    // Note: copyHashes intentionally OMIT .version on release-skill to exercise the TOCTOU-safe disk fallback end-to-end!
    fs.writeFileSync(skillA, '---\nname: release-skill\nversion: 1.2.0\n---\n# Release Skill\n- Use new checklist\n', 'utf8');
    fs.writeFileSync(skillB, '---\nname: release-skill\nversion: 1.0.0\n---\n# Release Skill\n- Use legacy checklist\n', 'utf8');

    // same-skill: differing body (override) but SAME version (1.0.0) -> must NOT show mismatch banner
    fs.writeFileSync(sameA, '---\nname: same-skill\nversion: 1.0.0\n---\n# Same Skill\n- Local tweak A\n', 'utf8');
    fs.writeFileSync(sameB, '---\nname: same-skill\nversion: 1.0.0\n---\n# Same Skill\n- Local tweak B\n', 'utf8');

    const releaseSkill = {
      id: 'release-skill',
      name: 'release-skill',
      version: '1.2.0',
      scopes: ['Claude', 'Agents'],
      path: skillA,
      paths: [skillA, skillB],
      duplicateStatus: 'override',
      copyHashes: [
        { scope: 'Claude', path: skillA, hash: '1111aaaa' },
        { scope: 'Agents', path: skillB, hash: '2222bbbb' },
      ],
    };

    const sameVersionOverrideSkill = {
      id: 'same-skill',
      name: 'same-skill',
      version: '1.0.0',
      scopes: ['Claude', 'Agents'],
      path: sameA,
      paths: [sameA, sameB],
      duplicateStatus: 'override',
      copyHashes: [
        { scope: 'Claude', path: sameA, hash: '3333cccc', version: '1.0.0' },
        { scope: 'Agents', path: sameB, hash: '4444dddd', version: '1.0.0' },
      ],
    };

    const doctorDiagItems = [
      {
        key: 'skill-override:same-skill',
        kind: 'skill-override',
        severity: 'info',
        title: 'Skill same-skill (customized override)',
        subtitle: 'override (modified)',
        detail: 'Customized local override across 2 scopes (Claude, Agents)',
        path: sameA,
        skill: sameVersionOverrideSkill,
      },
      {
        key: 'skill-override:release-skill',
        kind: 'skill-override',
        severity: 'info',
        title: 'Skill release-skill (customized override)',
        subtitle: 'override (modified)',
        detail: 'Customized local override across 2 scopes (Claude, Agents)',
        path: skillA,
        skill: releaseSkill,
      },
    ];

    const tty = createMockTty({ cols: 120, rows: 34 });
    const services = {
      configFileExists: () => true,
      loadConfig: () => makeFullUiConfig(),
      saveConfigSafe: (cfg) => ({ ok: true, config: cfg }),
      resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode', detected: 'unicode' }),
      scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
      scanHostHarnessesFast: async () => ({ harnesses: [], artifacts: [] }),
      scanInstalledUtilitiesAsync: async () => [],
      scanDesktopApps: () => ({ all: [], installed: [] }),
      scanRunningProcesses: () => ({ byHarness: new Map(), byApp: new Map(), processes: [], wslVm: null }),
      attachDiskFootprints: () => {},
      scanEcosystem: () => ({
        mcpServers: [],
        mcpGroups: [],
        skills: [releaseSkill, sameVersionOverrideSkill],
        lsps: [],
        configs: [],
        hooks: [],
      }),
      runDoctorDiagnostics: () => ({
        items: doctorDiagItems,
        summary: { total: doctorDiagItems.length, errors: 0, warnings: 0, info: doctorDiagItems.length },
      }),
      checkLatestVersions: async () => ({}),
      checkUtilityLatestVersions: async () => ({}),
      checkSelfUpdate: async () => ({ updateAvailable: false }),
      listWslDistros: async () => ({ available: false, distros: [] }),
      loadWslCache: () => ({}),
      refreshRemoteRegistry: async () => ({ ok: false }),
    };

    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { HM_NO_WELCOME: '1' },
      escapeCodeTimeout: 10,
      services,
    });

    await waitFor(() => !ctl.state.loading && (ctl.state.ecosystem?.skills?.length || 0) === 2);
    ctl.state.tab = 0;
    ctl.state.tabFilter.installed = 'skill';
    ctl.state.selected[0] = 0;
    ctl.render();

    // Verify Action Palette (Enter) includes both View diff / preview and Inspect in Doctor
    await sendKey(tty.stdin, '\r');
    assert.ok(ctl.state.actionMenu, 'Enter on Installed override skill must open Action Palette');
    const actionLabels = ctl.state.actionMenu.actions.map((a) => a.label);
    assert.ok(actionLabels.includes('View diff / preview'), `Expected View diff / preview in ${actionLabels.join(', ')}`);
    assert.ok(actionLabels.includes('Inspect in Doctor'), `Expected Inspect in Doctor in ${actionLabels.join(', ')}`);
    await sendKey(tty.stdin, '\x1b');
    await waitFor(() => ctl.state.actionMenu === null);

    // 1. Press 'v' on Installed override skill -> opens Diff Viewer with version mismatch banner + [d] doctor
    tty.stdout.clearOutput();
    await sendKey(tty.stdin, 'v');
    assert.ok(ctl.state.diffModal, 'v on Installed override skill must open diffModal');
    assert.equal(ctl.state.diffModal.versionMismatch, true);
    assert.equal(ctl.state.diffModal.canOpenDoctor, true);
    assert.ok(
      String(ctl.state.diffModal.versionMismatchBanner || '').includes('Version mismatch: v1.2.0 (Claude) vs v1.0.0 (Agents)'),
      `Unexpected banner: ${ctl.state.diffModal.versionMismatchBanner}`
    );

    const diffFrame120 = renderFrame(ctl.state, 120, 34);
    assertExactFrameWidth(diffFrame120, 120, 34, 'diffModal-120x34');
    const diffPlain120 = stripAnsi(diffFrame120);
    assert.ok(diffPlain120.includes('Version mismatch: v1.2.0 (Claude) vs v1.0.0 (Agents)'));
    assert.ok(diffPlain120.includes('[d] doctor'), 'Diff modal must show [d] doctor hint');

    const diffFrame60 = renderFrame(ctl.state, 60, 18);
    assertExactFrameWidth(diffFrame60, 60, 18, 'diffModal-60x18');
    assert.ok(stripAnsi(diffFrame60).includes('[d] doctor'), 'Narrow 60x18 diff modal must still show [d] doctor hint');

    // 2. Press 'd' INSIDE diff modal -> closes diffModal and jumps to Doctor focused on release-skill!
    await sendKey(tty.stdin, 'd');
    assert.equal(ctl.state.diffModal, null, 'd inside diff modal must close diffModal');
    assert.equal(ctl.state.tab, 2, 'd inside diff modal must switch to Doctor tab');
    assert.equal(ctl.state.tabFilter.doctor, 'ecosystem');
    assert.equal(
      ctl.state.selectedKey[2],
      'skill-override:release-skill',
      'Doctor tab must focus directly on the inspected override skill'
    );

    // 3. Switch back to Installed tab ('1'), press 'd' directly in Inspector -> jumps to Doctor focused on release-skill!
    await sendKey(tty.stdin, '1');
    assert.equal(ctl.state.tab, 0);
    ctl.state.selected[0] = 0;
    ctl.render();
    await sendKey(tty.stdin, 'd');
    assert.equal(ctl.state.tab, 2, 'd in Installed Inspector must switch to Doctor tab');
    assert.equal(ctl.state.selectedKey[2], 'skill-override:release-skill');

    // 4. Switch to Installed tab, move down to same-skill (override WITHOUT version mismatch), press 'v'
    await sendKey(tty.stdin, '1');
    await sendKey(tty.stdin, 'j');
    await sendKey(tty.stdin, 'v');
    assert.ok(ctl.state.diffModal, 'v on same-version override skill must open diffModal');
    assert.equal(ctl.state.diffModal.title, 'Diff · same-skill');
    assert.equal(ctl.state.diffModal.versionMismatch, false);
    assert.equal(ctl.state.diffModal.versionMismatchBanner, null);
    assert.equal(ctl.state.diffModal.canOpenDoctor, true);
    const sameDiffPlain = stripAnsi(renderFrame(ctl.state, 120, 34));
    assert.ok(!sameDiffPlain.includes('Version mismatch'), 'No false version mismatch banner when versions match');
    assert.ok(sameDiffPlain.includes('[d] doctor'));

    // Press 'd' to jump to Doctor focused on same-skill
    await sendKey(tty.stdin, 'd');
    assert.equal(ctl.state.diffModal, null);
    assert.equal(ctl.state.tab, 2);
    assert.equal(ctl.state.selectedKey[2], 'skill-override:same-skill');

    // 5. Simple View: pressing 'd' on Installed override skill temporarily reveals Doctor tab and focuses skill
    ctl.state.config = { ...ctl.state.config, viewMode: 'simple' };
    ctl.state.effectiveUi = resolveEffectiveUi(ctl.state.config);
    ctl.state.tab = 0;
    ctl.state.tabFilter.installed = 'skill';
    ctl.state.selected[0] = 0;
    ctl.state.selectedKey[0] = 'skill:release-skill';
    ctl.render();
    await sendKey(tty.stdin, 'd');
    assert.equal(ctl.state.selectedKey[2], 'skill-override:release-skill', 'Simple View [d] must still jump to Doctor and focus skill');

    await sendKey(tty.stdin, 'q');
    assert.deepEqual(tty.exitCodes, [0]);
  } finally {
    ctl?.exitAltScreen?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
